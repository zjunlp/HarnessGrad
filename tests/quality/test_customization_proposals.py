"""Explicit text customization keeps source, provenance and provider failures visible."""
import pytest
from harnessgrad.customization.text_edit.proposals import propose_customization
from harnessgrad.improvement.contracts import Feedback


def test_generic_customization_is_explicit_and_uses_selected_input():
    source={'skills/main.md':'Original\n'}; seen=[]
    def ask(prompt):
        seen.append(prompt)
        assert 'Checks were skipped.' in prompt and 'Original' in prompt
        return {'edits':[{'path':'skills/main.md','old':'Original','new':'Check results.'}]}
    result=propose_customization([Feedback('one','failure','Checks were skipped.')],
        ask=ask, skills=source, stage='text-edit-v1')
    assert result.files=={'skills/main.md':'Check results.\n'}
    assert result.stages==('text-edit-v1',) and result.feedback_ids==('one',)
    assert source=={'skills/main.md':'Original\n'} and len(seen)==1


def test_implicit_old_composition_is_retired_before_provider_contact():
    with pytest.raises(ValueError,match='retired'):
        propose_customization([Feedback('one','failure','Check')],
            ask=lambda _:pytest.fail('unexpected provider call'), skills={'skills/a.md':'A'})


@pytest.mark.parametrize('feedback',[[],[Feedback('','failure','x')],
    [Feedback('a','unknown','x')],[Feedback('a','success','')],
    [Feedback('a','failure','x'),Feedback('a','failure','y')]])
def test_invalid_feedback_never_calls_provider(feedback):
    with pytest.raises(ValueError):
        propose_customization(feedback,ask=lambda _:pytest.fail('unexpected provider call'),
                              skills={'skills/a.md':'A'},stage='text-edit-v1')


def test_invalid_paths_and_unselected_model_edits_are_rejected():
    feedback=[Feedback('one','failure','Check')]
    with pytest.raises(ValueError,match='relative'):
        propose_customization(feedback,ask=lambda _:pytest.fail('unexpected provider call'),
                              instruction=('../outside','A'),stage='text-edit-v1')
    with pytest.raises(ValueError,match='outside'):
        propose_customization(feedback,ask=lambda _:{'edits':[{'path':'other','old':'','new':'B'}]},
                              skills={'skills/a.md':'A'},stage='text-edit-v1')


def test_provider_error_never_returns_partial_candidate():
    def fail(_):raise RuntimeError('provider unavailable')
    with pytest.raises(RuntimeError,match='provider unavailable'):
        propose_customization([Feedback('one','failure','Check')],ask=fail,
                              skills={'skills/a.md':'A'},stage='text-edit-v1')
