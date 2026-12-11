"""Build the process boundary for customization roles and relay host traffic."""
from __future__ import annotations

import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import socket
import socketserver
import subprocess
import sys
from threading import Thread


WORKSPACE = "/workspace"
AGENT_CONFIGURATION = "/hg/config"
SESSIONS = "/hg/sessions"
GATEWAY_SOCKET = "/hg/gateway.sock"
# This listener exists in the role's own network namespace.
GATEWAY_PORT = 19771
GATEWAY_URL = f"http://127.0.0.1:{GATEWAY_PORT}"
_SYSTEM_DIRECTORIES = (
    "/usr/bin", "/usr/lib", "/usr/lib64", "/usr/libexec",
    "/usr/share/locale", "/usr/share/terminfo", "/usr/share/zoneinfo",
)
_SYSTEM_ALIASES = ("/bin", "/sbin", "/lib", "/lib64")
_PRIVATE_ROOTS = {"usr", "bin", "sbin", "lib", "lib64", "etc", "proc", "dev",
                  "sys", "home", "tmp", "hg", "workspace"}
_PI_BUNDLE_FILES = ("package.json", "README.md", "CHANGELOG.md", "photon_rs_bg.wasm")
_PI_BUNDLE_DIRECTORIES = ("assets", "docs", "examples", "export-html", "native", "schemas", "theme")
_PYTHON_ROOT = PurePosixPath("/hg/python")
_PYTHON_VENV = _PYTHON_ROOT / "venv"
_PYTHON_RUNTIME = _PYTHON_ROOT / "runtime"
_PYTHON_VERSION = re.compile(r"(3\.\d+)(?:\.\d+)?\Z")
_EXECUTABLE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.+-]*\Z")


def _system_mounts():
    for name in _SYSTEM_DIRECTORIES:
        if Path(name).is_dir():
            yield ("--ro-bind", name, name)
    for name in _SYSTEM_ALIASES:
        path = Path(name)
        if path.is_symlink():
            yield ("--symlink", os.readlink(path), name)
        elif path.is_dir():
            yield ("--ro-bind", name, name)


def _pi_installation(executable: Path):
    """Mount the executable and its packaged dependencies only."""
    for parent in executable.parents:
        if parent.name == "node_modules":
            target = PurePosixPath("/hg/pi/node_modules")
            return str(target / executable.relative_to(parent)), [
                ("--ro-bind", str(parent), str(target)),
            ], True
    if executable.parent.name == "bin":
        releases = executable.parent.parent / "install"
        if (releases / "managed-install.json").is_file():
            command = "/hg/pi/bin/pi"
            return command, [
                ("--ro-bind", str(executable), command),
                ("--ro-bind", str(releases), "/hg/pi/install"),
            ], True
    package = executable.with_name("package.json")
    if executable.name == "pi" and package.is_file() and not package.is_symlink():
        try:
            metadata = json.loads(package.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            metadata = None
        if isinstance(metadata, dict) and metadata.get("name") == "@earendil-works/pi-coding-agent":
            # A standalone release resolves sibling resources relative to argv[0].
            # Never expose its parent directory or follow a replaced resource link.
            command = "/hg/pi/pi"
            mounts = [("--ro-bind", str(executable), command)]
            for name in (*_PI_BUNDLE_FILES, *_PI_BUNDLE_DIRECTORIES):
                resource = executable.with_name(name)
                if resource.is_symlink():
                    raise ValueError(f"Pi bundle resource must not be a symbolic link: {name}")
                packaged = resource.is_file() if name in _PI_BUNDLE_FILES else resource.is_dir()
                if packaged:
                    mounts.append(("--ro-bind", str(resource), f"/hg/pi/{name}"))
            return command, mounts, False
    command = "/hg/bin/pi"
    with executable.open("rb") as stream:
        uses_node = b"node" in stream.readline(256) if executable.suffix in {".js", ".mjs", ".cjs"} else False
    return command, [("--ro-bind", str(executable), command)], uses_node


def _readable_mounts(readonly):
    for destination, source in readonly.items():
        path = PurePosixPath(destination)
        if (
            not path.is_absolute()
            or len(path.parts) < 2
            or path.parts[1] in _PRIVATE_ROOTS
            or ".." in path.parts
        ):
            raise ValueError(f"Invalid Pi role mount: {destination}")
        host_path = Path(source).resolve(strict=True)
        if not (host_path.is_file() or host_path.is_dir()):
            raise ValueError(f"Pi role mount must be a regular file or directory: {destination}")
        yield ("--ro-bind", str(host_path), str(path))


def _python_mounts(python_environment, configuration):
    """Map a prepared CPython environment under an isolated sandbox prefix."""
    venv = Path(python_environment).resolve(strict=True)
    python = (venv / "bin/python").resolve(strict=True)
    config = {}
    for line in (venv / "pyvenv.cfg").read_text(encoding="utf-8").splitlines():
        name, _, value = line.partition("=")
        config[name.strip()] = value.strip()
    home = Path(config.get("home", ""))
    if not home.is_absolute() or home.name != "bin" or home.parent == Path("/"):
        raise ValueError("The prepared Python environment must declare its interpreter's bin directory")
    version = _PYTHON_VERSION.fullmatch(config.get("version_info", config.get("version", "")))
    base_bin = home.resolve(strict=True)
    if version is None or base_bin.name != "bin" or base_bin.parent == Path("/") or not (
        python.is_relative_to(base_bin) or python.is_relative_to(venv)
    ) or not python.is_file():
        raise ValueError("The prepared Python environment needs its matching base interpreter")
    version = version[1]
    python_name = f"python{version}"
    base = base_bin.parent
    standard_library = base / "lib" / python_name
    packages = venv / "lib" / python_name / "site-packages"
    if not (standard_library.is_dir() and standard_library.resolve(strict=True) == standard_library
            and packages.is_dir() and packages.resolve(strict=True) == packages):
        raise ValueError("The prepared Python environment needs its standard library and packages")

    configuration_file = configuration / "python-venv.cfg"
    configuration_file.write_text(
        f"home = {_PYTHON_RUNTIME}/bin\ninclude-system-site-packages = false\nversion = {version}\n",
        encoding="utf-8",
    )
    runtime_python = _PYTHON_RUNTIME / "bin" / python_name
    runtime_lib = _PYTHON_RUNTIME / "lib" / python_name
    mounts = [("--ro-bind", str(python), str(runtime_python)),
              ("--ro-bind", str(standard_library), str(runtime_lib)),
              ("--ro-bind", str(packages), str(_PYTHON_VENV / "lib" / python_name / "site-packages")),
              ("--ro-bind", str(configuration_file), str(_PYTHON_VENV / "pyvenv.cfg"))]
    # These directories belong to the host interpreter even when nested in its stdlib.
    for name in ("site-packages", "dist-packages"):
        if (standard_library / name).is_dir() and not (standard_library / name).is_symlink():
            mounts.append(("--tmpfs", str(runtime_lib / name)))
    # Standalone Pythons may load their libpython using an executable-relative RPATH.
    # System libraries remain available only under the existing system mounts.
    for library in sorted((base / "lib").glob(f"libpython{version}.so*")):
        if re.fullmatch(rf"libpython{re.escape(version)}\.so(?:\.\d+)*", library.name):
            real_library = library.resolve(strict=True)
            if real_library.is_file() and real_library.parent == base / "lib":
                mounts.append(("--ro-bind", str(real_library), str(_PYTHON_RUNTIME / "lib" / library.name)))
    for name in ("python", "python3", python_name):
        mounts.append(("--symlink", str(runtime_python), str(_PYTHON_VENV / "bin" / name)))

    # Preserve Python console commands generated for the prepared environment.
    # Activation scripts and unrelated host executables have no sandbox mapping.
    entrypoints = configuration / "python-entrypoints"
    entrypoints.mkdir()
    host_bin = {venv / "bin", Path(python_environment).absolute() / "bin"}
    shebangs = {f"#!{directory / name}".encode() for directory in host_bin
                for name in ("python", "python3", python_name)}
    for script in sorted((venv / "bin").iterdir()):
        if (not _EXECUTABLE_NAME.fullmatch(script.name) or script.is_symlink()
                or not script.is_file() or not os.access(script, os.X_OK)):
            continue
        with script.open("rb") as stream:
            if stream.readline(4096).rstrip(b"\r\n") not in shebangs:
                continue
            relocated_script = entrypoints / script.name
            with relocated_script.open("wb") as output:
                output.write(f"#!{_PYTHON_VENV}/bin/python\n".encode())
                shutil.copyfileobj(stream, output)
        relocated_script.chmod(0o500)
        mounts.append(("--ro-bind", str(relocated_script), str(_PYTHON_VENV / "bin" / script.name)))
    return _PYTHON_VENV, mounts


def sandbox_command(*, executable: Path, workspace: Path, configuration: Path,
                    sessions: Path, endpoint: Path, readonly, pi_arguments, python_environment=None):
    """Return the isolated argv. The child inherits no deployment environment."""
    bwrap = shutil.which("bwrap")
    if not bwrap:
        raise RuntimeError("Bubblewrap is required to run customization Pi roles")
    if not endpoint.is_socket():
        raise ValueError("Customization Pi requires a host Unix socket")
    path, mounts, requires_node = _pi_installation(executable)
    bundled_node = (
        Path(os.environ.get("XDG_DATA_HOME") or (Path.home() / ".local/share"))
        / "pi-node/current/bin/node"
    )
    node = shutil.which("node") or (str(bundled_node) if bundled_node.is_file() else None)
    if requires_node and not node:
        raise RuntimeError("Node.js is required by the selected Pi installation")
    if node:
        mounts.append(("--ro-bind", str(Path(node).resolve(strict=True)), "/hg/bin/node"))
    uv = shutil.which("uv")
    if uv:
        mounts.append(("--ro-bind", str(Path(uv).resolve(strict=True)), "/hg/bin/uv"))
    if python_environment is not None:
        venv, python_mounts = _python_mounts(python_environment, configuration)
        mounts.extend(python_mounts)
    else:
        venv = None

    argv = [bwrap, "--clearenv", "--die-with-parent", "--unshare-all",
            "--cap-drop", "ALL", "--proc", "/proc", "--dev", "/dev",
            "--tmpfs", "/tmp", "--dir", "/home/pi"]
    for mount in (*_system_mounts(), *mounts, *_readable_mounts(readonly)):
        argv.extend(mount)
    argv.extend([
        "--ro-bind", str(Path(__file__).resolve()), "/hg/launcher.py",
        "--bind", str(configuration), AGENT_CONFIGURATION,
    ])
    for name in ("models.json", "role.md", "mcp.json"):
        file = configuration / name
        if file.is_file():
            argv.extend(("--ro-bind", str(file), f"{AGENT_CONFIGURATION}/{name}"))
    argv.extend([
        "--bind", str(sessions), SESSIONS,
        "--bind", str(workspace), WORKSPACE,
        "--ro-bind", str(endpoint), GATEWAY_SOCKET,
        "--chdir", WORKSPACE,
    ])
    env = {
        "HOME": "/home/pi",
        "XDG_DATA_HOME": "/home/pi/.local/share",
        "XDG_CONFIG_HOME": "/home/pi/.config",
        "XDG_CACHE_HOME": "/home/pi/.cache",
        "PATH": "/hg/bin:/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "TMPDIR": "/tmp",
        "PYTHONNOUSERSITE": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    if venv is not None:
        env["PATH"] = f"/hg/bin:{venv}/bin:/usr/bin:/bin"
        env["VIRTUAL_ENV"] = str(venv)
    if uv:
        env["UV_CACHE_DIR"] = "/tmp/uv-cache"
    for name, value in env.items():
        argv.extend(("--setenv", name, value))
    argv.extend(("--", "/usr/bin/python3", "/hg/launcher.py", path, *pi_arguments))
    return argv


def _copy(source, target):
    try:
        while data := source.recv(65536):
            target.sendall(data)
    except OSError:
        for stream in (source, target):
            try:
                stream.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
    else:
        try:
            target.shutdown(socket.SHUT_WR)
        except OSError:
            pass


class _RoleGateway(socketserver.BaseRequestHandler):
    def handle(self):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as upstream:
            try:
                upstream.connect(GATEWAY_SOCKET)
            except OSError:
                return
            request = self.request
            upload = Thread(target=_copy, args=(request, upstream), daemon=True)
            upload.start()
            _copy(upstream, request)
            upload.join()


class _Relay(socketserver.ThreadingTCPServer):
    daemon_threads = True


def _main():
    # The relay is itself inside the same private network as Pi and forwards
    # each connection to precisely the one host socket mounted for this role.
    with _Relay(("127.0.0.1", GATEWAY_PORT), _RoleGateway) as server:
        serving = Thread(target=server.serve_forever, daemon=True)
        serving.start()
        return subprocess.call(sys.argv[1:])


if __name__ == "__main__":
    raise SystemExit(_main())
