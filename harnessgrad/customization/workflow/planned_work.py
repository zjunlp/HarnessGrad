"""Checkpoint and schedule the unpublished work for a scenario plan."""


def pending(scenarios, work):
    return [item for item in scenarios if 'approved' not in work.get(item['id'], {})]


def next_batch(scenarios, work, *, size, batches=None):
    unfinished = pending(scenarios, work)
    ready = [item for item in unfinished
             if not work.get(item['id'], {}).get('stalled')
             and not work.get(item['id'], {}).get('deferred')
             and not work.get(item['id'], {}).get('needs_decision')
             and not work.get(item['id'], {}).get('review_blocker')
             and 'draft' not in work.get(item['id'], {})
             and work.get(item['id'], {}).get('repair', {}).get('phase') != 'sources']
    if batches is None:
        return ready[:size]
    by_id = {item['id']: item for item in ready}
    for group in batches:
        if assigned := [by_id[sid] for sid in group if sid in by_id]:
            return assigned[:size]
    return []


def content(row):
    return {key: value for key, value in row.items() if key not in ('id', 'family', 'category')}


def reject(record, *, phase, error, signature, previous=None):
    """Keep a rejected submission and describe exact repeats for the planner."""
    record.pop('approved', None)
    record.pop('draft', None)
    record.pop('excerpts', None)
    if not isinstance(previous, dict):
        previous = record.get('repair', {}).get('previous_draft')
    record['repair'] = {'phase': phase, 'error': error,
                        **({'previous_draft': previous} if previous is not None else {})}
    key = [phase, signature]
    issues = record.setdefault('issues', [])
    if key not in issues:
        issues.append(key)
    else:
        record['repair']['same_submission_seen'] = True
