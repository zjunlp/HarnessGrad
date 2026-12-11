"""A harness must not die on a byte its own tool printed.

Measured 2026-10-15: one model-issued shell command emitted a non-UTF-8 byte, the harness's
`subprocess.run(..., text=True)` decoded it strictly, `UnicodeDecodeError` propagated out of the harness,
and the episode ended as a zero for a task nobody finished. Every runnable harness that runs a shell
command or an agent CLI had the same call, so the same crash was reachable from eight places.

This audits the property using Python syntax: text-mode subprocesses must use a
reviewed decoding policy, with strict identity checks listed individually.

Scope, and why it stops here:

* `base_harness/` is what `driver.py --harness <name>` copies into a workspace, so it is the code the
  bug was in.
* `current_harness/` is **derived** - `tools/export_harnesses.py`'s output, a record of harnesses that
  already ran - and is deliberately not edited; a frozen record is not a place to fix a live bug.
* `eval/`, `harnessgrad/`, `tools/` and non-scored `data/` helpers are covered too: a platform
  decode failure can abort the same task from the other side of the subprocess boundary.
* Every `data/**/verify/check.py` remains excluded: these are scored artefacts with custody
  digests in `registry/`; changing a scorer requires its own reviewed pass. This is a path
  exclusion, not a claim about its current decoding policy. `legacy/` is historical.
* The generated Python actor in `tools/diagnose_appworld.py:ACTOR` is checked as Python too.
"""
from __future__ import annotations

import ast
import hashlib
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
#: 22 under `tools/` because `tools/testing/quality_sweep.py` landed on `main` after this guard was written;
#: parent integration counted it and gave it `errors="replace"` rather than exempting it.
#: 10 under `eval/` because w-banhung moved the two native launch sites (`sandbox.run` and the
#: `--no-sandbox` path in `runner.py`) into the shared `eval/containers/process.py` launcher. Those
#: two were matched here as `subprocess.*` calls and no longer are, but the call they became is
#: matched in its new home - `process.run`'s `Popen` carries `errors="replace"` - so the property is
#: unchanged and the smaller count is the accurate one, not a gap.
#: 2026-11-02：数据集一侧的辅助库（CooperBench / MemoryAgentBench 的 judge 与镜像工具）
#: 让 `data` 从 20 涨到 57、`tools` 从 22 涨到 32、`eval` 从 10 涨到 15、`base_harness`
#: 从 8 涨到 11。按这条测试自己的规矩：先确认**每一个**新站点都写了解码方式（下面的属性
#: 检查覆盖全部匹配到的调用，所以数字只钉范围），再更新这里的计数。
#: 2026-11-02（第二次）：`harnessgrad/readiness.py` 让 `--check-only` 能先问"这台机器
#: 能不能跑"，它多了一个 text-mode 调用（`git --version`），于是 `harnessgrad` 6 → 7。
#: 属性检查（每个调用都写了解码方式）覆盖它，所以数字仍然只是范围。
#: 2026-11-03: `data` 57 -> 42 and `tools` 32 -> 31. The `data` drop is the 68 tracked copies
#: under `data/candidates/` leaving git: they were the console's per-version scratch (a 383 KB
#: `agent.py` each) and the scan counted their subprocess calls as if they were source. The
#: `tools` drop is the export/dataset tool work of the same day; every remaining site is covered
#: by the property check, so these numbers are a range and never the claim itself.
# 2026-11-05: tau2 preparation/readiness and newer CI/Codex tooling add
# five data and three tools sites; each matched site remains property-checked.
# AppWorld recovery adds a strict ASCII Git commit probe and a status probe using
# surrogateescape, preserving undecodable path bytes.
# The retired model-service API no longer spawns a host process.
# Portable harness preparation added three tool subprocess probes; each is
# checked, and OpenClaw version/admission output is explicitly strict UTF-8.
# Reviewed against original main, the LightRSI fix and the refactor tree; see
# docs/validation/decoding-inventory.md for the complete comparison.
# The pinned Loop study actor adds one tools call with explicit errors="replace".
# 2026-12-01: native CLI resource loaders and qualification probes add authored
# calls; retired integrations remove calls. MiniSWE's unchanged, source-pinned
# native package is scanned too, with only two exact verified exemptions below.
EXPECTED_CALLS = {"base_harness": 22, "eval": 16, "data": 49, "harnessgrad": 15, "tools": 47}
EMBEDDED_SOURCES = {"tools/diagnose_appworld.py": ("ACTOR",)}

#: Sites that ask for text without `errors=`, each with the reason it is left strict.
#: An entry that no longer matches makes the test fail, so this cannot rot into a blanket exemption.
#:
#: The Node loader probe used to be the other entry. `w-utf8` (`2dcfc013`, the reporting session's own
#: fix) made it `errors="replace"` too, which is the operator's call to make, so the exemption was
#: removed rather than kept as a dead entry - the site now says how to decode and is covered by the
#: property instead of excused from it. The residual difference is only which error surfaces if the
#: probe ever emits a bad byte: a JSON parse error instead of `UnicodeDecodeError`.
EXCEPTIONS = {
    # The official SpreadsheetBench-v2 conversion scorer is a custody artefact: its bytes are
    # pinned by `data/datasets/spreadsheetbench2/PROVENANCE.json` and asserted equal to the
    # upstream release, so this repository may not add `errors=` to it. The two sites read
    # LibreOffice's own output; a bad byte there aborts the conversion, which the adapter
    # records as an unmeasured task rather than a score, so the lossy-decode rule buys nothing
    # here and editing the file would cost the provenance pin.
    "data/datasets/spreadsheetbench2/verify/open_spreadsheet.py:95": (
        "pinned upstream scorer bytes; a decode failure is reported as an unmeasured task"),
    "data/datasets/spreadsheetbench2/verify/open_spreadsheet.py:251": (
        "pinned upstream scorer bytes; the reader thread fails the task, never a score"),

    "eval/containers/harness_runtime.py:173": (
        "the host interpreter version probe: stdout is the platform-authored ASCII X.Y expression, "
        "not task/tool output. Keep a malformed version out of the overlay cache; _cached_version "
        "catches a decoding failure and returns None without aborting the task."
    ),
}


# These upstream bytes must remain unmodified. Exempt only the exact original
# call, after verifying both its source provenance entry and retained license.
# An added source file, moved call, changed byte, missing notice or edited pin
# does not inherit an exemption from sharing a directory with these two files.
UPSTREAM_DECODING_SITES = {
    'base_harness/miniswe/runtime/minisweagent/environments/docker.py:91': {
        'source': 'environments/docker.py',
        'sha256': '21d389122b008e7b743d1e640207fda0b08d9010cf6323ddd02f0742b33b96a6',
        'reason': 'Unmodified upstream MiniSWE Docker environment code, verified against the retained 2.4.6 wheel provenance.'},
    'base_harness/miniswe/runtime/minisweagent/run/benchmarks/programbench.py:55': {
        'source': 'run/benchmarks/programbench.py',
        'sha256': '25c67a662a665781d60193a2cb441f13ec5a25d6530a4fd087b4e6f68b9be374',
        'reason': 'Unmodified upstream MiniSWE benchmark helper, verified against the retained 2.4.6 wheel provenance.'},
}
UPSTREAM_LICENSE_SHA256 = '0f796e58f91d1c07bb2c1b1d0f8bf3a83017c3a5dec1bdc6fae733b2cd2e875b'


def _verified_upstream_site(site):
    spec = UPSTREAM_DECODING_SITES.get(site)
    if spec is None:
        return False
    base = ROOT / 'base_harness/miniswe'
    source = base / 'runtime/minisweagent' / spec['source']
    provenance = base / 'SOURCE_PROVENANCE.json'
    license_path = base / 'LICENSE.miniswe.md'
    try:
        for path in (source, provenance, license_path):
            if not path.is_file() or path.is_symlink() or path.resolve() != path.absolute():
                return False
        record = json.loads(provenance.read_text(encoding='utf-8'))
        return (record['project'] == 'mini-SWE-agent' and record['version'] == '2.4.6'
                and record['files'][spec['source']] == spec['sha256']
                and hashlib.sha256(source.read_bytes()).hexdigest() == spec['sha256']
                and record['license_sha256'] == UPSTREAM_LICENSE_SHA256
                and hashlib.sha256(license_path.read_bytes()).hexdigest() == UPSTREAM_LICENSE_SHA256)
    except (OSError, ValueError, KeyError, TypeError):
        return False


# Strict decoding is appropriate only for reviewed identity/configuration outputs:
# replacement could turn corrupt metadata into a different accepted identity.
STRICT_IDENTITY_SITES = {
    'data/datasets/agentdojo.py:219': "read-only source probe rejects malformed JSON output and reports the dataset unavailable",
    'data/scaffolds/spreadsheet_runtime/native.py:253': "source-bound native inventory; malformed LibreOffice version output cannot name a trusted runtime",
    'data/scaffolds/spreadsheet_runtime/native.py:245': "source-bound native inventory; malformed dependency paths must not silently omit a library",
    'data/scaffolds/spreadsheet_runtime/native.py:231': "source-bound native inventory; malformed font paths must not silently alter the captured file set",
    'data/scaffolds/spreadsheet_runtime/native.py:214': "source-bound native inventory; malformed UNO module-path JSON must not identify a different runtime",
    'data/datasets/gaia/prepare.py:117': 'GAIA preparation worker returns source-bound JSON metadata.',
    'data/datasets/jobbench/prepare.py:83': 'JobBench renderer returns source-bound runtime and manifest JSON.',
    'data/datasets/scienceworld/control.py:90': 'ScienceWorld control reads trusted reference actions as JSON.',
    'data/datasets/reasoning_gym/prepare.py:126': 'Reasoning Gym generation returns pool digest and count as JSON.',
    'data/datasets/reasoning_gym/prepare.py:271': 'Reasoning Gym download worker returns a bounded JSON error.',
    'data/scaffolds/native_harbor_runtime/prepare_python.py:43': 'Harbor probe returns runtime admission and module identity JSON.',
    'tools/diagnostics/probe_personal_codex.py:186': 'Personal Codex probe compares the explicitly selected executable version.',
    'harnessgrad/customization/workflow/actor_preflight.py:114': 'The probe helper returns a structured JSON outcome that must decode without replacement.',
    'harnessgrad/customization/workflow/research/worker.py:33': 'The archive worker returns source identities and citation metadata as JSON.',
    'harnessgrad/customization/workflow/runs/__init__.py:53': 'The Pi version identifies the runtime bound to the run.',
    'harnessgrad/customization/workflow/execution.py:76': 'The authored scorer returns a numeric JSON score that must decode without replacement.',
    'harnessgrad/datasets/runtime_identity.py:322': 'H0 worker returns a validated runtime identity JSON envelope.',
    'tools/prepare_h0.py:149': 'Candidate runtime admission returns a validated identity JSON envelope.',
    'tools/prepare_h0.py:188': 'Verification preflight returns a validated context JSON envelope.',
    'tools/prepare_ds1000_runtime.py:161': 'Interpreter target probe returns a structured platform identity.',
    'tools/install_harness.py:144': 'Node and npm version strings must match exact pinned versions.',
    'base_harness/claude-code/claude_runtime.py:40': 'Native Claude version output must exactly identify the bound release.',
    'tools/harness_setup/configure_claude_harness.py:30': 'Sandboxed Claude version output must exactly match the bound native executable.',
    'tools/harness_setup/configure_opencode_harness.py:59': 'OpenCode version output must match the selected installation.',
    'tools/harness_setup/configure_openclaw_harness.py:136': 'OpenClaw and Node version output must match the selected installation.',
    'tools/harness_setup/configure_openclaw_harness.py:155': 'OpenClaw runtime projection must fail on malformed subprocess output.',
    'tools/launch_appworld_harness_baselines.py:118': 'Git commit output must be an exact ASCII source identity.',
}


def _subprocess_text_modes(path: Path):
    """Return the line and explicit decoding mode for each text-mode call."""
    source = path.read_text(encoding="utf-8")
    trees = [(ast.parse(source, filename=str(path)), 0)]
    relative = path.relative_to(ROOT).as_posix()
    for variable in EMBEDDED_SOURCES.get(relative, ()):
        values = [node.value for node in trees[0][0].body
                  if isinstance(node, ast.Assign)
                  and any(isinstance(target, ast.Name) and target.id == variable
                          for target in node.targets)]
        assert len(values) == 1, f"{relative}:{variable}: embedded source missing or ambiguous"
        value = values[0]
        assert isinstance(value, ast.Constant) and isinstance(value.value, str)
        tree = ast.parse(value.value, filename=f"{path}:{variable}")
        assert any(isinstance(node, ast.Call) for node in ast.walk(tree))
        trees.append((tree, value.lineno - 1))
    found = []
    for node, offset in ((node, offset) for tree, offset in trees for node in ast.walk(tree)):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        name = getattr(func, "attr", None) or getattr(func, "id", None)
        if name not in ("run", "Popen", "check_output", "check_call", "call"):
            continue
        wants_text = any(
            (kw.arg == "text" and getattr(kw.value, "value", None) is True)
            or kw.arg in ("universal_newlines", "encoding")
            for kw in node.keywords
        )
        if wants_text:
            error = next((kw.value for kw in node.keywords if kw.arg == 'errors'), None)
            mode = (None if error is None else error.value if isinstance(error, ast.Constant)
                    and isinstance(error.value, str) else '<dynamic>')
            found.append((node.lineno + offset, mode))
    return found


def _subprocess_text_calls(path: Path):
    return [(line, mode is not None) for line, mode in _subprocess_text_modes(path)]


def _decoding_problem(site, mode):
    if mode is None:
        return None if site in EXCEPTIONS or _verified_upstream_site(site) else site
    if mode in ('replace', 'surrogateescape'):
        return None
    if mode == 'strict' and site in STRICT_IDENTITY_SITES:
        return None
    return f'{site} (unreviewed errors={mode!r})'


def _decoding_guard_findings(checked, offenders):
    """Report coverage drift and unsafe sites together, without relaxing either check."""
    findings = []
    if checked != EXPECTED_CALLS:
        findings.append(
            f"text-mode subprocess inventory changed: {checked}; expected {EXPECTED_CALLS}. "
            "Review new/removed calls and the matcher before updating these counts.")
    if offenders:
        findings.append(
            "these live subprocess calls lack a reviewed decoding policy, so invalid bytes "
            "can abort capture, lose output or silently change it:\n  "
            + "\n  ".join(offenders)
            + "\nUse an appropriate decoding policy or record a specific reviewed exception.")
    return findings


def test_every_live_text_subprocess_says_how_to_decode():
    # Identity, version, JSON and filesystem-path probes may use explicit
    # strict decoding: replacing a byte there could silently change identity.
    offenders, checked = [], {}
    for root in EXPECTED_CALLS:
        checked[root] = 0
        for path in sorted((ROOT / root).rglob("*.py")):
            if "__pycache__" in path.parts or (
                    root == "data" and path.parts[-2:] == ("verify", "check.py")):
                continue
            # `data/candidates/` is the console's per-version scratch: one copy of a
            # harness's `agent.py` per version a user opened in the editor, gitignored and
            # recreated by the UI. Counting the subprocess calls inside those copies made the
            # inventory a function of whether somebody had used the editor on this machine
            # (42 sites before a UAT run, 48 after), which is the same class of host fact this
            # file already refuses to pin for datasets.
            if root == "data" and "candidates" in path.parts:
                continue
            relative = path.relative_to(ROOT).as_posix()
            for lineno, mode in _subprocess_text_modes(path):
                checked[root] += 1
                site = f"{relative}:{lineno}"
                problem = _decoding_problem(site, mode)
                if problem:
                    offenders.append(problem)
    findings = _decoding_guard_findings(checked, offenders)
    assert not findings, "\n\n".join(findings)


def test_reviewed_strict_identity_sites_are_still_exact():
    for site, reason in STRICT_IDENTITY_SITES.items():
        relative, lineno = site.rsplit(':', 1)
        matches = dict(_subprocess_text_modes(ROOT / relative))
        assert matches.get(int(lineno)) == 'strict', f'{site}: reviewed strict call moved or changed'
        assert len(reason.strip()) >= 30


def test_the_strict_exceptions_are_still_real_sites():
    """An exemption for a call that no longer exists is how a guard quietly stops guarding."""
    assert EXCEPTIONS, "the exception list must not be emptied to make this file pass"
    for site, reason in EXCEPTIONS.items():
        relative, lineno = site.rsplit(":", 1)
        path = ROOT / relative
        assert path.is_file(), f"{relative} is exempted but does not exist"
        strict = [lineno for lineno, has_errors in _subprocess_text_calls(path) if not has_errors]
        assert int(lineno) in strict, (
            f"{site} is exempted from the decoding rule but no longer matches a strict call; "
            "review or remove the exemption")
        assert len(reason.strip()) >= 30, f"{relative}: the exemption needs a written reason"


def test_source_pinned_upstream_exemptions_are_exact_and_licensed():
    for site, spec in UPSTREAM_DECODING_SITES.items():
        relative, lineno = site.rsplit(':', 1)
        assert _verified_upstream_site(site), f'{site}: source provenance or upstream license changed'
        modes = dict(_subprocess_text_modes(ROOT / relative))
        assert int(lineno) in modes and modes[int(lineno)] is None, f'{site}: original call moved or changed'
        assert len(spec['reason']) >= 30


def test_ci_git_output_preserves_undecodable_path_bytes():
    from tools.testing import ci_select

    text = ci_select.run([sys.executable, "-c", "import os; os.write(1, b'file-\\\\xff.py\\\\n')"])
    assert text.encode(sys.getfilesystemencoding(), 'surrogateescape') == b'file-\\xff.py\\n'
    # Unknown paths select the full suite rather than a guessed subset.
    assert ci_select.select([text.strip()])[0] == []


@pytest.mark.parametrize("mode", ["capture", "stream"])
def test_real_platform_capture_preserves_invalid_bytes_as_utf8_text(mode):
    """Exercise both run/communicate and Popen/reader-thread paths without Docker or a scorer."""
    from eval.containers.container import _run_streaming
    from tools.import_env import _run

    argv = [sys.executable, "-c",
            "import os; os.write(1, b'before\\xc0\\xffafter\\n'); "
            "os.write(2, b'err\\xc0\\xff\\n')"]
    proc = (_run(argv, timeout=10) if mode == "capture"
            else _run_streaming(argv, timeout=10))
    assert proc.returncode == 0
    assert proc.stdout == "before\ufffd\ufffdafter\n"
    assert proc.stderr == "err\ufffd\ufffd\n"
    payload = {"stdout": proc.stdout, "stderr": proc.stderr}
    encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    assert json.loads(encoded) == payload
