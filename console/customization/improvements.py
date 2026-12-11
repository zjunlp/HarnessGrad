"""Operator views of the proposals submitted by the improvement Agent."""
from __future__ import annotations

from collections import Counter, defaultdict
from difflib import unified_diff
from io import StringIO
from pathlib import Path
import re
from urllib.parse import urlsplit

from harnessgrad.customization.workflow.contracts import identifier
from harnessgrad.improvement.contracts import is_relative_path
from harnessgrad.plugins import archive, library

from .records import block, link, pair, read_bytes, read_json, row, table


def _jobs(state):
    return state.get('work', {})


def _inputs(job):
    return job.get('inputs', {})


def _moves(job, result=None):
    changes = (result or {}).get('plugin_changes') or job.get('result', {}).get('changes')
    changes = changes or _inputs(job).get('changes', {})
    return tuple([value for value in changes.get(key, []) if isinstance(value, str)]
                 for key in ('install', 'remove'))


def _comparison_jobs(state):
    comparisons = defaultdict(list)
    for jid, job in _jobs(state).items():
        if job.get('kind') == 'compare' and (candidate := _inputs(job).get('candidate', {}).get('job')):
            comparisons[candidate].append((jid, job))
    for jobs in comparisons.values():
        jobs.sort(key=lambda item: item[1].get('created_at', 0))
    return comparisons


def _decisions(state):
    return {record['job']: record for record in state.get('history', ())
            if record.get('kind') == 'acceptance' and 'job' in record}


def _decision(comparisons, decisions):
    for jid, job in reversed(comparisons):
        record = decisions.get(jid) or job.get('result', {})
        if type(record.get('adopted')) is bool:
            return record
    return {}


def _score(value):
    return f'{value:.1%}' if type(value) in (int, float) else None


def _summary(state, jid, job, comparisons, decision, withdrawn):
    install, remove = _moves(job)
    status = job.get('status')
    links = []
    if status == 'completed':
        if decision.get('adopted') is True:
            status = 'adopted'
            sha = job.get('result', {}).get('sha256')
            if sha and state.get('stage') == 'frozen' and state.get('current', {}).get('sha256') == sha:
                links.append(link('delivery', 'report', pair('最终交付', 'Final delivery')))
                if (state.get('plugin_bundle') or {}).get('status') == 'ready':
                    status = 'delivered'
        elif decision.get('adopted') is False:
            status = 'rejected'
        elif jid in withdrawn:
            status = 'withdrawn'
        elif any(compare.get('status') in ('queued', 'running') for _, compare in comparisons):
            status = 'comparing'
        else:
            status = 'assembled'
    if comparisons:
        links.append(link('evaluation', comparisons[-1][0], pair('查看正式比较', 'View comparison')))
    baseline = _score(decision.get('baseline', {}).get('score'))
    candidate = _score(decision.get('candidate', {}).get('score'))
    return row(jid, ', '.join(dict.fromkeys(install + remove)) or pair('插件候选', 'Plugin candidate'),
               status=status, subtitle=pair(f'装入 {len(install)} 项 · 移除 {len(remove)} 项',
                                            f'{len(install)} installs · {len(remove)} removals'),
               at=job.get('finished_at') or job.get('started_at') or job.get('created_at'),
               tag=f'{baseline} → {candidate}' if baseline and candidate else None,
               version=decision.get('attempt'), kind='assemble', role='improve', links=links)


def _withdrawn(state):
    return {event.get('job') for event in state.get('events', ()) if event.get('kind') == 'candidate_withdrawn'}


def rows(run, state):
    comparisons, decisions, withdrawn = _comparison_jobs(state), _decisions(state), _withdrawn(state)
    for jid, job in _jobs(state).items():
        if job.get('kind') == 'assemble':
            related = comparisons.get(jid, [])
            yield _summary(state, jid, job, related, _decision(related, decisions), withdrawn)


def _assembly(run, jid, job):
    """Read the receipt bound to this job and the snapshot it committed."""
    try:
        saved = read_json(run, f'jobs/{identifier(jid)}/candidate.json')
    except (OSError, ValueError):
        return {}
    if not isinstance(saved, dict):
        return {}
    inputs = _inputs(job)
    binding = {'parent': inputs.get('current', {}).get('sha256'),
               'changes': inputs.get('changes'), 'hypothesis': inputs.get('hypothesis', '')}
    result = saved.get('result')
    sha = job.get('result', {}).get('sha256')
    if (saved.get('binding') != binding or not isinstance(result, dict)
            or not sha or result.get('sha256') != sha):
        return {}
    return result


def _parent_receipts(run, job):
    """Read only the installed-plugin metadata of the recorded parent snapshot."""
    value = _inputs(job).get('current', {}).get('path')
    if not isinstance(value, str):
        return {}
    path = Path(value)
    if path.parent != run / 'versions' or (path.name != 'baseline' and not path.name.startswith('proposal-')):
        return {}
    try:
        receipts = read_json(run, f'versions/{path.name}/{library.RECEIPT}')
    except (OSError, ValueError):
        return {}
    indexed = {}
    for receipt in receipts if isinstance(receipts, list) else []:
        try:
            name, _ = library.parse_reference(receipt['ref'])
        except (KeyError, TypeError, ValueError):
            continue
        indexed[name] = receipt
    return indexed


def _origin(record):
    return record.get('source') or {}


def _derived_from(record):
    return (_origin(record).get('derived_from') or {}).get('ref')


def _metadata(state, assembly):
    catalog = {entry['ref']: entry for entry in state.get('plugin_catalog', ())}
    return (catalog | state.get('authored_drafts', {}) | state.get('authored_plugins', {})
            | assembly.get('authored_plugins', {}))


def _predecessor(ref, removed, catalog):
    seen = {ref}
    while (ref := _derived_from(catalog.get(ref, {}))) and ref not in seen:
        if ref in removed:
            return ref
        seen.add(ref)
    return None


_ACTIONS = {
    'install': pair('装入', 'Install'),
    'add': pair('新增', 'Added'),
    'derive': pair('派生', 'Derived'),
    'modify': pair('修改', 'Modified'),
    'replace': pair('替换', 'Replaced'),
    'remove': pair('移除', 'Removed'),
}


def _changes(install, remove, parent, catalog, applied):
    """Pair replacements only when there is a recorded predecessor."""
    removed = {name: parent[name]['ref'] if name in parent else name for name in remove}
    removed_refs = set(removed.values())
    predecessors = {ref: _predecessor(ref, removed_refs, catalog) for ref in install}
    counts = Counter(predecessors.values())
    paired = set()
    for ref in install:
        name = ref.partition('@')[0]
        derived = _derived_from(catalog.get(ref, {}))
        old = removed.get(name)
        if old:
            action = 'modify'
        elif (old := predecessors[ref]) and counts[old] == 1:
            action = 'replace'
        else:
            action, old = ('derive' if derived else 'add'), None
        if old:
            paired.add(old)
        yield action if applied else 'install', old, ref, derived
    for ref in removed.values():
        if ref not in paired:
            yield 'remove', ref, None, None


_SOURCES = {
    'official': pair('官方目录', 'Official catalog'),
    'generated': pair('本次运行生成', 'Generated in this run'),
    'git': pair('Git 版本', 'Git revision'),
    'directory': pair('本地目录', 'Local directory'),
    'zip': pair('本地压缩包', 'Local archive'),
}


def _source_rows(refs, catalog):
    for ref in dict.fromkeys(refs):
        if not ref or ref not in catalog:
            continue
        metadata = catalog[ref]
        source = _origin(metadata)
        kind = 'official' if metadata.get('official') else source.get('kind')
        upstream = metadata.get('upstream') or source.get('upstream') or source
        repository = upstream.get('repository')
        if isinstance(repository, str):
            try:
                parsed = urlsplit(repository)
                if (parsed.scheme != 'https' or not parsed.hostname or parsed.username is not None
                        or parsed.password is not None or parsed.query or parsed.fragment):
                    repository = None
            except ValueError:
                repository = None
        else:
            repository = None
        commit = upstream.get('commit')
        path = upstream.get('path') if repository else upstream.get('subdir')
        yield [ref, _SOURCES.get(kind), repository,
               commit if isinstance(commit, str) and re.fullmatch(r'[a-f0-9]{40}|[a-f0-9]{64}', commit) else None,
               path if is_relative_path(path) else None, metadata.get('license')]


def _pin_files(run, receipt):
    sha = receipt.get('sha256') if receipt else None
    if not isinstance(sha, str) or not re.fullmatch(r'[a-f0-9]{64}', sha):
        return None
    try:
        content = read_bytes(run, f'plugin-pins/{sha}.zip', library.MAX_RECORD_BYTES)
        return archive.load_bytes(content, receipt).files
    except (OSError, ValueError, EOFError):
        return None


def _text(file):
    data, _ = file
    try:
        return data.decode('utf-8') if b'\x00' not in data else None
    except UnicodeDecodeError:
        return None


def _patch(path, before, after, old, new):
    first, second = _text(before), _text(after)
    if first is None or second is None:
        return ''
    # Iterate on LF so CRLF changes remain visible and the final newline is significant.
    diff = unified_diff(StringIO(first).readlines(), StringIO(second).readlines(),
                        fromfile=f'{old}/{path}' if old else '/dev/null',
                        tofile=f'{new}/{path}' if new else '/dev/null')
    return ''.join(line if line.endswith('\n') else line + '\n\\ No newline at end of file\n'
                   for line in diff)


def _path_summary(before, after, receipts):
    """Show receipt-backed installation paths when package contents are unavailable."""
    first = receipts.get(before, {}).get('files') if before else {}
    second = receipts.get(after, {}).get('files') if after else {}
    paths = sorted(set(first or {}) | set(second or {}))
    changes = []
    for path in paths:
        a, b = (first or {}).get(path), (second or {}).get(path)
        if a == b or not is_relative_path(path):
            continue
        action = ('add' if a is None else 'remove' if b is None else 'modify')
        changes.append([path, _ACTIONS[action] if first is not None and second is not None else None])
    if changes:
        return table(pair('安装文件', 'Installed files'), [pair('路径', 'Path'), pair('变更', 'Change')], changes)
    return None


def _file_blocks(run, changes, receipts, catalog):
    """Compare the registered package ZIPs without reopening the library or hashing snapshots."""
    files = {}
    for _, before, after, derived in changes:
        old = before or derived
        for ref in (old, after):
            if ref and ref not in files:
                files[ref] = _pin_files(run, receipts.get(ref) or catalog.get(ref))
        first, second = files.get(old), files.get(after)
        first = first if old else {}
        second = second if after else {}
        if first is None or second is None:
            if summary := _path_summary(before, after, receipts):
                yield summary
            yield block(pair('文件预览', 'File preview'),
                        pair(f'无法读取 {after or old} 的完整文件差异。',
                             f'The full file diff is unavailable for {after or old}.'))
            continue
        summary, patches = [], []
        for path in sorted(first.keys() | second.keys()):
            if first.get(path) == second.get(path):
                continue
            action = 'add' if path not in first else 'remove' if path not in second else 'modify'
            previous, proposed = first.get(path, (b'', False)), second.get(path, (b'', False))
            patch = _patch(path, previous, proposed, old if path in first else None,
                           after if path in second else None)
            summary.append([path, _ACTIONS[action], previous[1] if path in first else None,
                            proposed[1] if path in second else None])
            if patch:
                patches.append(block(path, patch, code=True))
        if summary:
            yield table(after or old, [pair('文件', 'File'), pair('变更', 'Change'),
                                       pair('原可执行', 'Executable before'), pair('现可执行', 'Executable after')],
                        summary)
            yield from patches


def _comparison_blocks(comparisons, decisions):
    if not comparisons:
        return
    entries = []
    statuses = {'queued': pair('等待评测', 'Queued'), 'running': pair('评测中', 'Running'),
                'paused': pair('已暂停', 'Paused'), 'failed': pair('评测失败', 'Failed'),
                'superseded': pair('已被替代', 'Superseded')}
    for jid, job in comparisons:
        decision = decisions.get(jid) or job.get('result', {})
        delta = decision.get('delta')
        adopted = decision.get('adopted')
        conclusion = statuses.get(job.get('status'))
        if adopted is True:
            conclusion = pair('已采纳', 'Adopted')
        elif adopted is False:
            conclusion = pair('未采纳', 'Rejected')
        entries.append([link('evaluation', jid, pair('正式比较', 'Validation comparison')),
                        _score(decision.get('baseline', {}).get('score')),
                        _score(decision.get('candidate', {}).get('score')),
                        f'{delta * 100:+.2f}' if type(delta) in (int, float) else None,
                        decision.get('p_value'), conclusion])
    yield table(pair('整组改动的验证结果', 'Validation results for the full change'),
                [pair('评测', 'Evaluation'), pair('原版本得分', 'Baseline score'),
                 pair('候选得分', 'Candidate score'), pair('变化（百分点）', 'Change (percentage points)'),
                 pair('p 值', 'p-value'), pair('结果', 'Outcome')], entries)


def detail(run, state, record_id):
    job = _jobs(state).get(record_id)
    if not job or job.get('kind') != 'assemble':
        return None
    comparisons, decisions = _comparison_jobs(state).get(record_id, []), _decisions(state)
    card = _summary(state, record_id, job, comparisons, _decision(comparisons, decisions), _withdrawn(state))
    blocks = []
    links = card.setdefault('links', [])
    parent_id = job.get('parent')
    parent = _jobs(state).get(parent_id, {})
    if parent.get('kind') == 'improve':
        from .assessments import training_job

        links.append(link('activity', parent_id, pair('改进任务', 'Improvement assignment')))
        if task := _inputs(parent).get('task'):
            blocks.append(block(pair('改进任务', 'Improvement assignment'), task))
        if train := training_job(state, parent):
            links.append(link('evaluation', train['id'], pair('查看训练证据', 'View training evidence')))
            categories = train.get('result', {}).get('categories', {})
            if categories:
                blocks.append(table(pair('派工依据的训练结果', 'Training results used by this assignment'),
                                    [pair('能力', 'Category'), pair('得分', 'Score')],
                                    [[name, _score(score)] for name, score in
                                     sorted(categories.items(), key=lambda item: (item[1], item[0]))]))
    if hypothesis := _inputs(job).get('hypothesis'):
        blocks.append(block(pair('改进假设', 'Improvement hypothesis'), hypothesis))
    if error := job.get('error'):
        blocks.append(block(pair('组装未完成', 'Assembly failure'), error))
    if (prior := job.get('retry_of')) and prior in _jobs(state):
        links.append(link('plugins', prior, pair('上一次组装', 'Previous assembly attempt')))

    applied = job.get('status') == 'completed'
    assembly = _assembly(run, record_id, job) if applied else {}
    install, remove = _moves(job, assembly)
    old = _parent_receipts(run, job) if remove else {}
    catalog = _metadata(state, assembly)
    changes = list(_changes(install, remove, old, catalog, applied))
    if changes:
        blocks.append(table(pair('已组装的插件变更', 'Assembled plugin changes') if applied
                            else pair('提交的插件变更', 'Submitted plugin changes'),
                            [pair('操作', 'Operation'), pair('原版本', 'Before'), pair('候选版本', 'After'),
                             pair('派生来源', 'Derived from')],
                            [[_ACTIONS[action], before, after, derived]
                             for action, before, after, derived in changes]))
        refs = [ref for _, before, after, derived in changes for ref in (before, after, derived)]
        sources = list(_source_rows(refs, catalog))
        if sources:
            blocks.append(table(pair('插件来源', 'Plugin provenance'),
                                [pair('版本', 'Version'), pair('来源', 'Source'), pair('仓库', 'Repository'),
                                 pair('提交', 'Commit'), pair('路径', 'Path'), pair('许可证', 'License')],
                                sources))
    blocks.extend(_comparison_blocks(comparisons, decisions))
    if applied:
        receipts = {receipt['ref']: receipt for receipt in (*old.values(), *assembly.get('plugins', ()))}
        blocks.extend(_file_blocks(run, changes, receipts, catalog))
    return {**card, 'blocks': blocks}
