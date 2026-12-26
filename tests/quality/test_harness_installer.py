"""Offline checks of version selection, npm integrity and installation publication."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace

import pytest

from harnessgrad.cli import main
from harnessgrad.execution import node_toolchain
from harnessgrad.execution.harness_validation import check, source_identity
from tools import install_harness


def test_invalid_version_never_creates_installation(tmp_path, capsys):
    assert main(["harness", "list", "--available"]) == 0
    supported = capsys.readouterr().out
    assert "openclaw 2026.3.13" not in supported
    assert "openclaw 2026.11.2" in supported
    assert "openclaw 2026.11.3" in supported
    assert "openclaw 2026.12.1" in supported
    assert "openclaw 2026.12.4" in supported
    assert "openclaw 2026.12.6" in supported
    assert "openclaw 2026.12.8" in supported
    assert "openclaw 2026.12.10" in supported
    assert "openclaw 2026.12.12" in supported
    assert "openclaw 2026.12.13" in supported
    assert "codex 0.166.0" in supported
    assert "codex 0.167.0" in supported
    assert "codex 0.167.1" in supported
    assert "codex 0.167.2" in supported
    assert "codex 0.169.0" in supported
    assert "codex 0.172.0" in supported
    assert "codex 0.173.0" in supported
    assert "codex 0.174.0" in supported
    assert "codex 0.175.0" in supported
    assert "codex 0.177.0" in supported
    assert "codex 0.177.3" in supported
    assert "codex 0.178.0 (Node.js 26.15.0, npm 11.21.3, Linux x86-64)" in supported
    assert "codex 0.179.0 (Node.js 26.15.0, npm 11.21.3, Linux x86-64)" in supported
    assert "codex 0.180.0 (Node.js 26.15.0, npm 11.21.3, Linux x86-64)" in supported
    assert "pi 1.10.0 (editable Node.js 26.15.0, npm 11.21.3 on Linux x86-64;" in supported
    assert "pi 1.11.0 (editable Node.js 26.15.0, npm 11.21.3 on Linux x86-64;" in supported
    assert "pi 1.12.0 (editable Node.js 26.15.0, npm 11.21.3 on Linux x86-64;" in supported
    assert "opencode 1." not in supported
    for version in ("2.2.6", "2.2.7", "2.3.0", "2.4.0", "2.4.1"):
        assert f"opencode {version} (fixed GitHub Release, Linux x86-64)" in supported
    assert "opencode 2.4.2 (editable Bun 1.4.4; fixed GitHub Release" in supported
    assert "opencode 2.4.3 (editable Bun 1.4.4; fixed GitHub Release" in supported
    assert "opencode 2.4.4 (editable Bun 1.4.4; fixed GitHub Release" in supported
    assert "opencode 2.4.5 (editable Bun 1.4.4; fixed GitHub Release" in supported
    assert "opencode 2.5.0 (editable Bun 1.4.4; fixed GitHub Release" in supported
    assert "opencode 2.5.1 (editable Bun 1.4.4; fixed GitHub Release" in supported
    assert "opencode 2.6.6 (editable Bun 1.4.4; fixed GitHub Release" in supported
    assert "opencode 2.6.7 (editable Bun 1.4.4; fixed GitHub Release" in supported
    for name, versions in (("pi", ("1.6.0", "1.7.0", "1.8.0", "1.9.1", "1.10.0", "1.11.0", "1.12.0")),
                           ("oh-my-pi", ("19.2.0", "19.4.1", "19.4.8", "19.4.9", "19.4.11", "19.5.1", "19.7.0")),
                           ("hermes-agent", ("0.23.4", "0.23.6", "1.0.0", "1.0.1", "1.0.2", "1.0.4", "1.0.6"))):
        for version in versions:
            assert f"{name} {version} (" in supported
    assert "deepseek-harness 0.2.2-rc.1" in supported
    assert "deepseek-harness 0.2.2-rc.3" in supported
    assert "deepseek-harness 0.2.2-rc.5" in supported
    assert "deepseek-harness 0.3.0-rc.3" in supported
    assert "deepseek-harness 0.3.0-rc.4" in supported
    assert "deepseek-harness 0.3.0-rc.5" in supported
    root = tmp_path / "store"
    assert main(["harness", "install", "openclaw", "--version", "latest",
                 "--install-root", str(root)]) == 1
    assert "exact YYYY.M.D release" in capsys.readouterr().err
    assert not root.exists()


@pytest.mark.parametrize("name, latest, earlier, label", [
    ("openclaw", "2026.12.13", "2026.12.12", "OpenClaw"),
    ("codex", "0.180.0", "0.179.0", "Codex"),
    ("opencode", "2.6.7", "2.6.6", "OpenCode"),
    ("oh-my-pi", "19.7.0", "19.5.1", "Oh My Pi"),
])
@pytest.mark.parametrize("explicit", [False, True])
def test_install_selects_latest_verified_version_only_when_omitted(tmp_path, capsys, monkeypatch,
                                                                name, latest, earlier, label, explicit):
    prepared = tmp_path / "harness"

    def install(harness, version, root):
        assert harness == name
        assert version == (earlier if explicit else latest)
        assert root == tmp_path
        return prepared

    monkeypatch.setattr(install_harness, "install_harness", install)
    args = ["harness", "install", name, "--install-root", str(tmp_path)]
    if explicit:
        args.extend(["--version", earlier])
    assert main(args) == 0
    captured = capsys.readouterr()
    assert captured.out == f"{prepared}\n"
    if not explicit:
        assert captured.err == f"Using latest verified {label} version {latest} (--version omitted).\n"
    else:
        assert captured.err == ""


def test_deepseek_default_accepts_verified_prereleases(tmp_path, capsys, monkeypatch):
    version = "0.3.0-rc.5"
    release = install_harness._recipe("deepseek-harness", version)
    assert release.package == "@deepseek-ai/dsh"
    assert release.integrity == install_harness.DSH_RELEASES[version]
    assert not release.rebuild
    with pytest.raises(ValueError, match="exact"):
        install_harness._recipe("deepseek-harness", "latest")
    installed = []
    monkeypatch.setattr(install_harness, "install_harness",
                        lambda name, version, root: installed.append((name, version, root)) or root)
    assert main(["harness", "install", "deepseek-harness", "--install-root", str(tmp_path)]) == 0
    assert installed == [("deepseek-harness", version, tmp_path)]
    assert f"Using latest verified DeepSeek Harness version {version}" in capsys.readouterr().err
    assert sorted(["0.2.2-rc.10", "0.2.2", "0.2.1", "0.2.2-rc.2"],
                  key=install_harness._version_key) == ["0.2.1", "0.2.2-rc.2", "0.2.2-rc.10", "0.2.2"]


def test_hermes_defaults_to_fixed_and_accepts_editable(tmp_path, monkeypatch, capsys):
    def install(version, root, *, mode):
        assert version == "1.0.6"
        return root / mode

    monkeypatch.setattr(install_harness.hermes, "install", install)
    monkeypatch.setattr(install_harness.installation_store, "publish", lambda *_: None)
    argv = ["harness", "install", "hermes-agent", "--install-root", str(tmp_path)]
    assert main(argv) == 0
    assert capsys.readouterr().out.strip() == str(tmp_path / "fixed")
    assert main([*argv, "--mode", "editable"]) == 0
    assert capsys.readouterr().out.strip() == str(tmp_path / "editable")


def test_single_mode_accepts_only_fixed_and_loop_has_no_mode(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(install_harness.omp, "install", lambda version, root: root / "fixed")
    monkeypatch.setattr(install_harness.installation_store, "publish", lambda *_: None)
    argv = ["harness", "install", "oh-my-pi", "--install-root", str(tmp_path)]
    assert main([*argv, "--mode", "fixed"]) == 0
    assert capsys.readouterr().out.strip() == str(tmp_path / "fixed")
    assert main([*argv, "--mode", "editable"]) == 1
    assert "mode" in capsys.readouterr().err
    for mode in ("fixed", "editable"):
        assert main(["harness", "install", "loop", "--mode", mode, "--install-root", str(tmp_path)]) == 1
        assert "mode" in capsys.readouterr().err


def test_opencode_defaults_to_fixed_and_accepts_editable(tmp_path, monkeypatch, capsys):
    def editable(version, root):
        assert version == "2.6.7"
        return root / "editable"

    def fixed(version, root, **kwargs):
        assert version == "2.6.7"
        assert kwargs["repository"] == "anomalyco/opencode"
        return root / "fixed"

    monkeypatch.setattr(install_harness.opencode, "_editable", editable)
    monkeypatch.setattr(install_harness.opencode, "install_native_release", fixed)
    monkeypatch.setattr(install_harness.installation_store, "publish", lambda *_: None)
    argv = ["harness", "install", "opencode", "--install-root", str(tmp_path)]
    assert main(argv) == 0
    assert capsys.readouterr().out.strip() == str(tmp_path / "fixed")
    assert main([*argv, "--mode", "editable"]) == 0
    assert capsys.readouterr().out.strip() == str(tmp_path / "editable")


@pytest.mark.parametrize("stale_template", [False, True])
def test_opencode_editable_seed_is_usable_by_harness_path(monkeypatch, capsys, stale_template):
    from eval.ckpt.git_state import commit_state, materialize, stage_workspace

    installer = install_harness.opencode
    monkeypatch.setattr(installer.platform, "system", lambda: "Linux")
    monkeypatch.setattr(installer.platform, "machine", lambda: "x86_64")

    def source_archive(version, instance, source):
        commit, checksum = installer.SOURCE_RELEASES[version]
        cli = source / "packages/cli"
        (cli / "src").mkdir(parents=True)
        (cli / "src/index.ts").write_text("// source fixture\n")
        (cli / "tsconfig.json").write_text('{"compilerOptions":{}}')
        (cli / "package.json").write_text(json.dumps({"name": "@opencode/cli", "version": version}))
        (source / ".gitignore").write_text(".opencode/\n")
        (source / ".opencode").mkdir()
        (source / ".opencode/fixture.md").write_text("Upstream tracked source\n")
        return {"version": version, "release_commit": commit, "source_archive_sha256": checksum,
                "verified": True}

    def attach_dependencies(harness):
        declaration = json.loads((harness / "harness.json").read_text())["runtime"]
        modules = harness / "opencode/node_modules"
        modules.mkdir()
        (modules / ".bun").symlink_to(declaration["installation"], target_is_directory=True)
        (harness / ".state").mkdir()
        return {"identity": {"declaration": declaration}, "execution_binary": "/fixture/bun",
                "runtime_paths": []}

    probes = []

    def probe(argv, *, repo, **kwargs):
        assert (repo / "opencode/node_modules/.bun").is_symlink()
        probes.append(repo)
        return subprocess.CompletedProcess(argv, 0, stdout="2.4.3\n", stderr="")

    monkeypatch.setattr(installer, "_source_archive", source_archive)
    monkeypatch.setattr(installer, "_provision_bun", lambda installation, source: installation.mkdir())
    monkeypatch.setattr(installer.bun_runtime, "configure", attach_dependencies)
    monkeypatch.setattr(installer.bun_runtime, "identity", lambda seed: {"kind": "bun"})
    monkeypatch.setattr(installer.sandbox, "run", probe)

    with tempfile.TemporaryDirectory(prefix="hg-opencode-seed-", dir=Path.home()) as directory:
        argv = ["harness", "install", "opencode", "--mode", "editable", "--version", "2.4.3",
                "--install-root", directory]
        assert main(argv) == 0
        seed = Path(capsys.readouterr().out.strip())
        assert not check(seed)
        identity = source_identity(seed)
        assert not (seed / "opencode/node_modules").exists()
        assert not (seed / ".state").exists()
        path = "opencode/.opencode/fixture.md"
        root = Path(directory)
        work, restored = root / "work", root / "restored"
        stage_workspace(seed, work)
        sha = commit_state(work, "H0", check_source=True)
        materialize(work, sha, restored)
        assert (restored / path).read_bytes() == (seed / path).read_bytes()

        legacy = seed.with_name("harness")
        seed.rename(legacy)
        manifest_path = legacy / "harness.json"
        manifest = json.loads(manifest_path.read_text())
        assert path in manifest.pop("checkpoint_files")
        installer.atomic_json(manifest_path, manifest)
        attach_dependencies(legacy)
        receipt_path = seed.parents[1] / "installation.json"
        receipt = json.loads(receipt_path.read_text())
        if stale_template:
            receipt["template_sha256"] = "0" * 64
            (legacy / "agent.py").write_text("# superseded adapter\n")
        receipt["source_sha256"] = installer.source_fingerprint(legacy)
        installer.atomic_json(receipt_path, receipt)
        with pytest.raises(ValueError, match="outside the harness"):
            source_identity(legacy)
        for _ in range(2):
            assert main(argv) == 0
            migrated = Path(capsys.readouterr().out.strip())
            assert migrated == seed.with_name(f"harness-{installer.source_fingerprint(migrated)}")
            assert not check(migrated)
            assert source_identity(migrated) == identity
            assert not (migrated / "opencode/node_modules").exists()
        assert "checkpoint_files" not in json.loads(manifest_path.read_text())
        assert json.loads(receipt_path.read_text())["seed"] == migrated.name
        assert len(probes) == (2 if stale_template else 1)


@pytest.mark.parametrize("mode", [None, "editable", "fixed"])
def test_opencode_rejects_v1_without_creating_installation(tmp_path, capsys, mode):
    root = tmp_path / "store"
    argv = ["harness", "install", "opencode", "--version", "v1.19.6", "--install-root", str(root)]
    if mode is not None:
        argv.extend(["--mode", mode])
    assert main(argv) == 1
    assert "OpenCode requires an exact v2 release" in capsys.readouterr().err
    assert not root.exists()


@pytest.mark.parametrize("mode", [None, "fixed"])
@pytest.mark.parametrize("version", ["v2.2.6", "2.2.7", "2.3.0", "2.4.0", "2.4.1"])
def test_opencode_fixed_installs_and_publishes_the_native_release(tmp_path, monkeypatch, version, mode):
    chosen = version.removeprefix("v")
    seed = tmp_path / "opencode" / chosen / "candidate"

    def fixed(release, root, **kwargs):
        assert (release, root) == (chosen, tmp_path)
        assert kwargs["repository"] == "anomalyco/opencode"
        assert kwargs["runtime"].asset(release, "x86_64")[0] == "opencode-linux-x64.tar.gz"
        seed.mkdir(parents=True)
        (seed / "harness.json").write_text(json.dumps({
            "name": "opencode", "_opencode_runtime": {"version": release},
        }))
        return seed

    monkeypatch.setattr(install_harness.opencode, "install_native_release", fixed)
    assert install_harness.install_harness("opencode", version, tmp_path, mode=mode) == seed
    options = install_harness.installation_store.catalogue(
        tmp_path, ["opencode"], install_harness.verified_versions, install_harness._version_key,
    )
    assert options["opencode"]["modes"] == {"editable": [], "fixed": [{"version": chosen, "verified": True}]}


@pytest.mark.parametrize("name", ["pi", "opencode", "hermes-agent"])
@pytest.mark.parametrize("verified_modes, requested_mode, expected_mode", [
    (("fixed",), None, "fixed"),
    (("fixed",), "editable", "editable"),
    (("editable",), None, "fixed"),
    (("editable",), "editable", "editable"),
    ((), None, "fixed"),
])
def test_install_resolves_a_mode_for_any_multimode_harness(
        tmp_path, monkeypatch, name, verified_modes, requested_mode, expected_mode):
    version = "9.0.0"
    seed = tmp_path / "candidate"
    published = []

    def verified_versions(harness, mode):
        assert harness == name
        return {version} if mode in verified_modes else set()

    def dispatch(harness, release, root, *, mode):
        assert (harness, release, root, mode) == (name, version, tmp_path, expected_mode)
        return seed

    monkeypatch.setattr(install_harness, "verified_versions", verified_versions)
    monkeypatch.setattr(install_harness, "_install_harness", dispatch)
    monkeypatch.setattr(install_harness.installation_store, "publish", lambda *args: published.append(args))
    assert install_harness.install_harness(name, version, tmp_path, mode=requested_mode) == seed
    assert published == [(tmp_path, name, version, expected_mode, seed)]


def test_pi_defaults_to_fixed_and_accepts_editable(tmp_path, monkeypatch, capsys):
    def editable(version, root, provision_node):
        assert version == "1.12.0"
        assert provision_node is install_harness._toolchain
        return root / "editable"

    def fixed(version, root, **kwargs):
        assert version == "1.12.0"
        return root / "fixed"

    monkeypatch.setattr(install_harness.pi, "_editable", editable)
    monkeypatch.setattr(install_harness.pi, "install_native_release", fixed)
    monkeypatch.setattr(install_harness.installation_store, "publish", lambda *_: None)
    argv = ["harness", "install", "pi", "--install-root", str(tmp_path)]
    assert main(argv) == 0
    assert capsys.readouterr().out.strip() == str(tmp_path / "fixed")
    assert main([*argv, "--mode", "editable"]) == 0
    assert capsys.readouterr().out.strip() == str(tmp_path / "editable")


@pytest.mark.parametrize("name", ["pi", "opencode"])
def test_default_version_excludes_newer_editable_only_releases(tmp_path, monkeypatch, name):
    module = install_harness.pi if name == "pi" else install_harness.opencode
    sources = module.pi_runtime if name == "pi" else module
    monkeypatch.setattr(sources, "SOURCE_RELEASES", {"9.9.9": None})
    newest_fixed = max(module.RELEASES, key=install_harness._version_key)
    selected = []

    def dispatch(harness, version, root, *, mode):
        selected.append((version, mode))
        return root

    monkeypatch.setattr(install_harness, "_install_harness", dispatch)
    monkeypatch.setattr(install_harness.installation_store, "publish", lambda *_: None)
    argv = ["harness", "install", name, "--install-root", str(tmp_path)]
    assert main(argv) == 0
    assert main([*argv, "--mode", "editable"]) == 0
    assert selected == [(newest_fixed, "fixed"), ("9.9.9", "editable")]


@pytest.mark.parametrize("linked", ["bin/node", "lib/node_modules/npm/bin/npm-cli.js", ".harnessgrad-node.json"])
def test_bound_toolchain_must_not_reference_external_files(tmp_path, linked, monkeypatch):
    toolchain = node_toolchain.DEFAULT
    folder = tmp_path / toolchain.dist
    for path in [*map(Path, install_harness._npm_argv(folder)), folder / ".harnessgrad-node.json"]:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
    external = tmp_path / "external"
    (folder / linked).rename(external)
    (folder / linked).symlink_to(external)
    monkeypatch.setattr(install_harness, "_check_toolchain", lambda *_: pytest.fail("ran a linked tool"))
    with pytest.raises(ValueError, match="owned Node toolchain file"):
        install_harness._installed_toolchain(tmp_path, toolchain)


def test_npm_install_checks_registry_integrity_before_ci(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "synthetic-secret")
    monkeypatch.setattr(install_harness.sandbox, "command", lambda argv, **kwargs: argv)
    commands = []

    def npm(argv, *, cwd, env, **kwargs):
        commands.append(argv[argv.index("--no-update-notifier") + 1:])
        assert "OPENAI_API_KEY" not in env
        assert Path(env["HOME"]).is_relative_to(tmp_path)
        (cwd / "package-lock.json").write_text(json.dumps({"packages": {
            "node_modules/openclaw": {"version": "2026.11.2", "integrity": "unreviewed"}
        }}))
        return subprocess.CompletedProcess(argv, 0)

    monkeypatch.setattr(install_harness.subprocess, "run", npm)
    with pytest.raises(ValueError, match="npm lock does not match"):
        install_harness._install_package(tmp_path, tmp_path / "node",
                                         install_harness._recipe("openclaw", "2026.11.2"))
    assert commands == [["install", "--ignore-scripts", "--package-lock-only"]]


@pytest.mark.parametrize("version", ["2026.11.2", "2026.11.3", "2099.1.1"])
def test_rebuild_is_limited_to_the_locked_package(tmp_path, monkeypatch, version):
    release = install_harness._recipe("openclaw", version)
    integrity = release.integrity or "sha512-" + "A" * 86 + "=="
    monkeypatch.setattr(install_harness.sandbox, "command", lambda argv, **kwargs: argv)
    commands = []

    def npm(argv, *, cwd, **kwargs):
        args = argv[argv.index("--no-update-notifier") + 1:]
        commands.append(args)
        assert json.loads((cwd / "package.json").read_text())["allowScripts"] == {f"openclaw@{version}": True}
        if args[0] == "install":
            (cwd / "package-lock.json").write_text(json.dumps({"packages": {
                "node_modules/openclaw": {"version": version, "integrity": integrity,
                                           "resolved": f"https://registry.npmjs.org/openclaw/-/openclaw-{version}.tgz"}
            }}))
        return subprocess.CompletedProcess(argv, 0)

    monkeypatch.setattr(install_harness.subprocess, "run", npm)
    lockfile = install_harness._install_package(tmp_path, tmp_path / "node", release)
    assert commands == [["install", "--ignore-scripts", "--package-lock-only"],
                        ["ci", "--ignore-scripts"],
                        ["rebuild", str(lockfile.parent / "node_modules/openclaw")]]


@pytest.mark.parametrize("valid_native", [False, True])
def test_codex_npm_checks_linux_payload_before_installing(tmp_path, monkeypatch, valid_native):
    version = "0.172.0"
    release = install_harness._recipe("codex", version)
    monkeypatch.setattr(install_harness.sandbox, "command", lambda argv, **kwargs: argv)
    commands = []

    def npm(argv, *, cwd, **kwargs):
        args = argv[argv.index("--no-update-notifier") + 1:]
        commands.append(args)
        assert json.loads((cwd / "package.json").read_text()) == {
            "private": True, "dependencies": {"@openai/codex": version},
        }
        if args[0] == "install":
            (cwd / "package-lock.json").write_text(json.dumps({"packages": {
                "node_modules/@openai/codex": {"version": version, "integrity": release.integrity},
                "node_modules/@openai/codex-linux-x64": {
                    "version": f"{version}-linux-x64",
                    "integrity": release.native_integrity if valid_native else "wrong payload",
                },
            }}))
        return subprocess.CompletedProcess(argv, 0)

    monkeypatch.setattr(install_harness.subprocess, "run", npm)
    expected = [["install", "--ignore-scripts", "--package-lock-only"]]
    if valid_native:
        install_harness._install_package(tmp_path, tmp_path / "node", release)
        expected.append(["ci", "--ignore-scripts"])
    else:
        with pytest.raises(ValueError, match=r"codex@0\.172\.0-linux-x64"):
            install_harness._install_package(tmp_path, tmp_path / "node", release)
    assert commands == expected


@pytest.mark.parametrize("failure", [None, "probe", "receipt"])
def test_codex_same_release_refreshes_adapter_without_reinstalling(monkeypatch, failure):
    version = "0.172.0"
    installs, preparations = [], []
    fail_refresh = False
    atomic_json = install_harness.atomic_json
    default_toolchain = node_toolchain.DEFAULT
    legacy_toolchain = node_toolchain.recorded("24.22.2", "11.19.1")

    def install_package(instance, node_root, release):
        installs.append(instance)
        package = instance / "package"
        launcher = package / "node_modules/@openai/codex/bin/codex.js"
        launcher.parent.mkdir(parents=True)
        launcher.write_text("// locked Codex fixture\n")
        native = package / "node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex"
        native.parent.mkdir(parents=True)
        native.write_bytes(b"\x7fELF Codex fixture")
        native.chmod(0o755)
        lock = package / "package-lock.json"
        lock.write_text(json.dumps({"packages": {
            "node_modules/@openai/codex": {"version": version, "integrity": release.integrity},
            "node_modules/@openai/codex-linux-x64": {
                "version": f"{version}-linux-x64", "integrity": release.native_integrity,
            },
        }}))
        return lock

    def configure(harness, launcher, *, node, **kwargs):
        preparations.append((node, launcher))
        if fail_refresh and failure == "probe":
            raise ValueError("version probe failed")
        path = harness / "harness.json"
        manifest = json.loads(path.read_text())
        binding = {"version": f"codex-cli {version}", "argv": [node, launcher]}
        path.write_text(json.dumps({**manifest, "_codex_runtime": binding}))
        return binding

    def publish_receipt(path, value):
        if fail_refresh and failure == "receipt" and "seed" in value:
            raise OSError("receipt publication failed")
        atomic_json(path, value)

    def resolve(harness, env):
        return json.loads((harness / "harness.json").read_text())["_codex_runtime"]

    monkeypatch.setattr(install_harness.platform, "system", lambda: "Linux")
    monkeypatch.setattr(install_harness.platform, "machine", lambda: "x86_64")
    monkeypatch.setattr(install_harness, "_install_package", install_package)
    monkeypatch.setattr(install_harness, "atomic_json", publish_receipt)
    monkeypatch.setattr(install_harness.codex, "configure", configure)
    monkeypatch.setattr(install_harness.codex, "_adapter", lambda _: SimpleNamespace(
        validate_binding=lambda *args, **kwargs: None, resolve=resolve))

    with tempfile.TemporaryDirectory(prefix="hg-codex-installer-test-", dir="/var/tmp") as directory:
        work = Path(directory)
        root, platform_root = work / "store", work / "platform"
        template = platform_root / "base_harness/codex"
        template.mkdir(parents=True)
        monkeypatch.setattr(install_harness, "ROOT", platform_root)
        old_manifest = {"name": "codex", "version": "0.5.0", "entrypoint": "agent.py",
                        "external_adapter": "codex", "env_kinds": ["files"]}
        manifest_path = template / "harness.json"
        manifest_path.write_text(json.dumps(old_manifest))
        (template / "agent.py").write_text("# legacy adapter\n")

        node, npm = map(Path, install_harness._npm_argv(root / legacy_toolchain.dist))
        node.parent.mkdir(parents=True)
        npm.parent.mkdir(parents=True)
        node.write_text('#!/bin/sh\nif [ "$1" = --version ]; then echo v24.22.2; else echo 11.19.1; fi\n')
        node.chmod(0o755)
        npm.write_text("// npm fixture\n")
        atomic_json(node.parents[1] / ".harnessgrad-node.json", {
            "archive_sha256": legacy_toolchain.archive_sha256,
            "node_sha256": install_harness.digest(node), "npm_sha256": install_harness.digest(npm),
        })
        monkeypatch.setattr(node_toolchain, "DEFAULT", legacy_toolchain)
        # Materialize a real schema-1 store to exercise the in-place refresh
        # path even after new installations switch to portable bindings.
        release = root / "codex" / version
        instance = release / "install-v1"
        recipe = install_harness._recipe("codex", version)
        lock = install_package(instance, node.parents[1], recipe)
        old = instance / "harness"
        install_harness.shutil.copytree(template, old)
        configure(old, str(instance / install_harness.npm_release.launcher("codex", recipe)), node=str(node))
        record = install_harness.npm_release.runtime_record("codex", recipe, instance, legacy_toolchain)
        install_harness._publish_npm_runtime(release / "x86_64/runtime.json", record)
        atomic_json(release / "installation.json", {
            **record, "manifest_sha256": install_harness.digest(old / "harness.json"),
        })
        install_harness.installation_store.publish(root, "codex", version, "fixed", old)
        monkeypatch.setattr(node_toolchain, "DEFAULT", default_toolchain)
        monkeypatch.setattr(install_harness, "_toolchain", lambda _: pytest.fail("unexpected Node provisioning"))
        initial_manifest = (old / "harness.json").read_bytes()
        receipt = old.parent.parent / "installation.json"
        initial_receipt = receipt.read_bytes()
        # Older stores can have only the experiment adapter receipt. Backfill
        # the native receipt with the same binding, even after a Node upgrade.
        runtime = receipt.parent / "x86_64/runtime.json"
        initial_runtime = runtime.read_bytes()
        runtime.unlink()
        assert install_harness.install_harness("codex", version, root, runtime_only=True) == old.parent / "package"
        assert runtime.read_bytes() == initial_runtime
        assert receipt.read_bytes() == initial_receipt
        lock = old.parent / "package/package-lock.json"
        initial_lock = lock.read_bytes()
        adapter_version = "0.10.0"
        manifest_path.write_text(json.dumps({**old_manifest, "version": adapter_version}))
        (template / "agent.py").write_text("# refreshed adapter\n")

        store = install_harness.installation_store
        if failure:
            fail_refresh = True
            expected = ValueError if failure == "probe" else OSError
            with pytest.raises(expected, match="failed"):
                install_harness.install_harness("codex", version, root)
            assert receipt.read_bytes() == initial_receipt
            assert store.read(root, "codex", "fixed", version, approved=True).path == old
            assert sorted(p.name for p in old.parent.iterdir()) == ["harness", "package"]
            fail_refresh = False

        updated = install_harness.install_harness("codex", version, root)
        updated_receipt = receipt.read_bytes()
        published = json.loads(updated_receipt)
        assert updated == old.parent / f"harness-{published['manifest_sha256']}"
        assert published["seed"] == updated.name
        assert (published["node_version"], published["npm_version"]) == ("24.22.2", "11.19.1")
        assert (old / "harness.json").read_bytes() == initial_manifest
        assert (old / "agent.py").read_text() == "# legacy adapter\n"
        assert (updated / "agent.py").read_text() == "# refreshed adapter\n"
        assert json.loads((updated / "harness.json").read_text())["version"] == adapter_version
        assert resolve(old, {}) == resolve(updated, {})
        assert lock.read_bytes() == initial_lock
        assert len(installs) == 1
        assert preparations == [preparations[0]] * (3 if failure else 2)
        assert store.read(root, "codex", "fixed", version, approved=True).path == updated
        assert install_harness.install_harness("codex", version, root) == updated
        manifest_path.write_text(json.dumps({**old_manifest, "version": "0.4.0"}))
        assert install_harness.install_harness("codex", version, root) == updated
        assert receipt.read_bytes() == updated_receipt
        assert len(preparations) == (3 if failure else 2)
        assert len(installs) == 1


def test_failed_preparation_preserves_verified_runtime_without_publishing_adapter(monkeypatch):
    def install_package(instance, node_root, release):
        project = instance / "package"
        launcher = instance / install_harness.npm_release.launcher("openclaw", release)
        launcher.parent.mkdir(parents=True)
        launcher.write_text("// CLI stub")
        lockfile = project / "package-lock.json"
        lockfile.write_text(json.dumps({"packages": {"node_modules/openclaw": {
            "version": release.version, "integrity": release.integrity}}}))
        return lockfile

    def fail(harness, launcher, *, runtime_paths, **kwargs):
        project, = runtime_paths
        assert project.is_relative_to(root) and not harness.is_relative_to(root)
        assert Path(launcher).is_relative_to(project)
        raise ValueError("version probe failed")

    monkeypatch.setattr(install_harness.platform, "system", lambda: "Linux")
    monkeypatch.setattr(install_harness.platform, "machine", lambda: "x86_64")
    monkeypatch.setattr(install_harness, "_toolchain", lambda root: root / "node")
    monkeypatch.setattr(install_harness, "_install_package", install_package)
    monkeypatch.setattr(install_harness.openclaw, "configure", fail)
    with tempfile.TemporaryDirectory(prefix="hg-installer-test-", dir="/var/tmp") as directory:
        root = Path(directory) / "shared"
        monkeypatch.setenv("HG_HARNESS_BINDINGS_ROOT", str(Path(directory) / "bindings"))
        with pytest.raises(ValueError, match="version probe failed"):
            install_harness.install_harness("openclaw", "2026.11.2", root)
        release = root / "openclaw" / "2026.11.2" / "x86_64"
        assert (release / "runtime.json").is_file()
        assert not (release / "adapter.json").exists()
        assert not install_harness.installation_store.versions(root, "openclaw", "fixed")
