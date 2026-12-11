"""Offline controls for the customization Pi protocol and sandbox."""
import os
from pathlib import Path
import shutil
import socket
import socketserver
import subprocess
from tempfile import TemporaryDirectory
import threading
import venv

import pytest

from harnessgrad.customization.workflow.agents.pi import PiError, PiSession, resolve_executable
from harnessgrad.customization.workflow.agents.workspace import _pi_installation, _python_mounts, sandbox_command


_LOCAL_PI = """#!/usr/bin/python3
import json
import os
from pathlib import Path
import sys
import urllib.request

assert os.environ['HOME'] == '/home/pi'
assert 'HG_FAKE_UPSTREAM_SECRET' not in os.environ
assert not Path('/etc/passwd').exists()
assert 'mcp__harnessgrad__*' in sys.argv[sys.argv.index('--tools') + 1].split(',')
source = Path('/sources/source.txt')
assert source.read_text() == 'evidence'
try:
    source.write_text('changed')
except OSError:
    pass
else:
    raise AssertionError('source mount was writable')

config = json.loads(Path('/hg/config/mcp.json').read_text())
server = config['mcpServers']['harnessgrad']
request = urllib.request.Request(server['url'], headers=server['headers'])
assert urllib.request.urlopen(request, timeout=3).read() == b'OK'

checkpoint = Path('/hg/sessions/checkpoint')
for line in sys.stdin:
    request = json.loads(line)
    kind = request['type']
    with checkpoint.open('a') as record:
        record.write(kind + '\\n')
    print(json.dumps({
        'type': 'response', 'id': request['id'], 'success': True,
        'data': {'disposition': 'started'},
    }), flush=True)
    if kind == 'prompt' and request['message'] != 'wait':
        print(json.dumps({
            'type': 'message_end', 'message': {'role': 'assistant', 'text': 'role-token'},
        }), flush=True)
        print(json.dumps({'type': 'agent_settled'}), flush=True)
"""


class _FakeGateway(socketserver.StreamRequestHandler):
    def handle(self):
        request_line = self.rfile.readline()
        headers = []
        while line := self.rfile.readline().strip():
            headers.append(line.lower())
        if request_line.startswith(b"GET /mcp ") and b"authorization: bearer role-token" in headers:
            self.wfile.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK")


def _prepare_bwrap():
    bwrap = shutil.which("bwrap")
    if bwrap is None:
        pytest.skip("Bubblewrap is unavailable")
    check = subprocess.run(
        [bwrap, "--unshare-all", "--ro-bind", "/", "/", "--", "/bin/true"],
        capture_output=True, check=False,
    )
    if check.returncode:
        pytest.skip(f"Bubblewrap namespaces are unavailable: {check.stderr.decode().strip()}")


@pytest.mark.parametrize('prefix', ['home/pi/.local', 'usr/local'])
def test_pi_python_runtime_does_not_mount_a_general_host_prefix(tmp_path, prefix):
    base = tmp_path / prefix
    (base / 'bin').mkdir(parents=True)
    (base / 'lib' / 'python3.13' / 'site-packages').mkdir(parents=True)
    (base / 'share').mkdir()
    (base / 'share' / 'unrelated.txt').write_text('Host data')
    binary = base / 'bin' / 'python3.13'
    binary.touch()
    environment = tmp_path / 'environment'
    (environment / 'bin').mkdir(parents=True)
    (environment / 'bin' / 'python').symlink_to(binary)
    (environment / 'lib' / 'python3.13' / 'site-packages').mkdir(parents=True)
    (environment / 'pyvenv.cfg').write_text(f'home = {base / "bin"}\nversion_info = 3.13.18\n')
    configuration = tmp_path / 'configuration'
    configuration.mkdir()
    relocated, mounts = _python_mounts(environment, configuration)
    assert str(relocated) == '/hg/python/venv'
    mounted = {source for operation, *parts in mounts if operation == '--ro-bind' for source in parts[:1]}
    assert mounted == {str(binary), str(base / 'lib' / 'python3.13'),
                       str(environment / 'lib' / 'python3.13' / 'site-packages'),
                       str(configuration / 'python-venv.cfg')}
    assert all(mount[-1].startswith('/hg/python/') for mount in mounts)
    assert ('--tmpfs', '/hg/python/runtime/lib/python3.13/site-packages') in mounts
    assert str(base) not in (configuration / 'python-venv.cfg').read_text()


def test_pi_python_runtime_loads_prepared_packages_and_commands(tmp_path):
    _prepare_bwrap()
    environment = tmp_path / 'environment'
    venv.create(environment, symlinks=True, with_pip=False)
    packages, = (environment / 'lib').glob('python*/site-packages')
    (packages / 'fixture_package.py').write_text('MESSAGE = "synthetic package"\n')
    command = environment / 'bin' / 'fixture-command'
    command.write_text(f'#!{environment / "bin" / "python"}\nfrom fixture_package import MESSAGE\nprint(MESSAGE)\n')
    command.chmod(0o500)
    pi = tmp_path / 'pi'
    pi.write_text('#!/bin/sh\nset -eu\n'
                  'python -c \'import sys, fixture_package; print(sys.prefix); print(sys.base_prefix)\'\n'
                  'fixture-command\n')
    pi.chmod(0o500)
    for name in ('workspace', 'configuration', 'sessions'):
        (tmp_path / name).mkdir()
    with TemporaryDirectory(prefix='hg-pi-fixture-') as socket_dir, socket.socket(socket.AF_UNIX) as server:
        endpoint = Path(socket_dir) / 'gateway.sock'
        server.bind(str(endpoint))
        args = sandbox_command(executable=pi, workspace=tmp_path / 'workspace',
                               configuration=tmp_path / 'configuration', sessions=tmp_path / 'sessions',
                               endpoint=endpoint, readonly={}, pi_arguments=[], python_environment=environment)
        result = subprocess.run(args, capture_output=True, text=True, check=False, timeout=10)
    assert result.returncode == 0, result.stderr
    assert result.stdout.splitlines() == ['/hg/python/venv', '/hg/python/runtime', 'synthetic package']


def test_role_reads_only_its_inputs_and_resumes_streamed_rpc(tmp_path, monkeypatch):
    _prepare_bwrap()
    monkeypatch.setenv("HG_FAKE_UPSTREAM_SECRET", "private")
    executable = tmp_path / "pi"
    executable.write_text(_LOCAL_PI, encoding="utf-8")
    executable.chmod(0o755)
    source = tmp_path / "source.txt"
    source.write_text("evidence", encoding="utf-8")
    events = []
    # Linux limits Unix socket path length, which long pytest roots can exceed.
    with TemporaryDirectory(prefix="hg-pi-test-") as sockets:
        endpoint = Path(sockets) / "role.sock"
        with socketserver.ThreadingUnixStreamServer(os.fspath(endpoint), _FakeGateway) as server:
            service = threading.Thread(target=server.serve_forever, daemon=True)
            service.start()
            try:
                settings = dict(
                    session_id="test-role", endpoint=endpoint, token="role-token", model="test-model",
                    system_prompt="Work on the authorized source.", executable=executable,
                    on_event=events.append, readonly={"/sources/source.txt": source},
                )
                with PiSession(tmp_path / "workspace", **settings) as pi:
                    pi.prompt("begin")
                    assert pi.wait() == {"type": "agent_settled"}
                    assert events[0]["message"]["text"] == "[redacted]"
                    pi.prompt("wait")
                    cancelled = threading.Event()
                    cancelled.set()
                    assert pi.wait(cancelled) is None
                    checkpoint = pi.runtime_directory / "checkpoint"
                with PiSession(tmp_path / "workspace", **settings) as pi:
                    pi.prompt("resume")
                    assert pi.wait() == {"type": "agent_settled"}
                assert checkpoint.read_text() == "prompt\nprompt\nclear_queue\nabort\nprompt\n"
                assert source.read_text() == "evidence"
            finally:
                server.shutdown()
                service.join()


def test_configured_executable_takes_precedence(tmp_path):
    executable = tmp_path / "custom-pi"
    executable.touch(mode=0o700)
    assert resolve_executable({"HG_CUSTOMIZATION_PI_BIN": os.fspath(executable), "PATH": ""}) == executable
    with pytest.raises(PiError, match="absolute"):
        resolve_executable({"HG_CUSTOMIZATION_PI_BIN": "./pi"})


def test_standalone_bundle_mounts_packaged_resources_without_the_parent(tmp_path):
    program = tmp_path / "pi"
    program.touch(mode=0o700)
    (tmp_path / "package.json").write_text('{"name":"@earendil-works/pi-coding-agent"}')
    (tmp_path / "native").mkdir()
    (tmp_path / "photon_rs_bg.wasm").touch()
    (tmp_path / "unrelated-secret").touch()
    command, mounts, requires_node = _pi_installation(program)
    assert not requires_node
    assert command == "/hg/pi/pi"
    assert {Path(source) for _, source, _ in mounts} == {
        program, tmp_path / "package.json", tmp_path / "native", tmp_path / "photon_rs_bg.wasm",
    }
    (tmp_path / "assets").symlink_to(tmp_path)
    with pytest.raises(ValueError, match="symbolic link"):
        _pi_installation(program)
