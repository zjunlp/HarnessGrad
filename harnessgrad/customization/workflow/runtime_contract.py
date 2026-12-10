"""Public task transport and examples for development roles."""
import json

from .contracts import digest, encode
from eval.run.task_contract import ANSWER_FILE, runtime_task, with_cli_task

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
    """Decode history; current text may also contain runner delivery instructions."""
    if not goal.startswith('Previous conversation:\n'):
        return [], goal
    encoded = goal[len('Previous conversation:\n'):]
    history, end = json.JSONDecoder().raw_decode(encoded)
    marker = '\nCurrent question:\n'
    if not encoded[end:].startswith(marker):
        raise ValueError('invalid public dialogue envelope')
    return history, encoded[end + len(marker):]


def rendered_task(task):
    """Match the shared runner's final task file, including answer delivery text."""
    return with_cli_task(runtime_task(task, {'files': []}, verdict_kind='answer'))


def contract():
    import inspect
    prompts = ['Facts: {"quantity": 7}. Return an action.', 'Use the original facts to return a number.']
    dialogue = [{'role': 'user', 'content': prompts[0]}, {'role': 'assistant', 'content': 'CONTINUE'}]
    return {
        'task_fields': ['task_id', 'goal', 'submission', 'cli_task'],
        'goal': 'Current public question, JSON-encoded prior dialogue on later turns, and runner answer-delivery instructions.',
        'cli_task': 'Runner-rendered goal (including delivery instructions). Use task.goal for envelope parsing.',
        'submission': {'kind': 'text'},
        'output': f'Write the actual final answer to {ANSWER_FILE} in the supplied workdir.',
        'lifecycle': {'invocation': 'One isolated invocation per turn.',
                      'workdir': 'Fresh for every turn; earlier workdir files are unavailable.',
                      'temporary_files': 'Private per invocation; /tmp and scratch do not persist across turns.',
                      'candidate_source': 'Read-only. Cannot persist facts next to the entrypoint.',
                      'task_id': 'Derived from all public prompts revealed so far and the turn index; changes each turn.',
                      'history': 'Earlier user prompts and actual answers are carried in goal, including facts from turn 1.'},
        'example': rendered_task(public_task(prompts, dialogue)),
        'decoder_python': 'import json\n\n' + inspect.getsource(decode_goal),
        'parsing': 'Decoder preserves current question text including runner delivery instructions. '
                   'For a question beginning with JSON facts, JSONDecoder.raw_decode returns that object '
                   'without requiring the following instructions to be JSON. Earlier history entries '
                   'contain the original prompts and actual answers, without added delivery instructions.',
        'metadata': 'category, family, sources, evidence and scoring are evaluator-only and NOT fields of the runtime task.',
        'observations': 'turn.answer is the scored submission; traces can contain intermediate replies.',
        'checks': 'Writing a check script does not execute it. Only executor receipts establish executed checks.',
        'executable_cases': {
            'files': 'Each Harness invocation receives its task inputs and has explicitly named output '
                     'paths. The platform scores the files submitted during that invocation.',
            'text': f'Every dialogue turn requires {ANSWER_FILE}. The public text submission descriptor '
                    'supports adapters that write a final response to that file.',
            'feedback': 'question.case lists the public case. trials[].outcome reports observable results.',
        }}


def training_example(training):
    for item in training:
        row = item['question']
        for trial in item['trials']:
            if 'case' in row:
                return {'question_id': row['id'], 'case': row['case'], 'outcome': trial['outcome']}
            dialogue, tasks, prompts = [], [], []
            for turn, actual in zip(row['turns'], trial['turns']):
                prompts.append(turn['prompt'])
                tasks.append(rendered_task(public_task(prompts, dialogue)))
                dialogue += [{'role': 'user', 'content': turn['prompt']},
                             {'role': 'assistant', 'content': actual['answer']}]
            return {'question_id': row['id'], 'tasks': tasks}
    return None
