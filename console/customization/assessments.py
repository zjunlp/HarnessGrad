"""Operator view of published evaluations and their individual trial receipts."""
from __future__ import annotations

import math
from pathlib import Path
import re
from statistics import mean

from harnessgrad.customization.workflow.contracts import digest

from .records import block, link, pair, read_json, row, table


_TITLES = {
    'train': pair('训练试跑', 'Training'),
    'validate': pair('正式验证', 'Validation'),
    'compare': pair('候选比较', 'Candidate comparison'),
}
_DECISIONS = {
    'accepted': pair('已采纳', 'Adopted'),
    'hard_constraint': pair('未达到分类最低分', 'Category floor not met'),
    'no_improvement': pair('未超过最低增益', 'Minimum gain not exceeded'),
    'insufficient_evidence': pair('改进证据不足', 'Insufficient evidence of improvement'),
}
_SCORERS = {
    'exact': pair('精确匹配', 'Exact match'),
    'numeric': pair('数值容差', 'Numeric tolerance'),
    'rubric': pair('准则评分', 'Rubric'),
    'command': pair('程序评分', 'Programmatic scorer'),
    'files': pair('文件验证', 'File verifier'),
}
_CURRENT = pair('采用版本', 'Incumbent')
_CANDIDATE = pair('候选版本', 'Candidate')
_SCORE = pair('得分', 'Score')
_CASE = pair('题目', 'Case')
_CATEGORY = pair('能力', 'Category')
_DELTA = pair('分数变化', 'Score change')
_UNRECORDED = pair('未记录', 'Not recorded')
_UNMEASURED = pair('未记分', 'Unscored')
_NOT_RUN = pair('未执行', 'Not run')
_MISSING = pair('缺交', 'Missing submission')
_WITHHELD = pair('此证据包含访问凭据，已隐藏。', 'Evidence containing an access credential was withheld.')
_ROLES = {'current': _CURRENT, 'candidate': _CANDIDATE}
_HASH = re.compile(r'[0-9a-f]{64}')
_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,95}')


def _dict(value):
    return value if isinstance(value, dict) else {}


def _number(value):
    return value if type(value) in (int, float) and math.isfinite(value) else None


def _read(run, path):
    try:
        return _dict(read_json(run, path))
    except (OSError, ValueError):
        return {}


def _version(job):
    value = _dict(job.get('inputs')).get('dataset')
    return value if isinstance(value, str) and _HASH.fullmatch(value) else None


def _record(job, **extra):
    kind, job_id = job['kind'], job['id']
    result = _dict(job.get('result'))
    title = _TITLES[kind]
    tag, subtitle = None, None
    if kind == 'compare':
        tag = _DECISIONS.get(result.get('reason'))
        if type(attempt := result.get('attempt')) is int:
            title = pair(f'第 {attempt} 轮候选比较', f'Candidate comparison · Round {attempt}')
        a, b = (_number(_dict(result.get(key)).get('score')) for key in ('baseline', 'candidate'))
        if a is not None and b is not None:
            subtitle = f'{a:.1%} → {b:.1%}'
    elif (score := _number(result.get('score'))) is not None:
        count = result.get('count')
        subtitle = pair(f'{count} 道题 · {score:.1%}', f'{count} cases · {score:.1%}') if type(count) is int else f'{score:.1%}'
    return row(job_id, title, kind=kind, status=job.get('status'), subtitle=subtitle, tag=tag,
               at=job.get('finished_at') or job.get('started_at') or job.get('created_at'),
               purpose='train' if kind == 'train' else 'validation', version=_version(job), **extra)


def rows(run: Path, state: dict):
    """List scheduled and completed evaluations using job metadata only."""
    for job in _dict(state.get('work')).values():
        if job.get('kind') in _TITLES:
            yield _record(job)


def training_job(state: dict, improve: dict):
    """Find the completed training job that supplied this improvement's evidence."""
    binding = _dict(improve.get('inputs')).get('training')
    if not isinstance(binding, dict):
        return None
    receipt = digest(binding)
    eligible = sorted((job for job in _dict(state.get('work')).values()
                       if job.get('kind') == 'train' and job.get('status') == 'completed'
                       and job.get('finished_at', 0) <= improve.get('created_at', math.inf)),
                      key=lambda job: job.get('finished_at', 0), reverse=True)
    for job in eligible:
        if _dict(job.get('measurement_receipts')).get('current') == receipt:
            return job
    return None


def _indexes(run, job):
    roles = _ROLES if job['kind'] == 'compare' else ('current',)
    return {role: _read(run, f"jobs/{job['id']}/measurement-{role}.json") for role in roles}


def _relation_links(state, job):
    result = [link('activity', job['id'], pair('评测作业', 'Evaluation job'))]
    if retry := job.get('retry_of'):
        result.append(link('evaluation', retry, pair('上次尝试', 'Previous attempt')))
    work = _dict(state.get('work'))
    if job['kind'] == 'compare':
        candidate = _dict(_dict(job.get('inputs')).get('candidate'))
        if (assembly := candidate.get('job')) and _dict(work.get(assembly)).get('kind') == 'assemble':
            result.append(link('plugins', assembly, pair('该轮插件改动', 'Plugin changes in this round')))
    if job['kind'] == 'train':
        for assembly in work.values():
            if assembly.get('kind') == 'assemble' and (improve := work.get(assembly.get('parent'))):
                source = training_job(state, improve)
                if source and source['id'] == job['id']:
                    result.append(link('plugins', assembly['id'], pair('使用此训练结果的改进', 'Improvement based on this training')))
    return result


def _summary(result, comparing):
    if comparing:
        a, b = _dict(result.get('baseline')), _dict(result.get('candidate'))
        metrics = [(pair('总分', 'Overall score'), a.get('score'), b.get('score'), result.get('delta')),
                   (pair('已评分题数', 'Cases scored'), a.get('count'), b.get('count'), None)]
        first, second = _dict(a.get('categories')), _dict(b.get('categories'))
        for category in sorted(first.keys() | second.keys()):
            left, right = _number(first.get(category)), _number(second.get(category))
            delta = right - left if left is not None and right is not None else None
            metrics.append((category, left, right, delta))
        return table(pair('汇总成绩', 'Score summary'), [_CATEGORY, _CURRENT, _CANDIDATE, _DELTA], metrics)
    values = [(pair('总分', 'Overall score'), result.get('score')),
              *sorted(_dict(result.get('categories')).items())]
    return table(pair('汇总成绩', 'Score summary'), [_CATEGORY, _SCORE], values)


def _settings(state, job, indexes, result):
    config = _dict(state.get('config'))
    execution, protocol = (_dict(config.get(key)) for key in ('execution', 'protocol'))
    index = indexes['current']
    binding = _dict(index.get('binding'))
    rows = [
        (pair('题库版本', 'Dataset version'), _dict(result.get('validation_version') or result.get('version')).get('sha256')
         or _version(job)),
        (pair('评测绑定', 'Dataset and scorer binding'), binding.get('dataset_sha256')),
        (pair('采用版本标识', 'Incumbent version'), _dict(_dict(job.get('inputs')).get('current')).get('sha256')),
        (pair('每题试跑次数', 'Trials per case'), index.get('trials', execution.get('trials'))),
        (pair('随机种子', 'Seed'), config.get('seed')),
        (pair('网络', 'Network'), {'none': pair('不允许', 'Disabled'), 'internet': pair('允许', 'Internet')}
         .get(protocol.get('network'))),
        (pair('外部知识', 'External knowledge'), protocol.get('external_knowledge')),
        (pair('答题时限（秒）', 'Answer timeout (s)'), execution.get('actor_timeout_s')),
        (pair('评分时限（秒）', 'Verifier timeout (s)'), execution.get('verify_timeout_s')),
        (pair('模型请求时限（秒）', 'Model request timeout (s)'), execution.get('request_timeout_s')),
    ]
    if protocol.get('aggregation') == 'mean_task_score':
        rows.append((pair('分数汇总', 'Score aggregation'), pair('各题分数取平均', 'Mean of case scores')))
    if protocol.get('turn_aggregation') == 'mean':
        rows.append((pair('多轮计分', 'Multiple turns'), pair('各轮得分取平均', 'Mean of turn scores')))
    if binding:
        models = _dict(binding.get('models'))
    else:
        # The answer model is pinned for the run. Rubric routing is only shown
        # when it was recorded for this particular measurement.
        models = {'AGENT': _dict(state.get('models')).get('AGENT')}
    for role, label in (
        ('AGENT', pair('答题模型', 'Answer model')),
        ('JUDGE', pair('评分模型', 'Scoring model')),
        ('JUDGE_REVIEW', pair('复核模型', 'Scoring review model')),
    ):
        if profile := _dict(models.get(role)):
            if model := profile.get('MODEL'):
                rows.append((label, model))
            if role == 'AGENT':
                if backend := profile.get('BACKEND'):
                    rows.append((pair('答题后端', 'Answer backend'), backend))
                parameters = _dict(profile.get('parameters'))
                for key, label in [('REASONING_EFFORT', pair('答题推理强度', 'Answer reasoning effort')),
                                   ('THINKING', pair('答题思考设置', 'Answer thinking setting'))]:
                    if isinstance(value := parameters.get(key), str) and value:
                        rows.append((label, value))
    if 'JUDGE' in _dict(binding.get('models')):
        rows.append((pair('评分抽查比例', 'Rubric audit fraction'), execution.get('judge_audit_fraction', 0.1)))
    if job['kind'] == 'compare':
        sha = _dict(_dict(job.get('inputs')).get('candidate')).get('sha256')
        rows.append((pair('候选版本标识', 'Candidate version'), sha))
    return table(pair('评测条件', 'Evaluation settings'), [pair('条件', 'Setting'), pair('值', 'Value')],
                 [(name, value) for name, value in rows if value is not None])


def _decision(state, result):
    policy = _dict(_dict(state.get('config')).get('acceptance'))
    metrics = [
        (pair('结论', 'Decision'), _DECISIONS.get(result.get('reason'))),
        (pair('最小增益（须超过）', 'Minimum gain (strictly greater)'), policy.get('min_gain')),
        (pair('显著性阈值', 'Significance level'), policy.get('alpha')),
        (pair('配对检验 p 值', 'Paired test p-value'), result.get('p_value')),
        (pair('检验方法', 'Test method'), result.get('method')),
        (pair('独立题族数', 'Independent case families'), result.get('independent_families')),
        (pair('p 值分辨率', 'P-value resolution'), result.get('p_value_resolution')),
        (pair('蒙特卡洛抽样次数', 'Monte Carlo draws'), result.get('monte_carlo_draws') or None),
    ]
    for category, floor in sorted(_dict(policy.get('hard_floors')).items()):
        status = (pair('未达到', 'not met') if category in result.get('hard_failures', ())
                  else pair('已达到', 'met'))
        metrics.append((pair(f'{category} 最低分要求', f'{category} score floor'),
                        pair(f"{floor}（{status['zh']}）", f"{floor} ({status['en']})")))
    return table(pair('采纳规则和结果', 'Adoption rule and result'), [pair('条件', 'Criterion'), pair('值', 'Value')],
                 [(key, value) for key, value in metrics if value is not None])


def _trials(index, case_id):
    return _dict(index.get('observations')).get(case_id, ())


def _case_score(index, case_id):
    trials = _trials(index, case_id)
    if trials and len(trials) == index.get('trials'):
        scores = [_number(trial.get('score')) for trial in trials]
        if all(score is not None for score in scores):
            return mean(scores)
    return None


def _paired(job, indexes, case_id):
    if job['kind'] != 'compare' or job.get('status') != 'completed' or not job.get('result'):
        return False
    a, b = (dict(_dict(indexes[role].get('binding'))) for role in _ROLES)
    for binding in (a, b):
        binding.pop('candidate_sha256', None)
    if not a or a != b:
        return False
    trials_a, trials_b = (_trials(indexes[role], case_id) for role in _ROLES)
    return len(trials_a) == len(trials_b) and all(
        a.get('trial') == b.get('trial') and a.get('execution_sha256') and
        a['execution_sha256'] == b.get('execution_sha256') for a, b in zip(trials_a, trials_b)
    )


def _cases(job, indexes, questions):
    comparing = job['kind'] == 'compare'
    ids = dict.fromkeys(case_id for index in indexes.values() for case_id in index.get('case_ids', ()))
    values = []
    for case_id in ids:
        a = _case_score(indexes['current'], case_id)
        entry = [link('evaluation', f"{job['id']}@{case_id}", case_id),
                 _dict(questions.get(case_id)).get('category'), a if a is not None else _UNMEASURED]
        if comparing:
            b = _case_score(indexes['candidate'], case_id)
            entry.extend([b if b is not None else _UNMEASURED,
                          b - a if a is not None and b is not None and _paired(job, indexes, case_id) else None])
        values.append(entry)
    if values:
        headers = [_CASE, _CATEGORY, *([_CURRENT, _CANDIDATE, _DELTA] if comparing else [_SCORE])]
        return table(pair('逐题结果', 'Case results'), headers, values)
    return block(pair('逐题结果', 'Case results'), _UNRECORDED)


def _issues(indexes, case_id=None):
    values = []
    for role, index in indexes.items():
        for issue in index.get('issues', ()):
            if case_id is not None and case_id != issue.get('task_id'):
                continue
            values.append([_ROLES[role], issue.get('task_id'), issue.get('trial'), issue.get('turn'),
                           issue.get('phase'), issue.get('code'), issue.get('http_status')])
    if values:
        return table(pair('未能记分的试跑', 'Trials without a score'),
                     [pair('版本', 'Harness version'), _CASE, pair('试跑', 'Trial'), pair('轮次', 'Turn'),
                      pair('阶段', 'Phase'), pair('异常', 'Issue'), 'HTTP'], values)
    return None


def _score_status(outcome, score):
    if outcome == 'missing_submission':
        return _MISSING
    if outcome == 'not_run':
        return _NOT_RUN
    if score == 1:
        return pair('满分', 'Full credit')
    if score == 0:
        return pair('错误', 'Incorrect')
    if score is not None:
        return pair('部分得分', 'Partial credit')
    return _UNMEASURED


def _file_result(outcome, score):
    evidence = _dict(outcome.get('evidence'))
    outputs = [(path, status) for key, status in [
        ('present_outputs', pair('已提交', 'Submitted')),
        ('missing_outputs', _MISSING),
        ('invalid_outputs', pair('提交无效', 'Invalid submission')),
    ] for path in evidence.get(key, ()) if isinstance(path, str)]
    checks = [(check['requirement'], check['passed']) for check in evidence.get('checks', ())
              if isinstance(check, dict) and isinstance(check.get('requirement'), str)
              and type(check.get('passed')) is bool]
    reason = evidence.get('reason')
    status = {'missing_outputs': _MISSING, 'invalid_outputs': pair('提交无效', 'Invalid submission')}
    return [
        table(_SCORERS['files'], [_SCORE, pair('结果', 'Result'), pair('耗时（秒）', 'Time (s)')],
              [[score, status.get(reason, _score_status(None, score)), _number(outcome.get('elapsed_s'))]]),
        *([table(pair('提交文件', 'Submitted files'), [pair('文件', 'File'), pair('状态', 'Status')], outputs)]
          if outputs else []),
        *([table(pair('文件评分记录', 'File verification checks'),
                 [pair('要求', 'Requirement'), pair('通过', 'Passed')], checks)] if checks else []),
    ]


def _rubric(judgment, rule):
    criteria = rule.get('criteria', ())
    resolved = judgment.get('resolved_verdicts', ())
    headers = [pair('准则', 'Criterion'), pair('判定', 'Verdict'), pair('依据', 'Reason'), pair('引文', 'Quote')]
    stages = [
        ('assessment', pair('评分意见', 'Assessment')),
        ('review', pair('独立复核意见', 'Independent review')),
        ('adjudication', pair('争议复审意见', 'Adjudication')),
    ]
    verdicts = {'met': pair('满足', 'Met'), 'not_met': pair('未满足', 'Not met'),
                'uncertain': pair('不确定', 'Uncertain')}
    result = []
    for stage, label in stages:
        reply = _dict(_dict(judgment.get(stage)).get('reply'))
        if not reply:
            continue
        if isinstance(reason := reply.get('reason'), str):
            result.append(block(label, reason))
        rows = []
        indices = judgment.get('adjudicated_indices', ()) if stage == 'adjudication' else None
        for item in reply.get('criteria', ()):
            item = _dict(item)
            i = item.get('index')
            if type(i) is not int or i < 0:
                continue
            if indices is not None:
                if i >= len(indices) or type(indices[i]) is not int:
                    continue
                i = indices[i]
            description = criteria[i] if 0 <= i < len(criteria) else None
            if isinstance(description, dict):
                description = description.get('requirement')
            rows.append((description if isinstance(description, str) else i + 1, verdicts.get(item.get('verdict')),
                         item.get('reason'), '\n'.join(quote for quote in item.get('quotes', ()) if isinstance(quote, str))))
        if rows:
            result.append(table(label, headers, rows))
    if resolved:
        result.append(table(pair('最终判定', 'Resolved verdicts'), headers[:2],
                            [[i, verdicts.get(v)] for i, v in enumerate(resolved, 1)]))
    return result


def _text_result(receipt, question):
    result = []
    rules = question.get('turns', ())
    for i, turn in enumerate(receipt.get('turns', ())):
        turn = _dict(turn)
        rule = _dict(_dict(rules[i]).get('scoring')) if i < len(rules) else {}
        kind = rule.get('kind')
        score = _number(turn.get('score'))
        status = _score_status(turn.get('outcome'), score)
        result.append(table(pair(f'第 {i + 1} 轮', f'Turn {i + 1}'),
                            [pair('结果', 'Result'), _SCORE, pair('评分方式', 'Scoring'),
                             pair('耗时（秒）', 'Time (s)')],
                            [[status, score, _SCORERS.get(kind), _number(turn.get('elapsed_s'))]]))
        if turn.get('operator_text_withheld'):
            result.append(block(pair('实际回答', 'Submitted answer'), _WITHHELD))
            continue
        if isinstance(answer := turn.get('answer'), str) and answer:
            result.append(block(pair('实际回答', 'Submitted answer'), answer, code=True))
        if turn.get('outcome') not in ('missing_submission', 'not_run'):
            hints = []
            if kind == 'exact':
                hints.append((pair('匹配方式', 'Match mode'), pair('区分大小写', 'Case-sensitive') if rule.get('case_sensitive')
                              else pair('忽略大小写', 'Case-insensitive')))
            elif kind == 'numeric':
                hints.extend([(pair('绝对容差', 'Absolute tolerance'), rule.get('absolute_tolerance')),
                              (pair('相对容差', 'Relative tolerance'), rule.get('relative_tolerance'))])
            elif kind == 'command' and isinstance(rule.get('scorer'), str):
                hints.append((pair('评分器', 'Scorer'), rule['scorer']))
            if hints:
                result.append(table(pair('评分设置', 'Scoring settings'), [pair('条件', 'Setting'), pair('值', 'Value')], hints))
        if judgment := _dict(turn.get('judgment')):
            result.extend(_rubric(judgment, rule))
    return result


def _case_detail(run, job, indexes, case_id, question):
    results = []
    for role, index in indexes.items():
        for trial in _trials(index, case_id):
            number, score = trial.get('trial'), _number(trial.get('score'))
            key = trial.get('identity')
            if type(number) is not int or not isinstance(key, str) or not _HASH.fullmatch(key):
                continue
            title = pair(f"{_ROLES[role]['zh']} · 第 {number + 1} 次试跑", f"{_ROLES[role]['en']} · Trial {number + 1}")
            if score is not None:
                results.append(table(title, [_SCORE], [[score]]))
            receipt = _read(run, f'observations/{key}.json')
            binding = _dict(index.get('binding'))
            if (receipt.get('identity') != key or receipt.get('status') != 'scored'
                    or receipt.get('trial') != number or receipt.get('score') != score
                    or receipt.get('candidate_sha256') != binding.get('candidate_sha256')):
                results.append(block(title, pair('评分回执不可用。', 'The scoring receipt is unavailable.')))
            elif receipt.get('operator_text_withheld'):
                results.append(block(pair('提交证据', 'Submission evidence'), _WITHHELD))
            elif _dict(receipt.get('outcome')).get('kind') == 'files':
                results.extend(_file_result(receipt['outcome'], score))
            else:
                results.extend(_text_result(receipt, question))
    if issues := _issues(indexes, case_id):
        results.append(issues)
    if not results:
        results.append(block(pair('逐题结果', 'Case results'), _NOT_RUN))
    return row(f"{job['id']}@{case_id}", case_id, category=question.get('category'),
               kind=job['kind'], purpose='train' if job['kind'] == 'train' else 'validation',
               links=[link('evaluation', job['id'], _TITLES[job['kind']]), link('tasks', case_id, _CASE)],
               blocks=results)


def case_links(run: Path, state: dict, case_id: str, purpose: str):
    """Link only to jobs whose recorded evaluation contains this case."""
    published = _dict(state.get('dataset')).get(purpose, ())
    if not published or not any(item['id'] == case_id for item in published):
        return
    kinds = ('train',) if purpose == 'train' else ('validate', 'compare')
    for job in _dict(state.get('work')).values():
        if job.get('kind') not in kinds or not _ID.fullmatch(job['id']):
            continue
        # Both comparison roles use the same case set. The compact index
        # identifies the set without opening a full measurement receipt.
        recorded = _read(run, f"jobs/{job['id']}/measurement-current.json")
        if not recorded and job['kind'] == 'compare':
            recorded = _read(run, f"jobs/{job['id']}/measurement-candidate.json")
        if case_id in recorded.get('case_ids', ()):
            title = _TITLES[job['kind']]
            yield link('evaluation', f"{job['id']}@{case_id}",
                       pair(f"{title['zh']} · {job['id']}", f"{title['en']} · {job['id']}"))


def detail(run: Path, state: dict, record_id: str):
    job_id, separator, case_id = record_id.partition('@')
    if not _ID.fullmatch(job_id) or (separator and not _ID.fullmatch(case_id)):
        return None
    job = _dict(state.get('work')).get(job_id)
    if not job or job.get('kind') not in _TITLES:
        return None
    comparing = job['kind'] == 'compare'
    side = 'train' if job['kind'] == 'train' else 'validation'
    published = _dict(state.get('dataset')).get(side, ())
    questions = {item['id']: item for item in published}
    if case_id and case_id not in questions:
        return None
    indexes = _indexes(run, job)
    if case_id:
        if not any(case_id in index.get('case_ids', ()) for index in indexes.values()):
            return None
        return _case_detail(run, job, indexes, case_id, questions[case_id])
    result = _dict(job.get('result'))
    blocks = []
    if result and job.get('status') == 'completed':
        blocks.append(_summary(result, comparing))
        if comparing:
            blocks.append(block(pair('配对条件', 'Paired conditions'),
                                pair('比较使用了相同的验证题库、答题模型、执行条件和评分规则。',
                                     'Both versions used the same validation set, answer model, execution settings and scoring rules.')))
            blocks.append(_decision(state, result))
    elif job.get('status') in ('queued', 'running', 'paused', 'failed'):
        progress = _read(run, f'jobs/{job_id}/progress.json')
        completed, total = progress.get('completed'), progress.get('total')
        if type(completed) is int and type(total) is int:
            blocks.append(block(pair('最近一次测量的进度', 'Latest measurement progress'),
                                pair(f'已记分 {completed} / {total} 次试跑', f'{completed} of {total} trials scored')))
    blocks.append(_settings(state, job, indexes, result))
    blocks.append(_cases(job, indexes, questions))
    if issues := _issues(indexes):
        blocks.append(issues)
    return _record(job, links=_relation_links(state, job), blocks=blocks)
