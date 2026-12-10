"""Resolve the evidence locations in generated development questions."""
from __future__ import annotations

from .contracts import text
from .web_sources import ResearchSources


def related_sources(source_ids, sources):
    """Yield cited source IDs and the known ancestors of any derived artifact."""
    pending = list(source_ids)
    pending.reverse()
    seen = set()
    while pending:
        source_id = pending.pop()
        if source_id in seen or source_id not in sources:
            continue
        seen.add(source_id)
        yield source_id
        pending.extend(reversed(sources[source_id].get('provenance', {}).get('source_ids', ())))


def _inline_excerpt(source_id, content, locator, offset, length):
    if locator != 'content':
        raise ValueError(f'question source {source_id} needs locator content')
    end = len(content) if length is None else offset + length
    if offset >= len(content) or end > len(content):
        raise ValueError(f'question source location is outside the text of {source_id}')
    return {'locator': locator, 'offset': offset, 'text': content[offset:end],
            'next_offset': end if end < len(content) else None}


def _quoted_excerpt(source_id, source, locator, quote, archive):
    if artifact := source.get('artifact'):
        start, size = archive.locate_quote(artifact['id'], locator, quote)
    else:
        if locator != 'content':
            raise ValueError(f'question source {source_id} needs locator content')
        content = text(source.get('text'), f'question source {source_id} content')
        start, size = content.find(quote), len(content)
        if start < 0:
            raise ValueError(f'quoted passage was not found in {source_id}; use the exact source text')
        if content.find(quote, start + 1) >= 0:
            raise ValueError(f'quoted passage appears more than once in {source_id}; use a longer quote or an offset')
    end = start + len(quote)
    return {'locator': locator, 'offset': start, 'text': quote,
            'next_offset': end if end < size else None}


def excerpts(rows, sources, *, run_root, goal, cache=None):
    """Check citations and return the text excerpts for the current review."""
    archive = ResearchSources(run_root)
    cache = {} if cache is None else cache
    checked_originals = cache.setdefault('originals', set())
    sections = cache.setdefault('sections', {})
    resolved, seen = {}, set()
    for row in rows:
        locations = row.get('source_locations', {})
        inputs = {item['source'] for item in row.get('case', {}).get('inputs', [])}
        for source_id in row['sources']:
            source = sources[source_id]
            citations = locations.get(source_id, [])
            artifact = source.get('artifact')
            if artifact is not None:
                artifact_id = artifact['id']
                if artifact_id not in checked_originals:
                    with archive.original(artifact_id).open('rb'):
                        pass
                    checked_originals.add(artifact_id)
                if artifact['kind'] == 'file':
                    if not citations and source_id not in inputs:
                        raise ValueError(f'question needs source_locations for artifact {source_id}')
                    if any('quote' in location for location in citations):
                        raise ValueError(f'question source {source_id} needs a locator in the original file')
                    # File locations are checked by the reviewer using the original.
                    continue
                if 'web' not in source and 'text' not in source:
                    # Local text files can still be cited by structured data coordinates
                    # such as a CSV row range or used directly as task inputs.
                    readable = [location for location in citations
                                if location['locator'] == 'content' or len(location) > 1]
                    if not readable and (citations or source_id in inputs):
                        continue
                    citations = readable

            from_goal = source.get('text_from') == 'goal'
            if not citations and (from_goal or not source.get('text')):
                raise ValueError(f'question needs source_locations for {source_id}')
            for location in citations:
                locator = location['locator']
                offset, length = location.get('offset', 0), location.get('length')
                if from_goal:
                    if locator != 'goal':
                        raise ValueError(f'question source {source_id} needs locator goal')
                    quote = text(location.get('quote'), 'question task brief quote')
                elif 'quote' in location:
                    quote = text(location['quote'], 'question source quote')
                elif length is None and 'text' not in source:
                    raise ValueError(f'question source location needs an excerpt length for {source_id}')
                else:
                    quote = None
                key = (source_id, locator, offset, length) if quote is None else (source_id, locator, quote)
                if key in seen:
                    continue
                if key not in sections:
                    if from_goal:
                        start = goal.find(quote)
                        if start < 0:
                            raise ValueError('question task brief quote is not present in the user goal')
                        end = start + len(quote)
                        section = {'locator': locator, 'offset': start, 'text': quote,
                                   'next_offset': end if end < len(goal) else None}
                    elif quote is not None:
                        section = _quoted_excerpt(source_id, source, locator, quote, archive)
                    elif artifact is not None:
                        section = archive.read_section(artifact['id'], locator, offset=offset, length=length)
                        section = {key: section[key] for key in ('locator', 'offset', 'text', 'next_offset')}
                    else:
                        section = _inline_excerpt(source_id, source['text'], locator, offset, length)
                    if not section['text'].strip():
                        raise ValueError(f'question source location has no text for {source_id}')
                    sections[key] = {**section, 'requested_length': length if quote is None else len(quote)}
                resolved.setdefault(source_id, []).append(sections[key])
                seen.add(key)
    return resolved
