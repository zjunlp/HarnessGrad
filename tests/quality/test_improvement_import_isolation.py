"""Generic proposal stages do not depend on retired method implementations."""
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


def test_shared_public_api_keeps_generic_proposals_independent(tmp_path):
    code = r'''
import sys
import harnessgrad.improvement as api
assert 'harnessgrad.improvement.stages' not in sys.modules
assert not any(n == 'methods' or n.startswith('methods.') for n in sys.modules)
from harnessgrad.improvement import Feedback, Proposal, text_edit_proposal
from harnessgrad.improvement.contracts import Feedback as canonical_feedback
from harnessgrad.improvement.stages import Proposal as canonical_proposal
assert Feedback is canonical_feedback and Proposal is canonical_proposal
result = text_edit_proposal({'prompt.md':'Before'}, ('prompt.md',), 'one', prompt='synthetic',
    ask=lambda _: {'edits':[{'path':'prompt.md','old':'Before','new':'After'}]})
assert result.files == {'prompt.md':'After'}
assert not any(n == 'methods' or n.startswith('methods.') for n in sys.modules)
for removed in ('skillopt_proposal', 'ace_proposal', 'gepa_proposal', 'evo_harness_proposal'):
    assert not hasattr(api, removed), removed
'''
    env = {k: v for k, v in os.environ.items() if k != 'PYTHONPATH'}
    env.update(PYTHONDONTWRITEBYTECODE='1', PYTHONPATH=str(ROOT))
    proc = subprocess.run([sys.executable, '-c', code], cwd=tmp_path, env=env,
                          text=True, capture_output=True, timeout=20)
    assert proc.returncode == 0, proc.stderr


def test_public_contracts_are_reusable_without_loading_methods():
    import json
    import harnessgrad.improvement as api
    from harnessgrad.improvement.contracts import reject_json_constant, unique_json_object

    entries = [api.Feedback('first', 'failure', 'Check'), api.Feedback('next', 'success', 'Done')]
    assert list(api.index_feedback(entries)) == ['first', 'next']
    assert api.is_relative_path('skills/check.md') and not api.is_relative_path('../check.md')
    assert api.selected_surfaces({'skills/check.md': 'Before\n'}, None) == {'skills/check.md': 'Before\n'}
    assert '-Before\n+After\n' in api.text_diff({'a': 'Before\n'}, {'a': 'After\n'})
    with pytest.raises(ValueError, match='duplicate'):
        json.loads('{"a":1,"a":2}', object_pairs_hook=unique_json_object)
    with pytest.raises(ValueError, match='non-finite'):
        json.loads('NaN', parse_constant=reject_json_constant)


def test_customization_does_not_import_private_shared_contracts():
    import ast
    paths = list((ROOT / 'harnessgrad/customization').glob('*.py'))
    paths.append(ROOT / 'harnessgrad/entrypoints/customization.py')
    for path in paths:
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, ast.ImportFrom) and node.module == 'harnessgrad.improvement.contracts':
                assert all(not item.name.startswith('_') for item in node.names), path
