"""Source-backed development cases and their independent review."""
from __future__ import annotations

import math
from collections import Counter
import re
from pathlib import Path

from . import scorers
from .contracts import (digest, encode, identifier, number, positive_int, protocol_task_shape, text,
                        validate_turn_scoring, verify_trial_solutions)


def assert_scoring_protocol(rows, protocol):
    """Enforce declared public scorer parameters without rewriting any question."""
    if 'task_shape' in protocol:
        shape = protocol_task_shape(protocol)
        if 'turn_scoring' not in protocol:
            _assert_task_shape(rows, shape)
    if 'turn_scoring' not in protocol:
        return
    rules = protocol['turn_scoring']
    validate_turn_scoring(rules)
    differences = Counter()
    for row in rows:
        if isinstance(row, dict) and 'case' in row:
            raise ValueError('protocol.turn_scoring applies to text QA; executable cases use their own verifier')
        turns = row.get('turns') if isinstance(row, dict) else None
        if not isinstance(turns, list) or len(turns) != len(rules):
            differences[(0, 'turn_count')] += 1
            continue
        for index, (turn, required) in enumerate(zip(turns, rules)):
            observed = turn.get('scoring') if isinstance(turn, dict) else None
            observed = observed if isinstance(observed, dict) else {}
            for key, expected in required.items():
                actual = observed.get(key)
                if type(actual) in (int, float) and type(expected) in (int, float):
                    same = math.isfinite(actual) and actual == expected
                else:
                    same = type(actual) is type(expected) and actual == expected
                if not same:
                    differences[(index + 1, key)] += 1
    if differences:
        # Field names come only from the validated public constraint schema.
        # Do not expose question IDs, answers, model-authored values or prose.
        details = ', '.join(f'turn {index} {key} ({count} records)'
                            for (index, key), count in sorted(differences.items()))
        raise ValueError('question scoring violates fixed protocol: ' + details +
                         '. Use protocol.turn_scoring; examples do not override its settings.')


def _assert_task_shape(rows, required):
    differences = Counter()
    for row in rows:
        if isinstance(row, dict) and 'case' in row:
            observed = {'task_kind': 'files', 'turn_count': 1}
        else:
            turns = row.get('turns') if isinstance(row, dict) else None
            observed = {'task_kind': 'text', 'turn_count': len(turns)} if isinstance(turns, list) and turns else {}
        for field, expected in required.items():
            if observed.get(field) != expected:
                differences[field] += 1
    if differences:
        details = ', '.join(f'{field} ({count} records)' for field, count in sorted(differences.items()))
        raise ValueError('development cases violate protocol.task_shape: ' + details)


def load_source(source, *, timeout, web_policy=None, run_root=None):
    if 'text' in source:
        content = source['text']
    elif 'path' in source:
        path = Path(source['path'])
        if not path.is_file() or path.is_symlink() or path.stat().st_nlink != 1:
            raise ValueError('source must be an ordinary owned file')
        content = None
        if path.stat().st_size <= 2 * 1024 * 1024:
            try:
                content = path.read_text(encoding='utf-8')
            except UnicodeDecodeError:
                pass
        if content is None or '\0' in content:
            if run_root is None:
                raise ValueError('file source snapshots require a workflow run directory')
            from .web_sources import ResearchSources

            archived = ResearchSources(run_root).snapshot(path)
            return {**archived, 'id': identifier(source['id']), 'title': source.get('title', archived['title'])}
    else:
        from .web_sources import load
        return load(source, timeout=timeout, policy=web_policy, run_root=run_root)
    text(content, 'source content')
    return {'id': identifier(source['id']), 'title': source.get('title', source['id']),
            'text': content, 'sha256': digest(content),
            'origin': source.get('url') or source.get('path') or 'provided text'}


def scorer_controls(cases, *, binary=False):
    if not isinstance(cases, list) or len(cases) < 2:
        raise ValueError('scorer needs positive and negative test cases')
    expected = {}
    for case in cases:
        if (not isinstance(case, dict) or set(case) != {'answer', 'score'}
                or not isinstance(case['answer'], str)):
            raise ValueError('invalid scorer test case')
        answer = case['answer']
        score = number(case['score'], 'test score', maximum=1)
        if answer in expected and expected[answer] != score:
            raise ValueError('the same scorer test answer cannot have conflicting expected scores')
        expected[answer] = score
    scores = set(expected.values())
    if binary and scores != {0, 1}:
        raise ValueError('exact and numeric scorer tests must include both a correct and an incorrect answer')
    if len(scores) < 2:
        raise ValueError('scorer cases must cover different outcomes')
    return cases


def scoring(rule, *, scorer_catalog=None):
    if not isinstance(rule, dict):
        raise ValueError('scoring rule must be an object')
    kind = rule.get('kind')
    shared = kind == 'command' and 'scorer' in rule
    fields = {'exact': {'kind', 'answers', 'case_sensitive'},
              'numeric': {'kind', 'value', 'absolute_tolerance', 'relative_tolerance'},
              'rubric': {'kind', 'reference', 'criteria'},
              'command': {'kind', 'scorer', 'params'} if shared else {'kind', 'code'} | (rule.keys() & {'cases'})}
    if kind not in fields or set(rule) != fields[kind]:
        raise ValueError('unsupported or incomplete scoring rule')
    if kind == 'exact':
        if not isinstance(rule['answers'], list) or not rule['answers']:
            raise ValueError('exact scoring needs answer alternatives')
        for index, answer in enumerate(rule['answers']):
            if not isinstance(answer, str) or not answer.strip():
                raise ValueError(f'exact scorer answers[{index}] must be a nonempty string; '
                                 f'got {type(answer).__name__}. answers is a flat list, not a list of answer lists.')
        if type(rule['case_sensitive']) is not bool:
            raise ValueError('case_sensitive must be boolean')
    elif kind == 'numeric':
        number(rule['value'], 'expected value', minimum=-float('inf'))
        for key in ('absolute_tolerance', 'relative_tolerance'):
            number(rule[key], key)
    elif kind == 'rubric':
        text(rule['reference'], 'reference')
        if not isinstance(rule['criteria'], list) or not rule['criteria']:
            raise ValueError('rubric needs criteria')
        for criterion in rule['criteria']:
            if isinstance(criterion, str):
                text(criterion, 'criterion')
            else:
                if not isinstance(criterion, dict) or set(criterion) != {'kind', 'requirement', 'equivalents'}:
                    raise ValueError('structured criterion needs kind, requirement and equivalents')
                if criterion['kind'] not in ('content', 'absence'):
                    raise ValueError('criterion kind must be content or absence')
                text(criterion['requirement'], 'criterion requirement')
                if not isinstance(criterion['equivalents'], list):
                    raise ValueError('criterion equivalents must be a list')
                for equivalent in criterion['equivalents']:
                    text(equivalent, 'acceptable equivalent')
    elif shared:
        scorer_id = identifier(rule['scorer'])
        if not isinstance(rule['params'], dict):
            raise ValueError('shared text scorer params must be a JSON object')
        encode(rule['params'])
        if scorer_catalog is not None:
            scorers.code(scorer_catalog, scorer_id, 'text')
    else:
        text(rule['code'], 'scorer code')
        compile(rule['code'], '<authored-scorer>', 'exec')
        if 'cases' in rule:
            scorer_controls(rule['cases'])
    return rule


def questions(rows, *, sources=None, scorer_catalog=None):
    if not isinstance(rows, list) or not rows:
        raise ValueError('questions must be a nonempty list of development cases')
    ids = set()
    for row in rows:
        common = {'id', 'family', 'category', 'sources', 'evidence'}
        if (not isinstance(row, dict) or not common <= row.keys()
                or set(row) - common - {'source_locations'} not in ({'turns'}, {'case'})):
            raise ValueError('development row needs id, family, category, sources, evidence and either turns or case')
        qid = identifier(row['id'])
        if qid in ids:
            raise ValueError('duplicate question id')
        ids.add(qid)
        identifier(row['family'])
        text(row['category'], 'category')
        text(row['evidence'], 'evidence')
        if not isinstance(row['sources'], list):
            raise ValueError('question sources must be a list')
        for source in row['sources']:
            identifier(source)
            if sources is not None and source not in sources:
                raise ValueError('question cites an unknown source')
        locations = row.get('source_locations', {})
        if not isinstance(locations, dict) or set(locations) - set(row['sources']):
            raise ValueError('source_locations must reference cited source IDs')
        for selectors in locations.values():
            if not isinstance(selectors, list) or not selectors:
                raise ValueError('source_locations needs a nonempty list for each source')
            for selector in selectors:
                if not isinstance(selector, dict) or 'locator' not in selector or \
                        set(selector) - {'locator', 'offset', 'length', 'quote'}:
                    raise ValueError('source location needs a locator and optional offset and length')
                text(selector['locator'], 'source locator')
                if 'quote' in selector:
                    if set(selector) != {'locator', 'quote'}:
                        raise ValueError('a source quote cannot include an offset or length')
                    text(selector['quote'], 'source quote')
                    continue
                offset = selector.get('offset', 0)
                if type(offset) is not int or offset < 0:
                    raise ValueError('source location offset must be a nonnegative integer')
                if 'length' in selector:
                    positive_int(selector['length'], 'source location length')
        if 'case' in row:
            validate_case(row, sources=sources, scorer_catalog=scorer_catalog)
            continue
        if not isinstance(row['turns'], list) or not row['turns']:
            raise ValueError('question needs at least one turn')
        for turn in row['turns']:
            if set(turn) != {'prompt', 'scoring'}:
                raise ValueError('turn needs prompt and private scoring')
            text(turn['prompt'], 'prompt')
            scoring(turn['scoring'], scorer_catalog=scorer_catalog)
    return rows


def validate_case(row, *, sources=None, scorer_catalog=None):
    spec = row['case']
    if not isinstance(spec, dict):
        raise ValueError('case must be an object')
    if spec.get('kind') != 'files':
        raise ValueError('unsupported executable case kind')
    from . import case_files

    case_files.validate(spec, sources=sources, scorer_catalog=scorer_catalog)
    if set(item['source'] for item in spec['inputs']) - set(row['sources']):
        raise ValueError('file case inputs must cite their source IDs in sources')


def public_case(spec):
    return {key: value for key, value in spec.items() if key != 'verifier'}


def public_question(row):
    public = {key: row[key] for key in ('id', 'category')}
    if 'case' in row:
        return {**public, 'case': public_case(row['case'])}
    return {**public, 'turns': [{'prompt': turn['prompt']} for turn in row['turns']]}


REVIEW_OUTCOMES = {'pass': ('pass', 'none')} | {
    verdict + ':' + issue: (verdict, issue)
    for verdict in ('reject', 'uncertain')
    for issue in ('reference_error', 'ambiguous', 'unsupported',
                  'scorer_error', 'protocol_mismatch', 'unspecified')}


def normalize_reviews(reply):
    """Expand the reviewer's single chosen outcome, never infer or repair a verdict."""
    if not isinstance(reply, dict) or not isinstance(reply.get('reviews'), list):
        raise ValueError('verifier reply must contain a reviews list')
    return {**reply, 'reviews': [_normalize_review(review) for review in reply['reviews']]}


def _normalize_review(review):
    if not isinstance(review, dict) or 'outcome' not in review:
        return review
    if 'verdict' in review or 'issue' in review:
        raise ValueError('review must choose one outcome, not competing verdict/issue fields')
    outcome = review['outcome']
    if not isinstance(outcome, str) or outcome not in REVIEW_OUTCOMES:
        raise ValueError('invalid review outcome; choose a documented pass or problem outcome')
    verdict, issue = REVIEW_OUTCOMES[outcome]
    return {k: v for k, v in review.items() if k != 'outcome'} | {'verdict': verdict, 'issue': issue}


def review_result(rows, reply, *, retain_ids=frozenset(), require_controls=False):
    reply = normalize_reviews(reply)
    reviews = reply.get('reviews')
    if not isinstance(reviews, list) or len(reviews) != len(rows):
        received = len(reviews) if isinstance(reviews, list) else 0
        raise ValueError(f'verifier must review every assigned question: expected {len(rows)} reviews, '
                         f'received {received}; return the full current batch, not a sample. '
                         'The questions are already prepared; repair this reply without re-importing data.')
    if any(not isinstance(item, dict) or not isinstance(item.get('id'), str) for item in reviews):
        raise ValueError('verifier reviews must be objects with question ids')
    indexed = {item.get('id'): item for item in reviews}
    assigned = {row['id'] for row in rows}
    if len(indexed) != len(rows) or set(indexed) != assigned:
        raise ValueError('verifier returned missing or duplicate question ids: '
                         f'{len(assigned - set(indexed))} assigned ids missing, '
                         f'{len(set(indexed) - assigned)} unassigned ids, '
                         f'{len(reviews) - len(indexed)} repeated entries in the verifier reply. '
                         'Copy every assigned questions[].id exactly once, not an incident id '
                         'inside the question. The current batch is already prepared; '
                         'repair this review reply without re-importing data.')
    accepted = []
    for row in rows:
        checked = _reviewed_row(row, indexed[row['id']], retain=row['id'] in retain_ids,
                                require_controls=require_controls)
        if checked is not None:
            accepted.append(checked)
    return accepted


def _assigned_reply_items(rows, submitted):
    assigned = {row['id'] for row in rows}
    indexed, duplicates = {}, set()
    for item in submitted:
        sid = item.get('id') if isinstance(item, dict) else None
        if isinstance(sid, str) and sid in assigned:
            if sid in indexed:
                duplicates.add(sid)
            indexed[sid] = item
    return indexed, duplicates


def planned_trial_solutions(questions, reply):
    """Validate independent solutions individually without changing their opaque IDs."""
    submitted = reply.get('solutions') if isinstance(reply, dict) and set(reply) == {'solutions'} else None
    if not isinstance(submitted, list) or not submitted:
        raise ValueError('independent trial reply must contain a nonempty solutions list')
    indexed, duplicates = _assigned_reply_items(questions, submitted)
    if not indexed:
        raise ValueError('none of the independent trial IDs match an assigned question')
    valid, issues = [], {}
    for question in questions:
        qid = question['id']
        if qid not in indexed:
            continue
        if qid in duplicates:
            issues[qid] = 'a question can have only one independent solution'
            continue
        try:
            valid.extend(verify_trial_solutions({'solutions': [indexed[qid]]}, [question]))
        except ValueError as exc:
            issues[qid] = str(exc)
    return valid, issues


def planned_reviews(rows, reply, *, family_purposes=None, purpose_by_id=None, require_family=False,
                    difficulty_scenario_ids=frozenset()):
    """Return normalized reviews, approved rows and local contract errors keyed by scenario ID."""
    submitted = reply.get('reviews') if isinstance(reply, dict) else None
    if not isinstance(submitted, list) or not submitted:
        raise ValueError('verifier reply must contain a nonempty reviews list')
    indexed, duplicates = _assigned_reply_items(rows, submitted)
    if not indexed:
        raise ValueError('none of the verifier review IDs match an assigned scenario')
    if require_family and (family_purposes is None or purpose_by_id is None):
        raise ValueError('family confirmation requires the active plan families and partitions')

    reviews, approved, issues = {}, {}, {}
    for row in rows:
        sid = row['id']
        if sid not in indexed:
            continue
        if sid in duplicates:
            issues[sid] = 'a scenario can have only one review'
            continue
        try:
            review = _normalize_review(indexed[sid])
            if 'issue' not in review:
                raise ValueError('every question review must include an outcome or explicit issue')
            if 'next_step' in review and (review.get('verdict') != 'uncertain' or review['next_step'] != 'recheck'):
                raise ValueError('next_step may be recheck only for an uncertain review')
            checked = _reviewed_row(row, review, require_controls=True,
                                    allow_scenario=sid in difficulty_scenario_ids)
            if checked is not None and (require_family or (family_purposes is not None and 'family' in review)):
                family = review.get('family')
                if not isinstance(family, str) or family not in family_purposes:
                    raise ValueError('passed review needs a family from the active plan')
                if family_purposes[family] != purpose_by_id.get(sid):
                    raise ValueError('confirmed family must stay within its training or validation partition')
                checked = {**checked, 'family': family}
        except ValueError as exc:
            issues[sid] = str(exc)
            continue
        except (TypeError, AttributeError, KeyError):
            issues[sid] = 'question review contains an invalid field'
            continue
        reviews[sid] = review
        if checked is not None:
            approved[sid] = checked
    return reviews, approved, issues


def _reviewed_row(row, review, *, retain=False, require_controls=False, allow_scenario=False):
    if review.get('verdict') not in ('pass', 'reject', 'uncertain'):
        raise ValueError('invalid question review verdict')
    issue = review.get('issue', 'none' if review['verdict'] == 'pass' else 'unspecified')
    subject = review.get('subject', 'unspecified')
    if subject == 'scenario' and allow_scenario:
        if review['verdict'] != 'reject' or issue != 'protocol_mismatch':
            raise ValueError('a scenario design objection requires reject:protocol_mismatch')
        if review.get('scenario_issue') not in ('too_easy', 'too_hard', 'out_of_scope'):
            raise ValueError('scenario_issue must be too_easy, too_hard or out_of_scope')
    elif subject not in {'question', 'reference', 'conversion', 'scorer', 'independent_solution', 'unspecified'}:
        subjects = 'question, reference, conversion, scorer, independent_solution, unspecified'
        if allow_scenario:
            subjects += ', scenario'
        raise ValueError('invalid question review subject; choose exactly one of ' + subjects)
    elif 'scenario_issue' in review:
        raise ValueError('scenario_issue is only valid for a scenario design objection')
    allowed_issues = {'none', 'reference_error', 'ambiguous', 'unsupported',
                      'scorer_error', 'protocol_mismatch', 'unspecified'}
    if issue not in allowed_issues:
        raise ValueError('invalid question review issue')
    if (review['verdict'] == 'pass') != (issue == 'none'):
        raise ValueError('question review verdict/issue conflict: pass requires none; '
                         'reject/uncertain require a problem code. Correct this review, '
                         'not the original question or reference.')
    text(review.get('reason'), 'review reason')
    if review['verdict'] != 'pass' and not retain:
        return None
    if 'case' in row:
        return reviewed_case(row, review)
    turns = []
    for index, turn in enumerate(row['turns']):
        rule = turn['scoring']
        kind = rule['kind']
        inline = kind == 'command' and 'code' in rule
        if inline or (require_controls and kind in ('exact', 'numeric', 'command')):
            controls = review.get('scorer_tests', {})
            if not isinstance(controls, dict):
                raise ValueError('scorer_tests must map turn indexes to test cases')
            scorer_controls(controls.get(str(index)), binary=kind in ('exact', 'numeric'))
        if kind == 'rubric':
            from .grading import validate_cases
            validate_cases(review.get('rubric_tests', {}).get(str(index)), rule['criteria'],
                           previous_turns=index)
        turns.append({**turn, 'scoring': rule})
    return {**row, 'turns': turns}


def reviewed_case(row, review):
    from . import case_files

    spec = row['case']
    if 'file_reference' not in review:
        raise ValueError('file case approval needs an independent file_reference')
    # A reference may be null for cases checked purely from their artifacts.
    encode(review['file_reference'])
    spec = {**spec, 'verifier': {**spec['verifier'], 'reference': review['file_reference']}}
    case_files.validate_controls(spec, review.get('file_tests'))
    return {**row, 'case': spec}
