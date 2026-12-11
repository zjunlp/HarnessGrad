"""Operator-only drill-downs. Keep large outputs separate from the polling responses."""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import datetime, timezone
import re

from harnessgrad.customization.workflow import timeline

from . import network_progress, pi_events
from .records import block, link, pair, read_json, row, table

_KINDS = {
    'main': pair('主 Agent', 'Main Agent'),
    'build': pair('构题', 'Write questions'),
    'verify': pair('验题', 'Review questions'),
    'solve': pair('独立试答', 'Independent trial'),
    'review': pair('评分检查', 'Scorer checks'),
    'train': pair('训练试跑', 'Training run'),
    'validate': pair('验证评测', 'Validation'),
    'compare': pair('候选比较', 'Candidate comparison'),
    'assemble': pair('组装插件', 'Assemble plugins'),
    'improve': pair('改进插件', 'Improve plugins'),
    'reference': pair('读取参考资料', 'Read reference'),
    'search': pair('联网搜索', 'Web search'),
    'fetch': pair('抓取资料', 'Fetch source'),
    'finish': pair('收尾复核', 'Finish review'),
}


def live(run, snapshot, active):
    """Only consult small per-job files. Shell activity can change without a state write."""
    jobs = []
    if active:
        for job in [{'id': 'main', 'kind': 'main'}, *snapshot['active_jobs']]:
            if job.get('status') == 'queued':
                current = {}
            elif job['kind'] in ('reference', 'fetch'):
                current = network_progress.current(run, job['id'])
            else:
                current = pi_events.current(run, job['id'])
            if job['id'] != 'main' or current:
                jobs.append({**job, **current})
    return {**snapshot, 'active_jobs': jobs, 'running_since': snapshot.get('running_since') if active else None}


def _time(timestamp):
    return datetime.fromtimestamp(timestamp, timezone.utc).isoformat(timespec='seconds') if timestamp else None


def _settings(state):
    config = state['config']
    models, pi = state.get('models', {}), state.get('pi', {})
    rows = [
        [pair('底座', 'Base Harness'), (state.get('base_harness') or {}).get('name')],
        [pair('底座 CLI 版本', 'Base CLI version'), state.get('base_harness_cli_version')],
        [pair('适配器版本', 'Adapter version'), (state.get('base_harness') or {}).get('version')],
        ['Pi', pi.get('version')], [pair('流程模型协议', 'Workflow protocol'), pi.get('api')],
    ]
    for key, name in [('CUSTOMIZATION', pair('流程模型', 'Workflow model')), ('AGENT', pair('答题模型', 'Answer model')),
                      ('JUDGE', pair('评分模型', 'Scoring model')), ('JUDGE_REVIEW', pair('复评模型', 'Review model'))]:
        if value := models.get(key, {}).get('MODEL'):
            rows.append([name, value])
    for section, fields in (
        ('data', [('questions', pair('指定题量', 'Requested questions')),
                  ('validation_fraction', pair('验证比例', 'Validation fraction')),
                  ('batch_size', pair('每批题量', 'Batch size'))]),
        ('protocol', [('network', pair('答题网络', 'Answer network')),
                      ('external_knowledge', pair('答题时可用外部知识', 'External knowledge allowed'))]),
        ('execution', [('trials', pair('每题试跑次数', 'Trials per task')),
                       ('request_timeout_s', pair('模型请求超时（秒）', 'Model timeout (s)')),
                       ('actor_timeout_s', pair('答题超时（秒）', 'Answer timeout (s)')),
                       ('verify_timeout_s', pair('校验超时（秒）', 'Verification timeout (s)'))]),
        ('acceptance', [('alpha', pair('显著性阈值', 'Significance threshold')),
                        ('min_gain', pair('最小提升', 'Minimum gain'))]),
    ):
        for field, label in fields:
            if field in config.get(section, {}):
                rows.append([label, config[section][field]])
    rows.append([pair('目标分', 'Target'), config.get('target') if config.get('target') is not None
                 else pair('未设置', 'Not set')])
    blocks = [table(pair('本次设置', 'Run settings'), [pair('项目', 'Setting'), pair('值', 'Value')], rows)]
    if sources := [*config.get('sources', ()), *state.get('added_references', ())]:
        blocks.append(table(pair('用户资料', 'User references'), [pair('资料', 'Source')],
                            [[link('sources', source['id'], source.get('title') or source['id'])]
                             for source in sources if source.get('id')]))
    if description := config.get('protocol', {}).get('description'):
        blocks.append(block(pair('答题要求', 'Answer requirements'), description))
    if floors := config.get('acceptance', {}).get('hard_floors'):
        blocks.append(table(pair('最低得分要求', 'Required scores'), [pair('能力', 'Capability'), pair('分数', 'Score')],
                            list(floors.items())))
    for event in state.get('events', []):
        if event['kind'] == 'workflow_model_changed':
            blocks.append(block(pair('流程模型切换', 'Workflow model changed'),
                                f"{_time(event['time'])}   {event['previous']} → {event['selected']}"))
        elif event['kind'] == 'resume_requested' and event.get('note'):
            blocks.append(block(pair('继续运行时的补充要求', 'Resume instructions'), event['note']))
    return row('config', pair('本次配置', 'Run configuration'), blocks=blocks)


def _usage(run):
    by_role = defaultdict(Counter)
    for item in timeline.events(run):
        fields = item['fields']
        if item['event'] != 'pi_activity':
            continue
        op = fields.get('operation')
        if op == 'message_end' and fields.get('kind') != 'assistant':
            continue
        counts = by_role[fields.get('role', 'agent')]
        if op == 'auto_retry_start':
            counts['retry'] += 1
        if op in ('message_end', 'model_interrupted'):
            counts['responses' if op == 'message_end' else 'interrupted'] += 1
            if 'prompt_tokens' in fields and 'completion_tokens' in fields:
                counts['reported'] += 1
                counts['input'] += fields['prompt_tokens']
                counts['output'] += fields['completion_tokens']
            counts['model_time'] += fields.get('elapsed_s', 0)
        elif op == 'tool_execution_end':
            counts['tools'] += 1
            counts['tool_time'] += fields.get('elapsed_s', 0)
    results = []
    timing = []
    for role, c in sorted(by_role.items()):
        label = _KINDS.get(role, role)
        results.append([label, c['responses'], c['reported'], c['input'] if c['reported'] else None,
                        c['output'] if c['reported'] else None])
        timing.append([label, round(c['model_time'], 2), c['tools'], round(c['tool_time'], 2), c['retry'], c['interrupted']])
    name = pair('耗时与用量', 'Time and usage')
    if not results:
        return row('usage', name, blocks=[block(name, pair('暂无 Pi 用量记录', 'No Pi usage recorded'))])
    return row('usage', name, blocks=[
        table(pair('Pi 模型用量', 'Pi model usage'),
              [pair('角色', 'Role'), pair('回复', 'Replies'), pair('报告用量', 'Reported usage'),
               pair('输入 Token', 'Input tokens'), pair('输出 Token', 'Output tokens')], results),
        table(pair('操作统计', 'Operations'),
              [pair('角色', 'Role'), pair('模型耗时（秒）', 'Model (s)'), pair('工具调用', 'Tool calls'),
               pair('工具耗时（秒）', 'Tools (s)'), pair('自动重试', 'Retries'), pair('中断', 'Interrupted')], timing),
        block(pair('统计范围', 'Coverage'), pair(
            '只统计已记录的 Pi 活动。Token 合计仅包含报告用量的回复，不含独立答题和评分请求。并行操作的时间可能重叠。',
            'Recorded Pi activity only. Tokens cover replies with reported usage and exclude independent answers '
            'and scoring requests. Concurrent operations can overlap.'))])


def overview(run, state, record_id):
    if record_id == 'config':
        return _settings(state)
    if record_id == 'usage':
        return _usage(run)
    if record_id == 'plan':
        from .questions import plan
        return plan(run, state)
    if record_id == 'blocker' and state.get('error'):
        return row('blocker', pair('未完成的工作', 'Unfinished work'),
                   blocks=[block(pair('停止原因', 'Reason'), state['error'])],
                   links=[link('activity', jid, _KINDS.get(job['kind'], job['kind']))
                          for jid, job in state.get('work', {}).items() if job['status'] == 'failed'])
    return None


def event(run, state, record_id):
    if re.fullmatch(r'plan-[0-9]+', record_id):
        from .questions import plan
        return plan(run, state, int(record_id[5:]))
    if re.fullmatch(r'decision-[0-9]+', record_id):
        sequence = int(record_id[9:])
        event = next((e for e in state.get('events', []) if e.get('sequence') == sequence
                      and e['kind'] == 'decision_recorded'), None)
        if not event:
            return None
        blocks = [block(title, event[field]) for field, title in [
            ('basis', pair('依据', 'Basis')), ('next_step', pair('下一步', 'Next step'))] if event.get(field)]
        links = [link('tasks', key, key) for key in event.get('case_ids', [])]
        links.extend(link('activity', key, _KINDS.get(state['work'][key]['kind'], key))
                     for key in event.get('job_ids', []) if key in state.get('work', {}))
        return row(record_id, event['decision'], at=event.get('time'), role='main', blocks=blocks, links=links)
    return pi_events.detail(run, state, record_id)


def _job_row(job, **extra):
    kind = job['kind']
    inputs = job.get('inputs', {})
    title = _KINDS.get(kind, kind)
    subtitle = inputs.get('task') or inputs.get('query') or inputs.get('url') or inputs.get('case_id')
    if kind == 'verify':
        subtitle = ', '.join(inputs.get('cases', {}))
    return row(job['id'], title, subtitle=subtitle, kind=kind, at=job.get('started_at', job.get('created_at')),
               status=job.get('status'), **extra)


def rows(run, state):
    work = sorted(state.get('work', {}).values(), key=lambda item: item.get('created_at', 0), reverse=True)
    for job in work:
        yield _job_row(job)


def detail(run, state, record_id):
    work = state.get('work', {})
    job = work.get(record_id) if record_id != 'main' else {'kind': 'main', 'id': 'main'}
    if not job:
        return None
    inputs, result = job.get('inputs', {}), job.get('result', {})
    blocks, links = [], []
    for key, title in [('parent', pair('上级任务', 'Parent assignment')), ('retry_of', pair('上次尝试', 'Previous attempt'))]:
        if job.get(key) == 'main' or job.get(key) in work:
            links.append(link('activity', job[key], title))
    if job.get('started_at') and job.get('finished_at'):
        blocks.append(block(pair('耗时（秒）', 'Elapsed (s)'), round(job['finished_at'] - job['started_at'], 2)))
    for data, key, label in [(job, 'error', pair('失败原因', 'Error')), (result, 'note', pair('结果说明', 'Result')),
                             (result, 'reason', pair('结论依据', 'Reason')), (result, 'answer', pair('试答', 'Trial answer'))]:
        if isinstance(data, dict) and data.get(key):
            blocks.append(block(label, data[key]))
    if job['kind'] == 'solve' and isinstance(result, str):
        blocks.append(block(pair('试答', 'Trial answer'), result))
    if job['kind'] in ('search', 'fetch', 'reference'):
        from .sources import job_reference
        links.append(link('sources', job_reference(state, record_id), pair('查看资料详情', 'Source details')))
    elif job['kind'] in ('compare', 'train', 'validate', 'assemble'):
        section = 'plugins' if job['kind'] == 'assemble' else 'evaluation'
        links.append(link(section, record_id, pair('查看结果', 'View results')))
    ids = list(inputs.get('cases', {}))
    if case_id := inputs.get('case_id'):
        ids.append(case_id)
    links.extend(link('tasks', key, key) for key in ids)
    children = [j for j in work.values() if j.get('parent') == record_id]
    if children:
        blocks.append(table(pair('派发的任务', 'Assigned jobs'), [pair('任务', 'Job'), pair('内容', 'Assignment')],
                            [[link('activity', j['id'], _KINDS.get(j['kind'], j['kind'])), _job_row(j).get('subtitle')]
                             for j in sorted(children, key=lambda j: j.get('created_at', 0))]))
    activity = []
    seen = {}
    for entry in timeline.events(run):
        f = entry['fields']
        aid = f.get('artifact_id')
        if entry.get('job') != record_id or not aid:
            continue
        if entry['event'] == 'pi_activity':
            title = f.get('tool') or pair('模型回复', 'Model response')
            target = link('event', aid, title)
        elif entry['event'] in ('decision_recorded', 'case_plan_recorded'):
            target = link('event', aid, pair('决策或计划', 'Decision or plan'))
        elif entry['event'] in ('case_draft_submitted', 'case_review_recorded'):
            target = link('tasks', aid, aid)
        else:
            continue
        key = (target['section'], aid, entry['event'])
        if key in seen:
            # The start and completion of one tool call share a public record.
            activity[seen[key]][2] = f.get('elapsed_s')
        else:
            seen[key] = len(activity)
            activity.append([target, _time(entry['at']), f.get('elapsed_s')])
    if activity:
        blocks.append(table(pair('活动与输出', 'Actions and outputs'),
                            [pair('操作', 'Action'), 'UTC', pair('秒', 'Seconds')], activity))
    return _job_row(job, blocks=blocks, links=links)


def delivery(run, state, record_id):
    from harnessgrad.customization.workflow.plugin_delivery import MANIFEST

    if record_id != 'report' or state.get('stage') != 'frozen':
        return None
    report = read_json(run, 'delivery.json')
    if report.get('current') != state.get('current'):
        return None
    review = report.get('finish_review') or {}
    unresolved = report.get('unresolved')
    blocks = [block(pair('主 Agent 的停止理由', 'Reason for stopping'), report.get('reason')),
              block(pair('独立复核意见', 'Independent review'), review.get('reason') or (
                  pair('达到目标，无需复核', 'Target met, no review required') if report.get('stop_basis') == 'target_met'
                  else None)),
              block(pair('遗留问题', 'Unresolved issues'), '\n'.join(unresolved) if unresolved else
                    pair('未报告遗留问题', 'No issues reported') if unresolved == [] else None)]
    try:
        manifest = read_json(run, 'delivery/' + MANIFEST)
    except (OSError, ValueError):
        manifest = None
    if manifest and manifest.get('harness_sha256') == state['current']['sha256']:
        actions = [[pair('移除', 'Remove'), ref, None] for ref in manifest.get('remove', [])]
        actions.extend([pair('安装', 'Install'), plugin.get('ref'), plugin.get('archive')]
                       for plugin in manifest.get('plugins', []))
        if actions:
            blocks.append(table(pair('安装清单', 'Installation plan'),
                                [pair('动作', 'Action'), pair('插件', 'Plugin'), pair('文件', 'File')], actions))
    links = []
    for entry in reversed(state.get('history', [])):
        if entry.get('kind') == 'acceptance' and entry.get('job') in state.get('work', {}):
            links.append(link('evaluation', entry['job'], pair(f"第 {entry['attempt']} 轮验证", f"Comparison {entry['attempt']}")))
    return row(record_id, pair('交付说明', 'Delivery report'), blocks=blocks, links=links)
