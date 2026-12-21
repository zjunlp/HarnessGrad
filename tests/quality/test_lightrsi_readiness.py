"""Static LightRSI preflight: no task, model or method subprocess.

methods/lightrsi/run.py:178 requires --base; its saturation branch may skip the
wrapped method only after inspecting the incumbent. These tests check that the
entrypoint requirement and potential inner requirements are reported beforehand.
"""
import json
from pathlib import Path
from types import SimpleNamespace
import sys

import pytest

from harnessgrad.orchestration import readiness

ROOT = Path(__file__).resolve().parents[2]
WRAPPER = ROOT / 'methods/lightrsi/run.py'


def args(*tail, rounds=2):
    return SimpleNamespace(rounds=rounds, side='train', sampling='all', trials=1,
                           harness_dir=str(ROOT / 'base_harness/loop'),
                           method_entrypoint=[sys.executable, str(WRAPPER), *tail],
                           improver='none', improver_model=None)


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    monkeypatch.setenv('HG_REVIEWED_ENVIRONMENT_ONLY', '1')
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    monkeypatch.delenv('HG_IMPROVER_CONFIG', raising=False)
    monkeypatch.delenv('HG_POLICY_CONFIG', raising=False)


@pytest.mark.parametrize('tail', [(), ('--base',), ('--base=',), ('--base', '../relative.py'),
                                  ('--base', 'not-present'), ('--base', 'lightrsi')])
def test_invalid_base_refused(tail):
    rows = readiness.configuration_checks(args(*tail))
    assert any(row.name == 'method' and not row.ok for row in rows)


def test_noop_base_does_not_require_editor():
    rows = readiness.configuration_checks(args('--base', 'noop'))
    assert not any(row.name == 'editor' for row in rows)
    assert any(row.name == 'method' and row.ok and 'saturated' in row.detail for row in rows)


def test_declared_editor_requirement_is_checked_before_run():
    rows = readiness.configuration_checks(args('--base=ahe'))
    assert any(row.name == 'editor' and not row.ok for row in rows)


def test_inner_trials_and_instruction_requirements_are_checked(tmp_path):
    # Use a real wrapper manifest independent of the installed method roster.
    script = tmp_path / 'run.py'
    script.write_text('raise AssertionError("preflight must not execute the method")\n')
    (tmp_path / 'method.json').write_text(json.dumps({
        'requires': {'min_trials': 2, 'instruction_file': True},
    }))
    harness = tmp_path / 'harness'
    harness.mkdir()
    instruction = harness / 'AGENTS.md'
    instruction.write_text('Fixture instructions')
    request = args('--base', str(script))
    request.harness_dir = str(harness)

    def method_check():
        rows = readiness.configuration_checks(request)
        result, = [row for row in rows if row.name == 'method']
        return result

    insufficient = method_check()
    assert not insufficient.ok and '--trials >= 2' in insufficient.detail
    request.trials = 2
    assert method_check().ok
    instruction.unlink()
    missing = method_check()
    assert not missing.ok and 'instruction' in missing.detail


def test_custom_absolute_method_remains_eligible_without_declared_editor(tmp_path):
    script = tmp_path / 'custom.py'; script.write_text('# synthetic\n')
    rows = readiness.configuration_checks(args('--base', str(script)))
    assert not any(row.name == 'editor' for row in rows)
    assert any(row.name == 'method' and row.ok for row in rows)


def test_no_improvement_rounds_do_not_require_base():
    assert readiness.configuration_checks(args(rounds=0)) == []


def test_early_method_check_rejects_missing_base():
    rows = readiness.method_checks(args())
    assert any(row.name == 'method' and not row.ok and '--base' in row.detail for row in rows)


def test_early_method_check_noop_does_not_require_editor():
    rows = readiness.method_checks(args('--base', 'noop'))
    assert rows and all(row.ok for row in rows)
    assert not any(row.name == 'editor' for row in rows)
