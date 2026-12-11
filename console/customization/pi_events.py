"""On-demand Console views of the public part of Pi execution."""
from __future__ import annotations

import json
import math
from pathlib import Path
import re

from harnessgrad.customization.workflow import timeline
from harnessgrad.customization.workflow.pi_activity import ARTIFACTS, CURRENT, EVENT_ID, safe_text
from harnessgrad.customization.workflow.pi_payloads import (
    PublicPayload, mcp_tool, private_tool_input, related_jobs, role_prompt_variants,
)

from .records import block, link, pair, read_json, row, table

_JOB_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]*\Z')
_ROLES = frozenset({'main', 'build', 'verify', 'solve', 'improve', 'finish'})
_STATUSES = frozenset({'started', 'retrying', 'completed', 'failed', 'cancelled', 'paused', 'interrupted', 'incomplete'})
_TITLES = {
    'model': pair('模型回复', 'Model response'),
    'tool': pair('工具调用', 'Tool call'),
    'command': pair('命令执行', 'Command'),
    'wait_jobs': pair('等待后台任务', 'Waiting for background jobs'),
    'retry': pair('模型重试', 'Model retry'),
    'agent': pair('Agent 任务', 'Agent work'),
    'native_search': pair('模型联网搜索', 'Model web search'),
}
_OPERATION = {
    'message_end': 'model', 'model_interrupted': 'model', 'native_search': 'native_search',
    'tool_execution_start': 'tool', 'tool_execution_end': 'tool',
    'wait_jobs': 'wait_jobs', 'auto_retry_start': 'retry', 'auto_retry_end': 'retry',
}
_FACTS = {
    'model': pair('模型', 'Model'),
    'provider': pair('服务商', 'Provider'),
    'protocol': pair('协议', 'Protocol'),
    'code': pair('错误类型', 'Error category'),
    'tool': pair('工具', 'Tool'),
    'elapsed_s': pair('耗时（秒）', 'Elapsed (seconds)'),
    'status_code': pair('HTTP 状态', 'HTTP status'),
    'finish_reason': pair('模型结束原因', 'Model stop reason'),
    'prompt_tokens': pair('输入 Token', 'Input tokens'),
    'uncached_input_tokens': pair('未缓存输入 Token', 'Uncached input tokens'),
    'completion_tokens': pair('输出 Token', 'Output tokens'),
    'cache_read_tokens': pair('读取缓存 Token', 'Cache-read tokens'),
    'cache_write_tokens': pair('写入缓存 Token', 'Cache-write tokens'),
    'total_tokens': pair('总 Token', 'Total tokens'),
    'attempt': pair('重试次数', 'Retry attempt'),
    'wait_s': pair('计划等待时间（秒）', 'Scheduled delay (seconds)'),
    'cwd': pair('工作目录', 'Working directory'),
    'exit_code': pair('退出状态', 'Exit status'),
}


def _read(run, relative):
    try:
        record = read_json(run, relative)
    except (OSError, ValueError, RecursionError):
        return {}
    return record if isinstance(record, dict) else {}


def _at(value):
    return type(value) in (float, int) and 0 <= value < math.inf


def current(run, job_id):
    """Return one compact action of a currently active Pi job, including main."""
    if not isinstance(job_id, str) or not _JOB_ID.fullmatch(job_id):
        return {}
    record = _read(run, Path('jobs') / job_id / CURRENT)
    action, at = record.get('action'), record.get('at')
    if not isinstance(action, str) or action not in _TITLES or not _at(at):
        return {}
    result = {'action': action, 'at': at}
    if isinstance(tool := record.get('tool'), str):
        result['tool'] = safe_text(tool)
    if isinstance(ids := record.get('job_ids'), list):
        result['job_ids'] = [jid for jid in ids if isinstance(jid, str) and _JOB_ID.fullmatch(jid)]
    if isinstance(artifact := record.get('artifact_id'), str) and EVENT_ID.fullmatch(artifact):
        result['artifact_id'] = artifact
    return result


def rows(run, state):
    """List details referenced by timeline entries without loading their bodies."""
    seen = set()
    for entry in timeline.events(run):
        fields = entry['fields']
        if entry['event'] != 'pi_activity' or not (artifact := fields.get('artifact_id')):
            continue
        operation = fields.get('operation')
        action = _OPERATION.get(operation)
        if not action or artifact in seen or not EVENT_ID.fullmatch(artifact):
            continue
        seen.add(artifact)
        if fields.get('tool') in ('bash', 'shell'):
            action = 'command'
        elif fields.get('tool') in ('wait_jobs', 'mcp__harnessgrad__wait_jobs'):
            action = 'wait_jobs'
        yield row(artifact, _TITLES[action], status=entry['status'], at=entry['at'], role=fields.get('role'),
                  kind=action, tag=fields.get('tool') or fields.get('model') or fields.get('provider'))


def detail(run, state, record_id):
    if not isinstance(record_id, str) or not EVENT_ID.fullmatch(record_id):
        return None
    record = _read(run, Path(ARTIFACTS) / f'{record_id}.json')
    job, action = record.get('job'), record.get('action')
    work = state.get('work') or {}
    if (record.get('id') != record_id or not isinstance(job, str) or (job != 'main' and job not in work)
            or not isinstance(action, str) or action not in _TITLES):
        return None
    role = record.get('role') if job != 'main' else 'main'
    role = role if isinstance(role, str) and role in _ROLES else None
    payload = PublicPayload(safe_text, role_prompt_variants(role))
    tool = mcp_tool(record.get('tool'))
    restricted = record.get('private_result') is True or private_tool_input(
        [record.get(key) for key in ('command', 'cwd', 'arguments')]
    )
    related = record.get('job_ids')
    if not isinstance(related, list) or restricted:
        related = []
    # Re-apply the tool-specific projection to any result written by an earlier
    # runtime, and do not trust the legacy collector's inferred case/job links.
    if restricted:
        result = None
    elif tool is not None:
        result = payload.mcp_result(tool, record.get('result')) or payload.mcp_result(
            tool, record.get('structured_result'))
        related = (related if tool in ('get_jobs', 'wait_jobs') else []) + related_jobs(tool, result)
    else:
        result = record.get('result')
    job_ids = list(dict.fromkeys([job, *(jid for jid in related if isinstance(jid, str))]))
    links = [link('activity', jid, pair('主 Agent', 'Main Agent') if jid == 'main' else jid)
             for jid in job_ids if jid == 'main' or jid in work]
    metadata = [[label, payload.text(record[key]) if isinstance(record[key], str) else record[key]]
                for key, label in _FACTS.items()
                if isinstance(record.get(key), str) or _at(record.get(key))
                or (key == 'exit_code' and type(record.get(key)) is int)]
    blocks = []
    if metadata:
        blocks.append(table(pair('记录数据', 'Recorded data'),
                            [pair('字段', 'Field'), pair('值', 'Value')], metadata))
    if restricted:
        blocks.append(block(pair('查看范围', 'Visibility'), pair(
            '此调用涉及私有运行时文件，参数和结果未保存。',
            'This call involved private runtime files. Its parameters and results were omitted.',
        )))
    for key, label, code in (
        ('reply', pair('公开回复', 'Public reply'), False),
        ('command', pair('命令', 'Command'), True),
        ('arguments', pair('工具参数', 'Tool parameters'), True),
        ('stdout', pair('标准输出', 'Standard output'), True),
        ('stderr', pair('标准错误', 'Standard error'), True),
        ('output', pair('工具输出', 'Tool output'), True),
        ('result', pair('工具结果', 'Tool result'), True),
        ('structured_result', pair('结构化结果', 'Structured result'), True),
    ):
        if restricted or (tool is not None and key in ('stdout', 'stderr', 'output', 'structured_result')):
            continue
        value = result if key == 'result' else record.get(key)
        value = payload.value(value)
        if isinstance(value, str) or isinstance(value, (dict, list, int, float, bool)):
            blocks.append(block(label, value if isinstance(value, str) else
                                json.dumps(value, ensure_ascii=False, indent=2), code=code))
    if tool is not None and record.get('status') == 'failed' and not restricted and result is None:
        blocks.append(block(pair('异常', 'Failure'), pair(
            '没有可公开的结构化错误详情。', 'No public structured error details were recorded.',
        )))
    if record.get('truncated') is True:
        blocks.append(block(pair('输出范围', 'Output coverage'), pair(
            'Pi 报告工具输出已截断。', 'Pi reported truncated tool output.',
        )))
    if record.get('status') == 'failed' and action == 'model':
        blocks.append(block(pair('异常', 'Failure'), pair('Pi 报告模型请求失败。', 'Pi reported a model failure.')))
    if record.get('status') == 'failed' and action == 'native_search':
        message = (pair('带联网搜索工具的模型请求失败。', 'The model request with web search enabled failed.')
                   if record.get('code') or record.get('status_code') or record.get('request_failed')
                   else pair('厂商报告了一次联网搜索失败。', 'The provider reported a web search failure.'))
        blocks.append(block(pair('异常', 'Failure'), message))
    if not blocks:
        blocks.append(block(pair('详情', 'Details'), pair('无更多记录。', 'No additional details were recorded.')))
    tag = record.get('tool') or record.get('model') or record.get('provider')
    status, at = record.get('status'), record.get('at')
    return row(record_id, _TITLES[action], status=status if isinstance(status, str) and status in _STATUSES else None,
               at=at if _at(at) else None, role=role,
               kind=action, tag=payload.text(tag) if isinstance(tag, str) else None, links=links, blocks=blocks)
