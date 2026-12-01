"""Relocated DSH installs keep launch, facts, links and sandbox bindings together."""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import uuid
import venv

import pytest

from tools import configure_dsh_harness
from tools.configure_dsh_harness import configure, _runtime_directory

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "base_harness/deepseek-harness"


@pytest.fixture
def agent(monkeypatch):
    spec = importlib.util.spec_from_file_location("_dsh_relocated_test", SOURCE / "agent.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    for name in ("HG_AGENT_DSH", "HG_AGENT_DSH_ROOT", "HG_AGENT_NODE", "HG_AGENT_DSH_COMMAND"):
        monkeypatch.delenv(name, raising=False)
    return module


@pytest.fixture
def installation():
    # Runtime dependencies must live outside private /tmp. Keep harness/task
    # scratch on pytest's ordinary tmp_path so real sandbox tests exercise that
    # separation, and clean up every installation when the test ends.
    with tempfile.TemporaryDirectory(prefix="hg-dsh-runtime-", dir="/var/tmp") as directory:
        count = 0

        def create(tmp_path, *, full_farm=False):
            nonlocal count
            count += 1
            return _installation(tmp_path, full_farm=full_farm,
                                 runtime_base=Path(directory) / str(count))

        yield create


def _installation(tmp_path, *, full_farm=False, runtime_base=None):
    runtime_base = runtime_base or tmp_path
    harness = tmp_path / "candidate"
    shutil.copytree(SOURCE, harness)
    if not full_farm:
        (harness / "dsh_farm.tsv").write_text(
            "@example/one\tapps/cli/node_modules/one\n"
            "two\tapps/cli/node_modules/nested/node_modules/two\n")
    root = runtime_base / "another-user" / "relocated-dsh"
    cli = root / "apps/cli/lib/bin.js"
    cli.parent.mkdir(parents=True)
    cli.write_text("// fixture CLI; the fake Node owns execution\n")
    for line in (harness / "dsh_farm.tsv").read_text().splitlines():
        (root / line.split("\t")[1]).mkdir(parents=True, exist_ok=True)
    node = runtime_base / "node-install" / "bin/node"
    node.parent.mkdir(parents=True)
    node.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "if '--input-type=module' in sys.argv:\n"
        " print(json.dumps({'resolved': True, 'loader': os.environ['HG_PROBE_LOADER']}))\n"
        "elif '--dump-config' in sys.argv:\n"
        " print('- id: relocated-fixture')\n"
        "else:\n"
        " print('RELOCATED_DSH_ANSWER')\n")
    node.chmod(0o755)
    return harness, root, cli, node


def _use_copy(agent, monkeypatch, harness):
    monkeypatch.setattr(agent, "__file__", str(harness / "agent.py"))
    monkeypatch.setattr(agent, "FARM_MANIFEST", harness / "dsh_farm.tsv")


def test_preparation_records_paths_used_by_the_sandbox_and_all_farm_links(agent, monkeypatch, tmp_path, installation):
    harness, root, cli, node = installation(tmp_path, full_farm=True)
    receipt = configure(harness, root, str(node))
    assert receipt["farm_targets"] == 280
    manifest = json.loads((harness / "harness.json").read_text())
    assert manifest["runtime_paths"] == [str(root), str(node), str(node.parent.parent)]
    _use_copy(agent, monkeypatch, harness)
    # No runtime overrides: the prepared declaration must be enough after staging.
    selected = agent.runtime({"PATH": ""})
    assert selected["argv"] == [str(node), str(cli)]
    home = tmp_path / "scratch-home"
    assert agent._install_profile(home, selected["root"]) == 280
    farm = home / ".dsh/profiles/node_modules"
    for name, target in agent.farm_targets(root):
        assert (farm / name).is_symlink()
        assert (farm / name).readlink() == target
        assert (farm / name).resolve().is_relative_to(root)
    assert agent._install_profile(home, root) == -2


def test_npm_binding_needs_no_source_farm_and_checks_dependency_bytes(agent, monkeypatch, tmp_path, installation):
    harness, legacy_root, _, node = installation(tmp_path)
    (harness / "dsh_farm.tsv").unlink()
    project = legacy_root.parent / "package"
    cli = project / "node_modules/@deepseek-ai/dsh/lib/bin.js"
    cli.parent.mkdir(parents=True)
    cli.write_text("// npm CLI\n")
    (cli.parent.parent / "package.json").write_text(json.dumps({
        "name": "@deepseek-ai/dsh", "bin": {"dsh": "lib/bin.js"}, "version": "0.2.2-rc.1",
    }))
    lockfile = project / "package-lock.json"
    lockfile.write_text("{}\n")
    probes = []
    monkeypatch.setattr(configure_dsh_harness, "_probe_npm", probes.append)
    original = (harness / "harness.json").read_bytes()
    with pytest.raises(ValueError, match="npm version mismatch"):
        configure(harness, project, str(node), npm_version="0.2.2")
    assert (harness / "harness.json").read_bytes() == original
    assert not probes
    record = configure(harness, project, str(node), npm_version="0.2.2-rc.1")["identity"]
    assert probes == [record]
    assert record["farm_targets"] == []
    _use_copy(agent, monkeypatch, harness)
    selected = agent.runtime({"PATH": ""})
    assert selected["layout"] == "npm"
    assert selected["argv"] == [str(node), str(cli)]
    assert selected["version"] == "0.2.2-rc.1"
    lockfile.write_text('{"changed": true}\n')
    with pytest.raises(ValueError, match="dependency contents changed"):
        agent.runtime({"PATH": ""})


def test_prepared_installation_refuses_overrides_until_reprepared(agent, monkeypatch, tmp_path, installation):
    first = tmp_path / "first"
    first.mkdir()
    harness, first_root, _, node = installation(first)
    configure(harness, first_root, str(node))
    second = tmp_path / "second"
    second.mkdir()
    _, root, cli, other_node = installation(second)
    _use_copy(agent, monkeypatch, harness)
    with pytest.raises(ValueError, match='differs from the prepared'):
        agent.runtime({"HG_AGENT_DSH": str(cli), "HG_AGENT_NODE": str(other_node)})
    configure(harness, root, str(other_node))
    selected = agent.runtime({"HG_AGENT_DSH": str(cli), "HG_AGENT_NODE": str(other_node)})
    assert selected["root"] == root
    assert selected["argv"] == [str(other_node), str(cli)]
    home = tmp_path / "home"
    agent._install_profile(home, selected["root"])
    assert (home / ".dsh/profiles/node_modules/@example/one").readlink().is_relative_to(root)


def test_preparation_preserves_exact_node_after_symlink_resolution_and_in_sandbox_plan(agent, monkeypatch, tmp_path, installation):
    from eval.containers import sandbox

    harness, root, cli, node = installation(tmp_path)
    renamed = node.with_name("node-custom-version")
    node.rename(renamed)
    node.symlink_to(renamed)
    receipt = configure(harness, root, str(node))
    _use_copy(agent, monkeypatch, harness)
    selected = agent.runtime({"PATH": ""})
    assert selected["argv"] == [str(renamed), str(cli)]
    monkeypatch.setattr(sandbox, "_bwrap", lambda: "/fixture/bwrap")
    monkeypatch.setattr(sandbox, "_interpreter_mounts", lambda *args: ())
    work = tmp_path / "work"
    task = work / "task"
    task.mkdir(parents=True)
    platform = tmp_path / "platform"
    platform.mkdir()
    plan = sandbox.command(selected["argv"], platform=platform, work_root=work,
                           repo=harness, task_dir=task, env={},
                           runtime_paths=tuple(Path(p) for p in receipt["runtime_paths"]))
    for bound in (root, renamed, renamed.parent.parent):
        assert any(plan[index:index + 3] == ["--ro-bind", str(bound), str(bound)]
                   for index in range(len(plan) - 2))


@pytest.mark.parametrize("directory", ["/", "/usr", "/usr/local", "/usr/lib/nodejs", "/bin", "/lib64"])
def test_system_runtime_trees_cannot_replace_the_image(directory):
    with pytest.raises(ValueError, match="dedicated installation directory"):
        _runtime_directory(Path(directory), "Node installation")


@pytest.mark.parametrize("use_path", [False, True])
def test_system_node_alias_is_rejected_before_manifest_changes(tmp_path, monkeypatch, installation, use_path):
    harness, root, _, node = installation(tmp_path)
    configure(harness, root, str(node))
    original = (harness / "harness.json").read_bytes()
    # A shell stands in for a system Node: preparation only resolves an executable,
    # and the regression concerns its prefix, not which language it implements.
    system_binary = Path(shutil.which("sh")).resolve()
    alias = tmp_path / "bin/node"
    alias.parent.mkdir()
    alias.symlink_to(system_binary)
    monkeypatch.setenv("PATH", str(alias.parent))
    with pytest.raises(ValueError, match="Node installation.*outside system trees"):
        configure(harness, root, "node" if use_path else str(alias))
    assert (harness / "harness.json").read_bytes() == original
    assert not list(harness.glob(".dsh-manifest-*"))


@pytest.mark.parametrize("component", ["DSH root", "Node installation"])
def test_tmp_installation_alias_is_rejected_before_manifest_changes(tmp_path, installation, component):
    harness, root, _, node = installation(tmp_path)
    configure(harness, root, str(node))
    original = (harness / "harness.json").read_bytes()
    # Use explicit /tmp even when pytest's --basetemp lives elsewhere. Alias from
    # a supported directory to ensure the physical target is what gets checked.
    with tempfile.TemporaryDirectory(prefix="hg-dsh-hidden-", dir="/tmp") as directory:
        hidden = Path(directory)
        if component == "DSH root":
            shutil.copytree(root, hidden / "dsh")
            alias = root.with_name("aliased-dsh")
            alias.symlink_to(hidden / "dsh", target_is_directory=True)
            root = alias
        else:
            shutil.copy2(node, hidden / "node")
            alias = node.with_name("aliased-node")
            alias.symlink_to(hidden / "node")
            node = alias
        with pytest.raises(ValueError, match=component + ".*under /tmp"):
            configure(harness, root, str(node))
    assert (harness / "harness.json").read_bytes() == original
    assert not list(harness.glob(".dsh-manifest-*"))


@pytest.mark.skipif(shutil.which("bwrap") is None, reason="bubblewrap is not installed")
def test_prepared_runtime_executes_read_only_in_actual_native_sandbox(tmp_path, installation):
    from eval.containers import sandbox

    harness, root, cli, node = installation(tmp_path)
    prepared = configure(harness, root, str(node))
    work = tmp_path / "work"
    work.mkdir()
    task = tmp_path / "task"
    task.mkdir()
    private = tmp_path / "other-task-secret"
    private.write_text("must remain hidden")
    script = f'''
import json, pathlib, subprocess
cli, node = pathlib.Path({str(cli)!r}), pathlib.Path({str(node)!r})
assert cli.is_file()
assert subprocess.check_output([str(node), str(cli)], text=True).strip() == 'RELOCATED_DSH_ANSWER'
for target in (cli, node):
    try:
        target.write_text('changed')
    except OSError:
        pass
    else:
        raise AssertionError('runtime is writable: ' + str(target))
assert not pathlib.Path({str(ROOT / 'driver.py')!r}).exists()
assert not pathlib.Path({str(private)!r}).exists()
pathlib.Path({str(task / 'result')!r}).write_text('ok')
print('runtime-visible-and-read-only')
'''
    command = sandbox.command([sys.executable, "-c", script], platform=ROOT,
                              work_root=work, task_dir=task, repo=harness,
                              env={"PATH": os.defpath},
                              runtime_paths=tuple(Path(p) for p in prepared["runtime_paths"]))
    ran = subprocess.run(command, capture_output=True, text=True, timeout=15)
    assert ran.returncode == 0, ran.stderr
    assert ran.stdout.strip() == "runtime-visible-and-read-only"
    assert (task / "result").read_text() == "ok"


@pytest.mark.skipif(shutil.which("docker") is None, reason="Docker is not installed")
def test_prepared_runtime_preserves_image_python_and_executes_in_container(tmp_path, installation):
    from eval.containers import container

    image = "python:3.12-slim"
    inspected = subprocess.run(["docker", "image", "inspect", image], capture_output=True, timeout=15)
    if inspected.returncode:
        pytest.skip(f"Docker unavailable or no cached {image}; this test never pulls images")
    harness, root, cli, node = installation(tmp_path)
    node.write_text('#!/bin/sh\ntest -r "$1" || exit 2\nprintf "DSH_FIXTURE_OK\\n"\n')
    prepared = configure(harness, root, str(node))
    task = tmp_path / "task"
    task.mkdir()
    script = f'''
import pathlib, subprocess, sys
assert sys.version_info[:2] == (3, 12)
assert pathlib.Path({str(cli)!r}).is_file()
assert subprocess.check_output([{str(node)!r}, {str(cli)!r}], text=True).strip() == 'DSH_FIXTURE_OK'
for target in ({str(cli)!r}, {str(node)!r}):
    try:
        pathlib.Path(target).write_text('changed')
    except OSError:
        pass
    else:
        raise AssertionError('runtime is writable: ' + target)
print('image-python-and-runtime-ok')
'''
    name = "hg-dsh-runtime-test-" + uuid.uuid4().hex[:12]
    command = container.command(["/usr/local/bin/python", "-c", script], image=image,
                                task_dir=task, task_mount="/task", harness_root=harness,
                                readonly_paths=tuple(Path(p) for p in prepared["runtime_paths"]),
                                limits={"memory": "128m", "cpus": 0.5, "pids": 64})
    command[2:2] = ["--pull=never", "--name", name]
    try:
        ran = subprocess.run(command, capture_output=True, text=True, timeout=30)
        assert ran.returncode == 0, ran.stderr
        assert ran.stdout.strip() == "image-python-and-runtime-ok"
    finally:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=15)


def test_one_runtime_drives_launch_configuration_dump_and_loader_probe(agent, monkeypatch, tmp_path, installation):
    harness, root, cli, node = installation(tmp_path)
    configure(harness, root, str(node))
    _use_copy(agent, monkeypatch, harness)
    monkeypatch.setenv("HOME", str(tmp_path / "task-home"))
    monkeypatch.setenv("TMPDIR", str(tmp_path / "task-temp"))
    monkeypatch.setenv("HG_AGENT_MODEL", "fixture-model")
    monkeypatch.setenv("HG_AGENT_BASE_URL", "http://127.0.0.1:1/v1")
    work = tmp_path / "task"
    work.mkdir()
    assert agent.run({"task_id": "synthetic", "goal": "Return a fixture answer."}, work) == 0
    assert (work / "answer.txt").read_text().strip() == "RELOCATED_DSH_ANSWER"
    trace = [json.loads(line) for line in (work / "trace.jsonl").read_text().splitlines()]
    assert trace[0]["harness_identity"]["agent_backend"] == "openai"
    facts = next(row["harness_facts"] for row in trace if "harness_facts" in row)
    assert facts["dump_ok"] is True
    assert facts["runtime_node"] == str(node)
    assert facts["runtime_cli"] == str(cli)
    profile = next(row["profile"] for row in trace if "profile" in row)
    assert profile["links_created"] == 2
    assert profile["runtime_root"] == str(root)
    assert profile["loader"] == str(root / "vendor/loader/lib/index.js")


def test_opaque_command_wrapper_owns_its_runtime_and_is_used_for_dump(agent, monkeypatch, tmp_path):
    wrapper = tmp_path / "custom wrapper.py"
    wrapper.write_text(
        "import sys\n"
        "print('- id: wrapper' if '--dump-config' in sys.argv else 'WRAPPER_ANSWER')\n")
    monkeypatch.setenv("HG_AGENT_DSH_COMMAND", shlex.join([sys.executable, str(wrapper), "--key=private-fixture"]))
    # An opaque wrapper must not depend on a Node override it does not use.
    monkeypatch.setenv("HG_AGENT_NODE", str(tmp_path / "unused-missing-node"))
    monkeypatch.setenv("HOME", str(tmp_path / "wrapper-home"))
    monkeypatch.setenv("TMPDIR", str(tmp_path / "wrapper-temp"))
    monkeypatch.delenv("HG_AGENT_BASE_URL", raising=False)
    work = tmp_path / "wrapper-task"
    work.mkdir()
    assert agent.run({"goal": "Use the fixture wrapper."}, work) == 0
    assert (work / "answer.txt").read_text().strip() == "WRAPPER_ANSWER"
    trace = [json.loads(line) for line in (work / "trace.jsonl").read_text().splitlines()]
    assert trace[0]["harness_identity"]["agent_backend"] == "unknown"
    facts = next(row["harness_facts"] for row in trace if "harness_facts" in row)
    assert facts["dump_ok"] is True
    assert facts["runtime_cli"] is None
    assert facts["runtime_command_sha"]
    assert "private-fixture" not in (work / "trace.jsonl").read_text()
    profile = next(row["profile"] for row in trace if "profile" in row)
    assert profile["links_created"] is None
    assert profile["probe_skipped"] == "custom command owns its runtime"
    assert not (tmp_path / "wrapper-home/.dsh/profiles/node_modules").exists()


@pytest.fixture
def wrapper_venv():
    # Native runtime mounts must be outside private /tmp. A no-pip environment
    # with one private module distinguishes its Python from the symlink target.
    with tempfile.TemporaryDirectory(prefix="hg-dsh-wrapper-", dir="/var/tmp") as directory:
        prefix = Path(directory) / "venv"
        venv.EnvBuilder(with_pip=False, symlinks=True).create(prefix)
        python = prefix / "bin/python"
        assert python.is_symlink()
        purelib = subprocess.check_output(
            [str(python), "-c", "import sysconfig; print(sysconfig.get_path('purelib'))"],
            text=True).strip()
        (Path(purelib) / "dsh_venv_only_fixture.py").write_text("TOKEN = 'venv-only'\n")
        wrapper = prefix / "wrapper.py"
        wrapper.write_text(
            "import json, sys\n"
            "from dsh_venv_only_fixture import TOKEN\n"
            "if '--dump-config' in sys.argv:\n"
            "    print('- id: venv-wrapper')\n"
            "else:\n"
            "    print(json.dumps({'token': TOKEN, 'prefix': sys.prefix, 'base_prefix': sys.base_prefix}))\n")
        yield prefix, python, wrapper


@pytest.mark.parametrize("spelling", ["absolute", "path", "relative"])
@pytest.mark.parametrize("sandboxed", [False, True], ids=["host", "native"])
def test_custom_command_preserves_venv_imports_during_dump_and_execution(
        agent, monkeypatch, tmp_path, wrapper_venv, spelling, sandboxed):
    if sandboxed and shutil.which("bwrap") is None:
        pytest.skip("bubblewrap is not installed")
    prefix, python, wrapper = wrapper_venv
    harness = tmp_path / "candidate"
    shutil.copytree(SOURCE, harness)
    manifest = json.loads((harness / "harness.json").read_text())
    manifest["runtime_paths"] = [str(prefix), sys.base_prefix]
    (harness / "harness.json").write_text(json.dumps(manifest))
    _use_copy(agent, monkeypatch, harness)
    work = tmp_path / "task"
    work.mkdir()
    work_root = tmp_path / "work"
    work_root.mkdir()
    executable = {"absolute": str(python), "path": "python", "relative": "venv/bin/python"}[spelling]
    env = {"HG_AGENT_DSH_COMMAND": shlex.join([executable, str(wrapper)]),
           "PATH": str(python.parent) + os.pathsep + os.defpath,
           "HOME": str(work / "home"), "TMPDIR": str(work / "temp"),
           "PYTHONDONTWRITEBYTECODE": "1"}
    # Resolution occurs in a different directory from the wrapper subprocess.
    # The relative interpreter must become absolute without losing its venv.
    monkeypatch.chdir(prefix.parent)
    if sandboxed:
        from eval.containers import sandbox

        script = f'''
import importlib.util
from pathlib import Path
spec = importlib.util.spec_from_file_location('fixture_agent', {str(harness / 'agent.py')!r})
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)
raise SystemExit(agent.run({{'goal': 'Use the venv wrapper.'}}, Path({str(work)!r})))
'''
        command = sandbox.command([sys.executable, "-c", script], platform=ROOT,
                                  work_root=work_root, task_dir=work, repo=harness, env=env,
                                  runtime_paths=tuple(Path(p) for p in manifest["runtime_paths"]))
        ran = subprocess.run(command, cwd=prefix.parent, env=env,
                             capture_output=True, text=True, timeout=20)
        assert ran.returncode == 0, ran.stderr or (work / "trace.jsonl").read_text()
    else:
        for name, value in env.items():
            monkeypatch.setenv(name, value)
        monkeypatch.delenv("PYTHONPATH", raising=False)
        assert agent.run({"goal": "Use the venv wrapper."}, work) == 0, (work / "trace.jsonl").read_text()
    answer = json.loads((work / "answer.txt").read_text())
    assert answer == {"token": "venv-only", "prefix": str(prefix), "base_prefix": sys.base_prefix}
    trace = [json.loads(line) for line in (work / "trace.jsonl").read_text().splitlines()]
    facts = next(row["harness_facts"] for row in trace if "harness_facts" in row)
    assert facts["dump_ok"] is True
    assert facts["row_ids"] == ["venv-wrapper"]
    assert facts["runtime_node"] is None
    profile = next(row["profile"] for row in trace if "profile" in row)
    assert profile["probe_skipped"] == "custom command owns its runtime"


def test_direct_node_command_uses_its_interpreter_for_launch_dump_and_loader(agent, monkeypatch, tmp_path, installation):
    harness, root, cli, node_b = installation(tmp_path)
    configure(harness, root, str(node_b))
    # Legacy unbound diagnostics still support opaque/direct wrapper overrides.
    manifest_path = harness / 'harness.json'
    legacy = json.loads(manifest_path.read_text())
    legacy.pop('_dsh_runtime')
    manifest_path.write_text(json.dumps(legacy))
    _use_copy(agent, monkeypatch, harness)
    node_a = tmp_path / "different-node-install/bin/node-a"
    node_a.parent.mkdir(parents=True)
    node_a.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "if '--input-type=module' in sys.argv:\n"
        " print(json.dumps({'node_fixture': 'A', 'loader': os.environ['HG_PROBE_LOADER']}))\n"
        "elif '--dump-config' in sys.argv:\n"
        " print('- id: node-a')\n"
        "else:\n"
        " print('NODE_A_ANSWER')\n")
    node_a.chmod(0o755)
    monkeypatch.setenv("HG_AGENT_DSH_COMMAND", shlex.join([str(node_a), str(cli), "--fixture-option"]))
    # Both other selection mechanisms point at B; neither may replace command A.
    monkeypatch.setenv("HG_AGENT_NODE", str(node_b))
    monkeypatch.setenv("HG_AGENT_DSH", str(tmp_path / "unused-install/apps/cli/lib/bin.js"))
    monkeypatch.setenv("HOME", str(tmp_path / "node-a-home"))
    monkeypatch.setenv("TMPDIR", str(tmp_path / "node-a-temp"))
    work = tmp_path / "node-a-task"
    work.mkdir()
    assert agent.run({"goal": "Use the selected interpreter."}, work) == 0
    assert (work / "answer.txt").read_text().strip() == "NODE_A_ANSWER"
    trace = [json.loads(line) for line in (work / "trace.jsonl").read_text().splitlines()]
    facts = next(row["harness_facts"] for row in trace if "harness_facts" in row)
    assert facts["runtime_node"] == str(node_a)
    assert facts["row_ids"] == ["node-a"]
    profile = next(row["profile"] for row in trace if "profile" in row)
    assert profile["node_fixture"] == "A"
    assert profile["runtime_root"] == str(root)


def test_opaque_wrapper_with_explicit_root_keeps_farm_but_does_not_guess_node(agent, monkeypatch, tmp_path, installation):
    harness, root, _, node_b = installation(tmp_path)
    configure(harness, root, str(node_b))
    # Legacy unbound diagnostics still support opaque/direct wrapper overrides.
    manifest_path = harness / 'harness.json'
    legacy = json.loads(manifest_path.read_text())
    legacy.pop('_dsh_runtime')
    manifest_path.write_text(json.dumps(legacy))
    _use_copy(agent, monkeypatch, harness)
    wrapper = tmp_path / "opaque.py"
    wrapper.write_text("print('OPAQUE_ANSWER')\n")
    monkeypatch.setenv("HG_AGENT_DSH_COMMAND", shlex.join([sys.executable, str(wrapper)]))
    monkeypatch.setenv("HG_AGENT_DSH_ROOT", str(root))
    monkeypatch.setenv("HG_AGENT_NODE", str(node_b))
    monkeypatch.setenv("HOME", str(tmp_path / "opaque-home"))
    monkeypatch.setenv("TMPDIR", str(tmp_path / "opaque-temp"))
    work = tmp_path / "opaque-task"
    work.mkdir()
    assert agent.run({"goal": "Use an opaque wrapper."}, work) == 0
    assert (work / "answer.txt").read_text().strip() == "OPAQUE_ANSWER"
    trace = [json.loads(line) for line in (work / "trace.jsonl").read_text().splitlines()]
    facts = next(row["harness_facts"] for row in trace if "harness_facts" in row)
    assert facts["runtime_node"] is None
    profile = next(row["profile"] for row in trace if "profile" in row)
    assert profile["links_created"] == 2
    assert profile["probe_skipped"] == "custom command owns its runtime"


def test_missing_target_refuses_before_profile_or_manifest_changes(agent, monkeypatch, tmp_path, installation):
    harness, root, _, node = installation(tmp_path)
    _use_copy(agent, monkeypatch, harness)
    (root / "apps/cli/node_modules/one").rmdir()
    old_manifest = (harness / "harness.json").read_bytes()
    home = tmp_path / "no-partial-home"
    with pytest.raises(ValueError, match="dependency is missing"):
        agent._install_profile(home, root)
    assert not home.exists()
    with pytest.raises(ValueError, match="dependency is missing"):
        configure(harness, root, str(node))
    assert (harness / "harness.json").read_bytes() == old_manifest
    assert not list(harness.glob(".dsh-manifest-*"))


@pytest.mark.parametrize("row", [
    "../escape\tapps/cli/node_modules/one", "@scope/../../escape\tapps/cli/node_modules/one",
    "/absolute\tapps/cli/node_modules/one", "one\t/etc", "one\t../outside",
    "one\tapps//cli/node_modules/one", "one\tapps/cli/node_modules/one\textra",
    "one\\bad\tapps/cli/node_modules/one",
])
def test_unsafe_farm_rows_are_rejected_before_writing(agent, monkeypatch, tmp_path, row):
    harness, root, _, _ = _installation(tmp_path)
    _use_copy(agent, monkeypatch, harness)
    (harness / "dsh_farm.tsv").write_text(row + "\n")
    home = tmp_path / "no-partial-home"
    with pytest.raises(ValueError, match="(unsafe|invalid) DSH farm row"):
        agent._install_profile(home, root)
    assert not home.exists()


def test_dependency_symlink_outside_root_is_rejected(agent, monkeypatch, tmp_path):
    harness, root, _, _ = _installation(tmp_path)
    _use_copy(agent, monkeypatch, harness)
    target = root / "apps/cli/node_modules/one"
    target.rmdir()
    outside = tmp_path / "external-package"
    outside.mkdir()
    target.symlink_to(outside)
    with pytest.raises(ValueError, match="escapes its installation"):
        agent._install_profile(tmp_path / "home", root)


def test_dependency_symlink_loop_is_an_actionable_validation_error(agent, monkeypatch, tmp_path):
    harness, root, _, _ = _installation(tmp_path)
    _use_copy(agent, monkeypatch, harness)
    target = root / "apps/cli/node_modules/one"
    target.rmdir()
    target.symlink_to(target)
    home = tmp_path / "no-partial-loop-home"
    with pytest.raises(ValueError, match="DSH dependency cannot be resolved"):
        agent._install_profile(home, root)
    assert not home.exists()


def test_an_existing_farm_cannot_silently_keep_links_to_the_previous_install(agent, monkeypatch, tmp_path):
    harness, root, _, _ = _installation(tmp_path)
    _use_copy(agent, monkeypatch, harness)
    home = tmp_path / "home"
    agent._install_profile(home, root)
    other = tmp_path / "other"
    other.mkdir()
    _, new_root, _, _ = _installation(other)
    with pytest.raises(ValueError, match="stale or missing link"):
        agent._install_profile(home, new_root)


def test_mismatched_explicit_root_and_cli_are_refused(agent, tmp_path):
    _, root, cli, node = _installation(tmp_path)
    with pytest.raises(ValueError, match="different installations"):
        agent.runtime({"HG_AGENT_DSH_ROOT": str(root / "another"),
                       "HG_AGENT_DSH": str(cli), "HG_AGENT_NODE": str(node)})


def test_unprepared_harness_explains_required_configuration(agent):
    with pytest.raises(ValueError, match="configure_dsh_harness.py"):
        agent.runtime({"PATH": ""})


def test_loader_diagnostic_records_missing_configuration_without_raising(agent, tmp_path):
    result = agent._loader_probe(tmp_path, {"PATH": ""})
    assert "DSH is not configured" in result["probe_error"]


@pytest.mark.parametrize('part', ['source', 'node', 'farm'])
def test_prepared_content_mutation_refuses_before_launch(agent, monkeypatch, tmp_path, installation, part):
    harness, root, cli, node = installation(tmp_path)
    configure(harness, root, str(node))
    _use_copy(agent, monkeypatch, harness)
    if part == 'source':
        target = root / 'apps/cli/node_modules/one/changed.js'
        target.write_text('first')
        configure(harness, root, str(node))
        before = target.stat()
        target.write_text('other')
        os.utime(target, ns=(before.st_atime_ns, before.st_mtime_ns))
    elif part == 'node':
        node.write_text(node.read_text() + '# changed runtime bytes\n')
    else:
        (harness / 'dsh_farm.tsv').write_text('other\tapps/cli/node_modules/one\n')
    with pytest.raises(ValueError, match='changed'):
        agent.runtime({'PATH': ''})


def test_external_dependency_requires_explicit_binding_and_is_content_pinned(agent, monkeypatch, tmp_path, installation):
    harness, root, _, node = installation(tmp_path)
    external = root.parent / 'external-dependency'
    external.mkdir()
    dependency = external / 'runtime.js'
    dependency.write_text('first module')
    (root / 'external-link').symlink_to(external, target_is_directory=True)
    original = (harness / 'harness.json').read_bytes()
    with pytest.raises(ValueError, match='explicit --runtime'):
        configure(harness, root, str(node))
    assert (harness / 'harness.json').read_bytes() == original
    configure(harness, root, str(node), runtime_paths=(external,))
    _use_copy(agent, monkeypatch, harness)
    assert agent.runtime({})['root'] == root
    dependency.write_text('other module')
    with pytest.raises(ValueError, match='contents changed'):
        agent.runtime({})


def test_prepared_symlink_retarget_same_bytes_changes_identity(agent, monkeypatch, tmp_path, installation):
    harness, root, _, node = installation(tmp_path)
    first, second = root / 'first.js', root / 'second.js'
    first.write_text('same bytes')
    second.write_bytes(first.read_bytes())
    link = root / 'selected.js'
    link.symlink_to(first)
    configure(harness, root, str(node))
    _use_copy(agent, monkeypatch, harness)
    link.unlink()
    link.symlink_to(second)
    with pytest.raises(ValueError, match='contents changed'):
        agent.runtime({})


def test_prepared_resolver_uses_trusted_forbidden_roots(agent, monkeypatch, tmp_path, installation):
    harness, root, _, node = installation(tmp_path)
    configure(harness, root, str(node))
    spec = importlib.util.spec_from_file_location('_dsh_trusted_test', SOURCE / 'dsh_runtime.py')
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)
    with pytest.raises(ValueError, match='overlaps'):
        helper.resolve(harness, {}, forbidden=(root,))


def test_preparation_runs_no_cli_or_model(agent, monkeypatch, tmp_path, installation):
    harness, root, _, node = installation(tmp_path)
    monkeypatch.setattr(subprocess, 'run', lambda *a, **k: pytest.fail('preparation executed a process'))
    receipt = configure(harness, root, str(node))
    assert receipt['identity']['inventory']['files'] >= 2


def test_prepared_bare_node_override_must_resolve_to_fixed_interpreter(agent, monkeypatch, tmp_path, installation):
    harness, root, cli, node = installation(tmp_path)
    configure(harness, root, str(node))
    _use_copy(agent, monkeypatch, harness)
    selected = agent.runtime({'PATH': str(node.parent), 'HG_AGENT_NODE': 'node',
                              'HG_AGENT_DSH_COMMAND': shlex.join(['node', str(cli)])})
    assert selected['argv'] == [str(node), str(cli)]
    different = node.parent.parent.parent / 'other-node-bin'
    different.mkdir()
    (different / 'node').write_bytes(node.read_bytes())
    (different / 'node').chmod(0o755)
    with pytest.raises(ValueError, match='differs from the prepared'):
        agent.runtime({'PATH': str(different), 'HG_AGENT_NODE': 'node'})



def test_prepared_script_node_is_not_claimed_cacheable(agent, monkeypatch, tmp_path, installation):
    harness, root, _, node = installation(tmp_path)
    receipt = configure(harness, root, str(node))
    assert receipt['identity']['cacheable'] is False
    assert 'host OS libraries' in receipt['identity']['scope']
    _use_copy(agent, monkeypatch, harness)
    assert agent.runtime({})['cacheable'] is False


def test_prepared_elf_node_has_explicit_content_scope(agent, monkeypatch, tmp_path, installation):
    harness, root, _, node = installation(tmp_path)
    shutil.copyfile('/bin/true', node)
    node.chmod(0o755)
    receipt = configure(harness, root, str(node))
    assert receipt['identity']['cacheable'] is True
    _use_copy(agent, monkeypatch, harness)
    assert agent.runtime({})['cacheable'] is True


@pytest.mark.parametrize('variable', ['NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_AUDIT', 'LD_LIBRARY_PATH'])
@pytest.mark.parametrize('node_kind', ['elf', 'script'])
def test_prepared_dsh_refuses_ambient_loader_without_exposing_value(agent, monkeypatch, tmp_path, installation, variable, node_kind):
    harness, root, _, node = installation(tmp_path)
    if node_kind == 'elf':
        shutil.copyfile('/bin/true', node)
        node.chmod(0o755)
    configure(harness, root, str(node))
    before = (harness / 'harness.json').read_bytes()
    _use_copy(agent, monkeypatch, harness)
    value = 'authored-private-loader-value'
    monkeypatch.setenv(variable, value)
    monkeypatch.setattr(subprocess, 'run', lambda *a, **k: pytest.fail('started DSH or a model'))
    with pytest.raises(ValueError) as refusal:
        configure(harness, root, str(node))
    assert variable in str(refusal.value) and value not in str(refusal.value)
    with pytest.raises(ValueError) as refusal:
        agent.runtime({variable: value})
    assert variable in str(refusal.value) and value not in str(refusal.value)
    assert (harness / 'harness.json').read_bytes() == before
