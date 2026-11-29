import random
from unittest.mock import Mock

import pytest

from extras.lightrsi_selectors.six_arm import NoUsableIDs, choose_tasks, summarize_behavior


def test_seeded_samples_preserve_order_and_pair_the_first_round():
    pool = [str(i) for i in range(20)]
    first = random.Random(8).sample(pool, 7)
    next_sample = random.Random(8002).sample(pool, 7)
    provider = Mock()
    for arm, r, expected in (("A1", 1, first), ("A2", 1, first),
                             ("A1", 2, first), ("A2", 2, next_sample)):
        selected, receipt = choose_tasks(arm, r, pool, seed=8, fixed_n=7, provider=provider)
        assert selected == expected
        assert receipt["decided_by"] == "random"
    provider.assert_not_called()


@pytest.mark.parametrize(("arm", "declared", "requested"),
                         [("A3", 80, 5), ("A4", 3, 30), ("A4", None, 50),
                          ("A5", 1, 5), ("A6", 85, 70)])
def test_model_budget_and_ordered_padding(arm, declared, requested):
    pool = [f"item/{i}" for i in range(55)]
    valid = [pool[7], pool[2]]
    provider = Mock(return_value={"ids": [valid[0], "other", valid[1], valid[0]],
                                  "budget": declared, "usage": {"completion_tokens": 12}})
    selected, receipt = choose_tasks(arm, 2, pool, seed=8, fixed_n=5, provider=provider)
    rest = [tid for tid in pool if tid not in valid]
    random.Random(8009).shuffle(rest)
    assert selected == (valid + rest)[:requested]
    assert receipt["requested_n"] == requested
    assert receipt["executed_n"] == min(requested, len(pool))
    assert receipt["model_decided"] == 2
    assert receipt["invalid_dropped"] == receipt["duplicates_dropped"] == 1
    assert receipt["usage"] == {"completion_tokens": 12}
    provider.assert_called_once()


def test_text_response_retains_first_ids_on_truncation():
    provider = lambda _: {"text": "N=10\nitem/2 item/8\nitem/0 item/3 item/0"}
    selected, receipt = choose_tasks("A5", 1, ["item/0", "item/2", "item/3"],
                                     seed=7, provider=provider, fixed_n=2)
    assert selected == ["item/2", "item/0"]
    assert receipt["truncated"] == receipt["duplicates_dropped"] == receipt["invalid_dropped"] == 1


def test_unusable_response_preserves_usage():
    provider = Mock(return_value={"ids": ["absent"], "usage": {"prompt_tokens": 9}})
    with pytest.raises(NoUsableIDs) as exc:
        choose_tasks("A6", 1, ["sample"], seed=1, provider=provider)
    assert exc.value.usage == {"prompt_tokens": 9}
    provider.assert_called_once()


@pytest.mark.parametrize(("arm", "with_behavior"), [("A3", False), ("A6", True)])
def test_provider_evidence_fields(arm, with_behavior):
    stats = summarize_behavior([{"step": 0, "command": "alpha argument", "exit": 1},
                                {"finish_nudge": True}, {"submitted": True}])
    assert stats == {"steps": 1, "commands": 1, "tools": ["alpha"],
                     "errors": {"nonzero_exit": 1}, "termination": "submitted"}
    provider = Mock(return_value={"ids": ["sample"]})
    choose_tasks(arm, 2, ["sample"], seed=1, provider=provider, scores={"sample": [0.8, 0.0]},
                 last_seen={"sample": 1}, statements={"sample": "a" * 225},
                 behavior={"sample": {**stats, "reply": "arbitrary text"}},
                 change={"files": [{"path": "example.py", "added": 1, "removed": 0, "patch": "..."}]})
    request, = provider.call_args.args
    task = {"id": "sample", "statement": "a" * 220, "last_round": 1, "last_score": 0.0}
    expected = {"tasks": [task], "budget": {"target": 50, "min": 50, "max": 50}}
    if with_behavior:
        task.update(steps=1, tools=["alpha"], errors={"nonzero_exit": 1}, termination="submitted")
        expected["budget"].update(min=30, max=70)
        expected["change"] = {"files": [{"path": "example.py", "added": 1, "removed": 0}]}
    assert request == expected


def test_behavior_distinguishes_rejected_submissions_and_missing_outcome():
    assert summarize_behavior([{"reply": '"answer"', "submit_rejected": ["file"]}])["termination"] == "submit_rejected"
    assert summarize_behavior([])["termination"] == "unknown"
    assert summarize_behavior([{"submitted": True}])["termination"] == "submitted"


@pytest.mark.parametrize("malformed", [{"ids": "x"}, {"ids": ["x"], "budget": "50"}, {}])
def test_selector_retains_reported_usage_on_malformed_reply(malformed):
    with pytest.raises(NoUsableIDs) as exc:
        choose_tasks("A3", 1, ["x"], seed=42, provider=lambda _: {**malformed, "usage": {"input_tokens": 17}})
    assert exc.value.usage == {"input_tokens": 17}
