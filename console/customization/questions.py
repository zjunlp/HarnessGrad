"""Stored case drafts, review evidence and coverage plans for the operator console."""
from collections import Counter
from difflib import unified_diff
import json
import re

from harnessgrad.customization.workflow.activity import _SECRET_NAME
from harnessgrad.customization.workflow.contracts import identifier

from .records import block, link, pair, read_json, row, table

_PURPOSES = ('train', 'validation')
_ACTIVE = {'queued', 'running'}
_MISSING = pair('未记录', 'Not recorded')
_CHECK_PENDING = pair('未取得结果', 'No result recorded')
_PRIVATE_FIELDS = {
    'env', 'environment', 'headers', 'systemprompt', 'developerprompt', 'internalprompt',
    'roleprompt', 'thinking', 'reasoning', 'reasoningcontent', 'reasoningdetails',
}
_STATES = {
    'draft': pair('草稿', 'Draft'), 'rejected': pair('已退回', 'Rejected'),
    'uncertain': pair('结论不确定', 'Uncertain'), 'needs_revision': pair('待修改', 'Needs revision'),
    'approved': pair('已通过', 'Approved'), 'published': pair('已发布', 'Published'),
    'superseded': pair('已替换', 'Superseded'),
}


def _cases(state):
    drafts = state.get('drafts', {})
    for case_id, draft in drafts.items():
        yield case_id, draft
    for purpose in _PURPOSES:
        for question in state.get('dataset', {}).get(purpose, ()):
            if question['id'] not in drafts:
                yield question['id'], {'row': question, 'purpose': purpose, 'state': 'published'}


def _revision(draft):
    if 'version' in draft:
        return draft.get('revision', 1)
    return None


def latest_revision(state, case_id):
    draft = state.get('drafts', {}).get(case_id)
    if draft is not None:
        return {'latest_version': _revision(draft)}
    if any(question['id'] == case_id for purpose in _PURPOSES
           for question in state.get('dataset', {}).get(purpose, ())):
        return {'latest_version': None}
    return None


def _case_ref(case_id, revision):
    return f'{case_id}@{revision}'


def _revision_label(revision):
    return pair(f'版本 {revision}', f'Revision {revision}') if revision is not None else _MISSING


def _job(jobs, job_id, label):
    return link('activity', job_id, label) if job_id in jobs else None


def _review_matches(job, case_id, draft):
    args = job.get('inputs', {})
    version = draft.get('version')
    if not version:
        return False
    matches = (args.get('cases', {}).get(case_id) == version if job.get('kind') == 'verify' else
               args.get('case_id') == case_id and args.get('version') == version)
    if not matches:
        return False
    at = job.get('created_at')
    start = draft.get('submitted_at')
    end = draft.get('replaced_at')
    return at is None or ((start is None or at >= start) and (end is None or at <= end))


def _case_row(case_id, draft, *, record_id=None, active=(), reviewer=None, **kwargs):
    question = draft['row']
    prompt = (question.get('case') or {}).get('goal') or next(
        (turn.get('prompt') for turn in question.get('turns', ()) if turn.get('prompt')), '')
    title = next((line.strip() for line in prompt.splitlines() if line.strip()), case_id)
    status = draft.get('state')
    if status in ('draft', 'needs_revision', 'rejected', 'uncertain') and any(
        _review_matches(job, case_id, draft) and not (reviewer and job.get('id') == reviewer)
        for job in active
    ):
        status = 'reviewing'
    category = question.get('category')
    return row(record_id or case_id, title, status=status, tag=case_id, at=draft.get('submitted_at'),
               category=category, subtitle=category, purpose=draft.get('purpose'),
               version=_revision(draft), **kwargs)


def rows(run, state):
    jobs = state.get('work', {})
    active = [job for job in jobs.values()
              if job.get('kind') in ('verify', 'review') and job.get('status') in _ACTIVE]
    return [_case_row(case_id, draft, active=active, reviewer=jobs.get(draft.get('review_job'), {}).get('parent'))
            for case_id, draft in sorted(_cases(state))]


def _draft_at(run, case_id, current, history, revision):
    if revision == _revision(current):
        return current
    saved = next((entry for entry in history if entry.get('revision') == revision), None)
    if saved is None:
        return None
    try:
        identifier(case_id)
        data = read_json(run, f'case-revisions/{case_id}/{revision}.json')
    except (OSError, ValueError):
        return None
    if (not isinstance(data, dict) or not isinstance(data.get('row'), dict) or
            data['row'].get('id') != case_id or data.get('revision') != revision or
            data.get('version') != saved['version']):
        return None
    return data


def _json(value):
    def project(item):
        if isinstance(item, dict):
            result = {}
            for key, value in item.items():
                normalized = re.sub(r'[^a-z0-9]', '', key.lower())
                separated = re.sub(r'([a-z])([A-Z])', r'\1_\2', key)
                private = normalized in _PRIVATE_FIELDS or _SECRET_NAME.search(separated)
                result[key] = '[redacted]' if private else project(value)
            return result
        if isinstance(item, list):
            return [project(value) for value in item]
        return item

    return json.dumps(project(value), ensure_ascii=False, indent=2, sort_keys=True)


def _content(label, value):
    return block(label, value if isinstance(value, str) else _json(value), code=not isinstance(value, str))


def _submitted(row):
    """Keep the comparison restricted to authored case contents."""
    return {key: row[key] for key in ('family', 'category', 'sources', 'source_locations',
                                     'evidence', 'case', 'turns') if key in row}


def _script(rule, draft, state):
    if 'code' in rule:
        return rule['code']
    scorer = rule.get('scorer')
    if not scorer:
        return None
    version = draft.get('scorer_versions', {}).get(scorer)
    if not version or version != state.get('scorer_versions', {}).get(scorer):
        return None
    return state.get('scorers', {}).get(scorer, {}).get('code')


def _rules(rule, draft, state):
    kind = rule.get('kind') or ('files' if 'reference' in rule else None)
    blocks = [block(pair('评分方式', 'Scoring method'), kind)] if kind else []
    if 'answers' in rule:
        blocks.append(table(pair('可接受答案', 'Accepted answers'), [pair('答案', 'Answer')],
                            [[answer] for answer in rule['answers']]))
        blocks.append(block(pair('区分大小写', 'Case sensitive'),
                            pair('是', 'Yes') if rule.get('case_sensitive') else pair('否', 'No')))
    if kind == 'numeric':
        blocks.append(table(pair('数值规则', 'Numeric scoring'),
                            [pair('参考值', 'Expected value'), pair('绝对容差', 'Absolute tolerance'),
                             pair('相对容差', 'Relative tolerance')],
                            [[rule['value'], rule['absolute_tolerance'], rule['relative_tolerance']]]))
    if 'reference' in rule:
        blocks.append(_content(pair('参考答案或产物要求', 'Reference answer or deliverable'), rule['reference']))
    if 'criteria' in rule:
        criteria = []
        for entry in rule['criteria']:
            if isinstance(entry, str):
                criteria.append([None, entry, None])
            else:
                criteria.append([entry['kind'], entry['requirement'], '\n'.join(entry['equivalents'])])
        blocks.append(table(pair('评分标准', 'Rubric criteria'),
                            [pair('类型', 'Type'), pair('要求', 'Requirement'),
                             pair('等价表述', 'Equivalents')], criteria))
    if rule.get('scorer'):
        blocks.append(block(pair('共享评分脚本', 'Registered scorer'), rule['scorer']))
    if 'params' in rule:
        blocks.append(_content(pair('评分参数', 'Scorer parameters'), rule['params']))
    if code := _script(rule, draft, state):
        blocks.append(block(pair('评分代码', 'Scorer code'), code, code=True))
    return blocks


def _sources(question, draft, sources):
    """Show stored selectors and link only when the current source still applies."""
    citations, refs = [], []
    for source_id in question.get('sources', ()):
        source = sources.get(source_id)
        saved = draft.get('source_versions', {}).get(source_id)
        current = ((source.get('artifact') or {}).get('id') or source.get('sha256')) if source else None
        if source is None:
            target, status = source_id, pair('当前资料记录不可用', 'Source record unavailable')
        elif saved and current and saved != current:
            target, status = source_id, pair('已引用的版本已更换', 'Cited source version has changed')
        else:
            target, status = link('sources', source_id, source.get('title') or source_id), None
            refs.append(target)
        for selector in question.get('source_locations', {}).get(source_id) or [{}]:
            citations.append([target, selector.get('locator'), selector.get('offset'),
                              selector.get('length'), selector.get('quote'), status])
    return refs, citations


def _check_outcome(value):
    if isinstance(value, list):
        verdicts = {'met': '✓', 'not_met': '✗', 'uncertain': '?'}
        return ' / '.join(verdicts.get(item, str(item)) for item in value)
    return value


def _control_table(question, review, outcomes, failures):
    actual = {(item.get('turn'), item['control']): item for item in outcomes}
    failed = {(item['turn'] + 1 if type(item.get('turn')) is int else None, item.get('control')): item
              for item in failures}

    def control_row(turn, index, example, expected):
        receipt = actual.get((turn, index), {})
        failure = failed.get((turn, index))
        if failure:
            status = failure.get('error') or failure.get('code')
        elif receipt.get('matched') is True:
            status = pair('吻合', 'Matched')
        elif receipt.get('matched') is False:
            status = pair('不吻合', 'Mismatch')
        else:
            status = _CHECK_PENDING if outcomes or failures else _MISSING
        return [turn, index, example, _check_outcome(expected),
                _check_outcome(receipt.get('actual')), status]

    controls = []
    for index, turn in enumerate(question.get('turns', ())):
        rubric = turn.get('scoring', {}).get('kind') == 'rubric'
        key = 'rubric_tests' if rubric else 'scorer_tests'
        test_groups = review.get(key) or {}
        tests = test_groups.get(str(index)) if isinstance(test_groups, dict) else None
        if not isinstance(tests, list):
            continue
        for number, test in enumerate(tests, 1):
            if not isinstance(test, dict) or not isinstance(test.get('answer'), str):
                continue
            answer = test['answer']
            if rubric:
                history = test.get('previous_answers', [])
                if isinstance(history, list) and history and all(isinstance(item, str) for item in history):
                    answer = '\n'.join(f'{i}. {line}' for i, line in enumerate([*history, answer], 1))
                vector = test.get('met')
                expected = (['met' if met else 'not_met' for met in vector]
                            if isinstance(vector, list) and all(type(item) is bool for item in vector) else None)
            else:
                expected = test.get('score')
                if type(expected) not in (int, float):
                    expected = None
            controls.append(control_row(index + 1, number, answer, expected))
    file_tests = review.get('file_tests')
    file_tests = file_tests if 'case' in question and isinstance(file_tests, list) else ()
    for number, test in enumerate(file_tests, 1):
        if not isinstance(test, dict) or not isinstance(test.get('files'), list):
            continue
        examples = []
        for item in test['files']:
            if isinstance(item, dict) and isinstance(item.get('path'), str):
                placeholder = ' [binary]' if 'content_b64' in item else ''
                content = item.get('content', '')
                examples.append(item['path'] + placeholder + '\n' + (content if isinstance(content, str) else ''))
        expected = test.get('score')
        controls.append(control_row(None, number, '\n'.join(examples),
                                    expected if type(expected) in (int, float) else None))
    return table(pair('评分检查', 'Scoring checks'),
                 [pair('轮次', 'Turn'), pair('编号', 'Case'), pair('样例', 'Example'),
                  pair('预期', 'Expected'), pair('实际', 'Actual'), pair('结果', 'Result')],
                 controls) if controls else None


def _review_blocks(question, review, outcomes, failures, checks=()):
    result = [table(pair('验题意见', 'Independent review'),
                    [pair('结论', 'Verdict'), pair('问题', 'Issue'), pair('依据', 'Reason')],
                    [[review.get('verdict'), review.get('issue'), review.get('reason')]])]
    if controls := _control_table(question, review, outcomes, failures):
        result.append(controls)
    if failures:
        result.append(table(pair('评分异常', 'Scoring check issues'),
                            [pair('轮次', 'Turn'), pair('编号', 'Case'), pair('错误', 'Error')],
                            [[item['turn'] + 1 if type(item.get('turn')) is int else None,
                              item.get('control'), item.get('error') or item.get('code')] for item in failures]))
    if checks and not outcomes:
        result.append(table(pair('已记录的检查汇总', 'Recorded check summary'),
                            [pair('规则', 'Rule'), pair('通过数', 'Passed controls')],
                            [[item.get('kind'), item.get('cases')] for item in checks]))
    return result


def detail(run, state, record_id):
    case_id, sep, requested = record_id.partition('@')
    current = next((draft for known, draft in _cases(state) if known == case_id), None)
    if current is None:
        return None
    history = state.get('draft_history', {}).get(case_id, ())
    if sep:
        saved = next((entry['revision'] for entry in history if str(entry['revision']) == requested), None)
        revision = _revision(current) if str(_revision(current)) == requested else saved
        if revision is None:
            return None
        draft = _draft_at(run, case_id, current, history, revision)
        if draft is None:
            return None
    else:
        draft, revision = current, _revision(current)
    question = draft['row']
    jobs = state.get('work', {})
    archived = draft is not current
    relevant = {jid: job for jid, job in jobs.items() if job.get('kind') in ('verify', 'review', 'solve')
                and _review_matches(job, case_id, draft)}
    source_links, citations = _sources(question, draft, {s['id']: s for s in state.get('sources', ())})
    links = list(source_links)
    if building := _job(jobs, draft.get('job'), pair('构题任务', 'Build job')):
        links.append(building)
    if revision is not None and (archived or not sep):
        links.append(link('tasks', case_id if archived else _case_ref(case_id, revision),
                          pair('当前版本', 'Current revision') if archived else pair('打开固定版本', 'Open pinned revision')))
    blocks = []
    for key, label in (('difficulty', pair('难度依据', 'Difficulty rationale')),
                       ('reason', pair('修订原因', 'Revision reason'))):
        if draft.get(key):
            blocks.append(block(label, draft[key]))
    if question.get('family'):
        blocks.append(block(pair('场景组', 'Scenario family'), question['family']))
    if question.get('evidence'):
        blocks.append(block(pair('出题依据', 'Case evidence'), question['evidence']))
    for index, turn in enumerate(question.get('turns', ()), 1):
        blocks.append(block(pair(f'题面 · 第 {index} 轮', f'Prompt · Turn {index}'), turn['prompt']))
        blocks.extend(_rules(turn.get('scoring') or {}, draft, state))
    if spec := question.get('case'):
        blocks.append(block(pair('题面', 'Task prompt'), spec.get('goal')))
        if spec.get('inputs'):
            targets = {reference['id']: reference for reference in source_links}
            blocks.append(table(pair('输入文件', 'Input files'),
                                [pair('文件', 'File'), pair('资料', 'Source')],
                                [[item['path'], targets.get(item['source'], item['source'])]
                                 for item in spec['inputs']]))
        if spec.get('outputs'):
            blocks.append(block(pair('要求交付的文件', 'Required output files'),
                                '\n'.join(spec['outputs']), code=True))
        blocks.extend(_rules(spec.get('verifier') or {}, draft, state))
        review = draft.get('review') or {}
        if review.get('verdict') == 'pass' and 'file_reference' in review:
            blocks.append(_content(pair('独立验题的参考产物', 'Independently reviewed reference'),
                                   review['file_reference']))
    if citations:
        blocks.append(table(pair('资料引用位置', 'Source citations'),
                            [pair('资料', 'Source'), pair('位置', 'Locator'), pair('起点', 'Offset'),
                             pair('长度', 'Length'), pair('引文', 'Quote'), pair('状态', 'Status')], citations))

    review_start = len(blocks)
    review_job_id = draft.get('review_job')
    if review := draft.get('review'):
        blocks.extend(_review_blocks(question, review,
                                     jobs.get(review_job_id, {}).get('control_results', draft.get('control_results', ())),
                                     draft.get('scorer_failures', ()), draft.get('scorer_checks', ())))
        if related := _job(jobs, review_job_id, pair('本版验题任务', 'Review job for this revision')):
            links.append(related)
    trial_rows, attempts = [], []
    for jid, job in relevant.items():
        target = link('activity', jid, jid)
        status = job.get('status')
        if job['kind'] == 'solve':
            answer = job.get('result')
            trial_rows.append([target, status, answer if isinstance(answer, str) else None, job.get('error')])
        else:
            result = job.get('result') or {}
            submitted = job.get('inputs', {}).get('review') or {}
            draft_state = result.get('state')
            attempts.append([target, status, _STATES.get(draft_state), submitted.get('reason'), job.get('error')])
            if job['kind'] == 'review' and jid != review_job_id and submitted and job.get('control_results'):
                blocks.extend(_review_blocks(question, submitted, job.get('control_results', ()),
                                             job.get('control_failures', ())))
    if attempts:
        blocks.append(table(pair('验题活动', 'Review activity'),
                            [pair('任务', 'Job'), pair('状态', 'Status'), pair('题稿状态', 'Draft state'),
                             pair('意见', 'Feedback'), pair('异常', 'Error')], attempts))
    if trial_rows:
        blocks.append(table(pair('独立试答', 'Independent trial'),
                            [pair('任务', 'Job'), pair('状态', 'Status'), pair('答复', 'Answer'),
                             pair('异常', 'Error')], trial_rows))
    scores_start = len(blocks)
    if draft['state'] == 'published':
        blocks.extend(_measurements(run, state, case_id, draft.get('purpose')))

    history_start = len(blocks)
    if history:
        versions = [(entry['revision'], entry['state'], entry.get('reason')) for entry in history]
        versions.append((_revision(current), current['state'], current.get('reason')))
        blocks.append(table(pair('版本历史', 'Revision history'),
                            [pair('版本', 'Revision'), pair('状态', 'Status'), pair('修订原因', 'Revision reason')],
                            [[link('tasks', _case_ref(case_id, number), _revision_label(number)),
                              _STATES.get(status, status), reason]
                             for number, status, reason in reversed(versions)]))
    if revision and revision > 1 and (previous := _draft_at(run, case_id, current, history, revision - 1)):
        lines = unified_diff(_json(_submitted(previous['row'])).splitlines(), _json(_submitted(question)).splitlines(),
                             fromfile=f'v{revision - 1}', tofile=f'v{revision}', lineterm='')
        blocks.append(block(pair('与上一版的差异', 'Changes from previous revision'),
                            '\n'.join(lines) or pair('题面内容未变', 'Case contents unchanged'), code=True))
    for name, group in [('question', blocks[:review_start]), ('review', blocks[review_start:scores_start]),
                        ('scores', blocks[scores_start:history_start]), ('revisions', blocks[history_start:])]:
        for item in group:
            item['group'] = name
    return _case_row(case_id, draft, record_id=record_id, links=links, blocks=blocks,
                     reviewer=jobs.get(review_job_id, {}).get('parent'),
                     active=[job for job in relevant.values() if not archived and job.get('status') in _ACTIVE])


def _measurements(run, state, case_id, purpose):
    # Import lazily to keep case browsing independent of measurement storage.
    from . import assessments

    measured = list(assessments.case_links(run, state, case_id, purpose))
    return [table(pair('评测结果', 'Evaluation results'),
                  [pair('评测', 'Evaluation')], [[record] for record in measured])] if measured else []


def plan(run, state, revision=None):
    plans = state.get('case_plans', ())
    selected = (plans[-1] if plans else None) if revision is None else next(
        (entry for entry in plans if str(entry['revision']) == str(revision)), None)
    if revision is not None and selected is None:
        return None
    recorded = selected or {}
    coverage = recorded.get('coverage', ())
    jobs = state.get('work', {})
    links, blocks = [], []
    if job := _job(jobs, recorded.get('job'), pair('计划提交任务', 'Planning job')):
        links.append(job)
    if selected is None:
        blocks.append(block(pair('计划', 'Plan'), _MISSING))
    else:
        blocks.append(block(pair('难度', 'Intended difficulty'), recorded['difficulty']))
        blocks.append(block(pair('计划依据或修订原因', 'Planning or revision rationale'),
                            recorded.get('reason') or _MISSING))

    categories = set(coverage)
    totals = Counter()
    for _, draft in _cases(state):
        category = draft['row'].get('category')
        purpose = draft.get('purpose')
        if category and purpose in _PURPOSES:
            categories.add(category)
            totals[(category, purpose, 'submitted')] += 1
            if draft['state'] == 'published':
                totals[(category, purpose, 'published')] += 1
    if categories:
        blocks.append(table(pair('能力覆盖与当前题库', 'Coverage and current question bank'),
                            [pair('能力分类', 'Category'), pair('在计划中', 'Planned'),
                             pair('已交训练题', 'Training submissions'), pair('已发布训练题', 'Published training'),
                             pair('已交验证题', 'Validation submissions'), pair('已发布验证题', 'Published validation')],
                            [[category, category in coverage if selected else None,
                              *(totals[(category, purpose, status)] for purpose in _PURPOSES
                                for status in ('submitted', 'published'))] for category in sorted(categories)]))
    training = []
    for jid, job in jobs.items():
        if job.get('kind') == 'train' and job.get('status') == 'completed':
            for category, score in (job.get('result') or {}).get('categories', {}).items():
                training.append([link('evaluation', jid, jid), category, score])
    if training:
        blocks.append(table(pair('训练试跑表现', 'Training run results'),
                            [pair('评测', 'Evaluation'), pair('能力分类', 'Category'), pair('得分', 'Score')],
                            training))
    if plans:
        blocks.append(table(pair('计划历史', 'Plan history'),
                            [pair('版本', 'Revision'), pair('覆盖', 'Coverage'), pair('难度', 'Difficulty'),
                             pair('原因', 'Reason')],
                            [[link('event', f"plan-{entry['revision']}", _revision_label(entry['revision'])),
                              '\n'.join(entry['coverage']), entry['difficulty'], entry.get('reason') or _MISSING]
                             for entry in reversed(plans)]))
    rid = 'plan' if revision is None else f'plan-{revision}'
    return row(rid, pair('出题计划', 'Case plan'), at=recorded.get('at'), blocks=blocks,
               links=links, version=recorded.get('revision'))
