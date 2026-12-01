"""Explicit generic text-edit proposals over caller-selected resources.

The previous algorithm-composition API was retired with its method dependency.
Callers must opt into the independent ``text-edit-v1`` contract; old invocations
cannot silently acquire a different search or memory policy.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
from typing import Callable, Mapping

from harnessgrad.improvement.contracts import Feedback, index_feedback, selected_surfaces
from harnessgrad.improvement.stages import TEXT_EDIT_STAGE, text_edit_proposal


@dataclass(frozen=True)
class CustomizationProposal:
    """An unevaluated text candidate and its declared proposal provenance."""

    files: dict[str, str]
    diff: str
    feedback_ids: tuple[str, ...]
    stages: tuple[str, ...]


def propose_customization(feedback: list[Feedback], *, ask: Callable[[str], dict],
                          skills: Mapping[str, str] | None = None,
                          instruction: tuple[str, str] | None = None,
                          stage: str | None = None) -> CustomizationProposal:
    """Request a single bounded text edit; never run or score the candidate."""
    if stage != TEXT_EDIT_STAGE:
        raise ValueError('automatic method-composed customization was retired; explicitly select text-edit-v1')
    items = index_feedback(feedback)
    original = selected_surfaces(skills, instruction)
    prompt = ('Propose one generic text edit from the supplied observations. '
              'Return only {"edits": [{"path": "selected/path", "old": "exact existing text", '
              '"new": "replacement text"}]}. Use at most four edits to selected existing files. '
              'An empty old string appends text. Do not invent scores or change feedback identity.\n'
              + json.dumps({'files': original,
                            'feedback': [dict(id=item.id, kind=item.kind, text=item.text)
                                         for item in items.values()]}, ensure_ascii=False))
    result = text_edit_proposal(original, tuple(original), next(iter(items)), prompt=prompt, ask=ask)
    return CustomizationProposal(result.files, result.diff, tuple(items), (TEXT_EDIT_STAGE,))
