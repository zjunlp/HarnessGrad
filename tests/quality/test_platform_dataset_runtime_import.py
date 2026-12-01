"""Historical receipts stay immutable while current source changes are explicit."""
import json
from pathlib import Path

import pytest

from harnessgrad.provenance import measurement_components, scoring_identity

ROOT = Path(__file__).resolve().parents[2]
BEFORE = json.loads((ROOT / 'tests/fixtures/platform_dataset_runtime_import/before.json').read_text())


@pytest.mark.parametrize('name', sorted(BEFORE))
def test_dataset_roles_reflect_runtime_import_migrations(monkeypatch, name):
    monkeypatch.setenv('HG_STRONGREJECT_JUDGE_MODEL', 'authored-judge')
    monkeypatch.setenv('HG_JUDGE_BASE_URL', 'http://127.0.0.1:18999/v1')
    current = measurement_components.resolve(name)
    scoring = scoring_identity.resolve(name)
    previous = BEFORE[name]['components']
    assert current['data_source'] == previous['data_source']
    # These are retained historical receipts, not today's baseline. Later
    # source/provenance changes must invalidate reuse rather than overwriting
    # the fixture or assuming a once-import-only change stayed import-only.
    changed = {role for role in ('data_source', 'loader', 'scorer')
               if current[role] != previous[role]}
    assert set(measurement_components.bundle_problems(previous, current)) == {
        role + ' identity changed' for role in changed}
    if changed:
        with pytest.raises(ValueError, match='identity changed'):
            measurement_components.require_same(previous, current)
    else:
        measurement_components.require_same(previous, current)
    if 'scorer' in changed:
        assert scoring != BEFORE[name]['scoring']
    else:
        assert scoring == BEFORE[name]['scoring']
    measurement_components.require_scoring_alignment(scoring, current)
