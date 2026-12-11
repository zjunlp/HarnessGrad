"""Public task envelope for Harness invocations."""
import json

from .contracts import digest, encode

HISTORY = 'Previous conversation:\n'
CURRENT = '\nCurrent question:\n'


def public_task(prompts, dialogue):
    """Only already revealed prompts/answers; never evaluator IDs or references."""
    task = {'task_id': 'qa-' + digest(prompts) + '-turn-' + str(len(prompts) - 1),
            'goal': prompts[-1], 'submission': {'kind': 'text'}}
    return with_dialogue(task, dialogue)


def with_dialogue(task, dialogue):
    if not dialogue:
        return task
    return {**task, 'goal': HISTORY + encode(dialogue) + CURRENT + task['goal']}


def decode_goal(goal):
    """Decode history in a standalone actor that imports only json."""
    prefix = 'Previous conversation:\n'
    marker = '\nCurrent question:\n'
    if not goal.startswith(prefix):
        return [], goal
    encoded = goal[len(prefix):]
    history, end = json.JSONDecoder().raw_decode(encoded)
    if not encoded[end:].startswith(marker):
        raise ValueError('invalid public dialogue envelope')
    return history, encoded[end + len(marker):]
