"""Program-owned progress, closure identity and development execution controls."""
from . import data_plan
from .contracts import digest, number, text, validate_main_decision

ROLES = ('main', 'plan_data', 'build', 'verify', 'analyze', 'improve',
         'review_finish', 'helper', 'map_import', 'review_mapping')


def repair_diagnostics(role, error):
    """Project private review failures into fixed, non-question-bearing guidance."""
    if role not in ('verify', 'review_finish'):
        return None
    rules = (
        ('invalid review outcome', 'invalid_review_outcome', 'Choose one documented review outcome; reject:none is not an outcome.'),
        ('review must choose one outcome', 'competing_review_fields', 'Return one outcome field instead of separate verdict and issue fields.'),
        ('question review verdict/issue conflict', 'verdict_issue_conflict',
         'The review verdict and issue disagree. The verifier must reconsider its review: pass uses none; '
         'reject/uncertain name a problem. The reviewer can now choose ONE outcome, such as pass or '
         'reject:reference_error, which the program expands into consistent fields. '
         'Correcting review fields never authorizes changing original records.'),
        ('every question review must include issue', 'missing_issue', 'Each review needs an explicit issue field.'),
        ('invalid question review issue', 'invalid_issue', 'Use only the documented review issue codes.'),
        ('verifier must review every assigned question', 'incomplete_review_batch',
         'Return the complete assigned review batch; retain already reviewed batches.'),
        ('verifier returned missing or duplicate question ids', 'invalid_review_coverage',
         'Cover every assigned question exactly once within the existing batch.'),
        ('finish rejection needs an available justified continuation action', 'unsupported_finish_rejection',
         'A rejected finish needs an available justified continuation; missing evidence requires uncertainty.'),
        ('cannot approve finishing with an available justified alternative', 'conflicting_finish_approval',
         'Approval conflicts with an available continuation; reassess the review rather than forcing approval.'),
    )
    for prefix, code, guidance in rules:
        if error.startswith(prefix):
            return {'role': role, 'contract_error': code, 'guidance': guidance,
                    'scope': 'This role job failed local repair. This does not by itself prove the workflow is unrecoverable.',
                    'recovery': 'Use allowed_actions. An allowed retry can return the last invalid reply to the SAME reviewer '
                                'with a concrete correction objective; no original records are rewritten.'}
    return {'role': role, 'contract_error': 'invalid_review_reply',
            'guidance': 'The reviewer has a structural or evidence contract error. Detailed private feedback returns only to that role.',
            'scope': 'Local repair failure; consult allowed_actions for permitted recovery.'}


def invalid_review_control(reply):
    """Identity of a contradiction, independent of reasons, ordering and valid rows."""
    if isinstance(reply, dict) and isinstance(reply.get('reviews'), list):
        conflicts = [r for r in reply['reviews'] if isinstance(r, dict)
                     and 'verdict' in r and 'issue' in r
                     and ((r['verdict'] == 'pass') != (r['issue'] == 'none'))]
        if conflicts:
            return digest(sorted((str(r.get('id')), str(r['verdict']), str(r['issue'])) for r in conflicts))
    def structural(value):
        if isinstance(value, dict):
            return {k: structural(v) for k, v in value.items()
                    if k not in ('reason', 'summary', 'hypothesis', 'suggestion', 'problem', 'confidence')}
        if isinstance(value, list):
            return [structural(v) for v in value]
        return value
    return digest(structural(reply))


def repeated_review_recovery(request, result, implementation):
    """An actual corrective retry repeated the supplied invalid control unchanged."""
    payload = request.get('payload', {})
    if (payload.get('implementation_sha256') != implementation
            or payload.get('role') not in ('verify', 'review_finish')
            or not result.get('diagnostics', {}).get('failure', '').startswith('repeated_invalid')):
        return False
    prior = payload.get('context', {}).get('contract_repair', {}).get('previous_reply')
    output = result.get('output', {})
    repairs = output.get('contract_repairs', output.get('decision_repairs', []))
    return bool(prior and repairs and invalid_review_control(prior) == invalid_review_control(repairs[-1]['reply']))


def _published_data_key(state):
    dataset = state['dataset']
    if any(dataset.values()):
        for event in reversed(state['events']):
            if event['kind'] in ('imports_published', 'data_published') and event.get('sha256'):
                return event['sha256']
    return digest(dataset)


def _scored_receipts(measurements):
    for task_id, trials in sorted(measurements.items()):
        for index, trial in enumerate(trials):
            if trial.get('status') == 'scored':
                yield task_id, index, trial.get('identity') or '', trial['score']


def closure_key(state):
    """Identify the measured evidence available to an independent finish review."""
    comparisons = {
        (item['parent'], item['candidate'], (item['validation_version'] or {}).get('sha256') or '')
        for item in _comparisons(state)
    }
    diagnostics = {
        receipt for item in state['history'] if item['kind'] == 'diagnostic'
        for receipt in _scored_receipts(item.get('measurements', {})) if receipt[2]
    }
    sources = sorted((source['id'], source.get('sha256') or (source.get('artifact') or {}).get('sha256')
                      or digest(source)) for source in state['sources'])
    return digest({'current': state['current']['sha256'], 'config': state['config_sha256'],
                   'dataset': _published_data_key(state),
                   'validation_version': (state.get('validation_version') or {}).get('sha256'),
                   'train': list(_scored_receipts(state['train_measurements'])),
                   'validation': list(_scored_receipts(state['validation_measurements'])),
                   'sources': sources, 'comparisons': sorted(comparisons), 'diagnostics': sorted(diagnostics)})


def response_key(response):
    if response is None:
        return 'initial'
    return digest({'evidence_ids': sorted(set(response['evidence_ids'])), 'issue': response['issue']})


def _validate_plan_revision(decision, context):
    fields = {'action', 'objective', 'reason', 'confidence', 'plan_revision'}
    if set(decision) != fields:
        raise ValueError('revise_plan requires action, objective, reason, confidence and plan_revision')
    draft = context.get('draft_plan')
    if not isinstance(draft, dict) or 'plan' not in draft:
        raise ValueError('revise_plan needs an unpublished scenario plan')
    current = draft['plan']
    revised = data_plan.revise(current, decision['plan_revision'], draft.get('constraints', {}),
                               acceptance=draft.get('acceptance'), protocol=context.get('protocol'),
                               reviewed_families=draft.get('reviewed_families'), goal=context.get('goal'))
    kept = set(decision['plan_revision']['keep_scenarios'])
    if (context.get('difficulty_calibration') or {}).get('status') == 'measured':
        written = set(draft.get('approved_scenarios', ())) | set(draft.get('drafted_scenarios', ()))
        if not written <= kept:
            raise ValueError('a difficulty trial revision must retain approved and drafted scenarios')
    blocked = {row['id'] for row in (context.get('quality_recovery') or {}).get('scenarios', ())
               if row.get('subject') == 'scenario'}
    if blocked and blocked <= kept:
        raise ValueError('revise_plan must replace at least one blocked scenario')

    def coverage(plan):
        return {(' '.join(item['capability'].casefold().split()),
                 ' '.join(item['description'].casefold().split()), item['purpose'],
                 item.get('task_kind', 'text'), item.get('turn_count', 1), item.get('family'),
                 ' '.join(item.get('difficulty', {}).get('required_work', '').casefold().split()))
                for item in plan['scenarios']}

    if coverage(revised) == coverage(current) and revised.get('task_shape') == current.get('task_shape'):
        raise ValueError('plan revision must change scenario coverage or inferred task shape')
    return revised


def _validate_reschedule(decision, context):
    fields = {'action', 'reason', 'objective', 'confidence', 'scenario_batches'}
    if set(decision) != fields:
        raise ValueError('reschedule requires action, reason, objective, confidence and scenario_batches')
    draft = context.get('draft_plan') or {}
    available = draft.get('pending_scenario_ids') or []
    stalled = draft.get('verify_stalled_scenarios') or draft.get('stalled_scenarios')
    batches = decision['scenario_batches']
    if (not available or not isinstance(batches, list) or not batches or
            any(not isinstance(group, list) or not group or
                any(not isinstance(sid, str) for sid in group) for group in batches)):
        raise ValueError('scenario_batches must contain nonempty lists of pending scenario IDs')
    selected = [sid for group in batches for sid in group]
    if len(selected) != len(available) or set(selected) != set(available):
        raise ValueError('scenario_batches must assign each pending scenario exactly once')
    if (limit := draft.get('constraints', {}).get('batch_size')) is not None:
        if any(len(group) > limit for group in batches):
            raise ValueError('scenario_batches exceed the configured batch_size')
    if batches == draft.get('pending_batches') and not (
            draft.get('deferred_scenarios') or stalled or draft.get('drafts_awaiting_decision')):
        raise ValueError('reschedule must change the pending batch order or assignments')
    return batches


def _validate_recovery_scope(decision, *, field, available, limit=None):
    action = decision['action']
    if set(decision) != {'action', 'reason', 'objective', 'confidence', field}:
        raise ValueError(f'{action} requires action, reason, objective, confidence and {field}')
    selected = decision[field]
    if (not isinstance(selected, list) or not selected
            or any(not isinstance(item, str) for item in selected)
            or len(selected) != len(set(selected)) or set(selected) - set(available)):
        raise ValueError(f'{field} must select a nonempty subset of the available recovery IDs without duplicates')
    if limit is not None and len(selected) > limit:
        raise ValueError(f'{action} exceeds the configured batch_size')


def validate_plan(decision, context):
    validate_main_decision(decision, allowed_actions=context['allowed_actions'],
                           training_ids=context.get('training_ids', []))
    action = decision['action']
    for field, owner in (('finish_response', 'finish'), ('finish_basis', 'finish'),
                         ('role_timeouts', 'adjust_execution'), ('plan_revision', 'revise_plan')):
        if field in decision and action != owner:
            raise ValueError(field + ' is only valid for ' + owner)
    if action == 'revise_plan':
        return _validate_plan_revision(decision, context)
    if action == 'reschedule':
        return _validate_reschedule(decision, context)
    calibration = context.get('difficulty_calibration', {})
    if action == 'calibrate_difficulty':
        return _validate_recovery_scope(decision, field='scenario_ids',
                                        available=(item['id'] for item in calibration.get('scenarios', ())))
    if action == 'continue_construction' or (action == 'retry' and calibration.get('status') == 'failed'):
        fields = {'action', 'reason', 'objective', 'confidence'}
        if action == 'retry' and context.get('retry_job_id'):
            fields.add('job_id')
            if decision.get('job_id') != context['retry_job_id']:
                raise ValueError('retry job_id must identify the current failed difficulty trial')
        if set(decision) != fields:
            raise ValueError(f'{action} only accepts its listed decision fields')
        return
    if action == 'retry_references':
        return _validate_recovery_scope(decision, field='source_ids',
                                        available=context.get('reference_recovery', {}).get('source_ids', ()))
    if action == 'research_scenarios':
        recovery = context.get('research_recovery', {})
        return _validate_recovery_scope(decision, field='scenario_ids',
                                        available=recovery.get('scenario_ids', ()), limit=recovery.get('batch_size'))
    if action in ('repair_scenarios', 'recheck_scenarios'):
        recovery = context.get('quality_recovery', {})
        if action == 'repair_scenarios' and not recovery.get('can_redraft'):
            raise ValueError('repair_scenarios can only redraft generated scenarios')
        available = (row['id'] for row in recovery.get('scenarios', ()) if row.get('subject') != 'scenario')
        return _validate_recovery_scope(decision, field='scenario_ids', available=available)
    if action == 'retry' and 'task_ids' in decision:
        if context.get('retry_role') not in ('analyze', 'improve', 'helper'):
            raise ValueError('retry scope only applies to training-side analyze/improve/helper jobs')
    if 'job_id' in decision and (not isinstance(decision['job_id'], str) or
                                 decision['job_id'] != context.get('retry_job_id')):
        raise ValueError('retry job_id must identify the current failed job')
    recovery = context.get('build_reply_recovery') or {}
    available = recovery.get('scenario_ids')
    if action == 'defer_batch':
        if not available:
            raise ValueError('defer_batch requires a failed planned construction assignment')
        if set(decision) - {'action', 'reason', 'confidence', 'objective', 'scenario_ids'}:
            raise ValueError('defer_batch accepts only its decision fields and optional scenario_ids')
    if action == 'retry' and available and 'count' in decision:
        raise ValueError('Use scenario_ids to choose the construction retry scope.')
    selected = decision.get('scenario_ids')
    if 'scenario_ids' in decision:
        if not available:
            raise ValueError('scenario_ids requires recovery from a failed planned Build reply')
        if (not isinstance(selected, list) or not selected or any(not isinstance(i, str) for i in selected)
                or len(set(selected)) != len(selected) or set(selected) - set(available)):
            raise ValueError('scenario_ids must select a nonempty subset of the failed batch without duplicates')
    if action == 'retry' and recovery.get('dispatch_from_plan'):
        limit = context['draft_plan']['constraints'].get('batch_size')
        if limit is not None and len(selected or available) > limit:
            raise ValueError('The recovery assignment exceeds the configured batch_size.')
    if (action == 'defer_batch' and (runnable := recovery.get('defer_keep_runnable_scenario_ids'))
            and not set(runnable).difference(selected or available)):
        raise ValueError('Choose scenario_ids that leave at least one listed runnable scenario in this batch.')
    if action == 'finish':
        gate = context.get('closure_gate', {})
        response = decision.get('finish_response')
        if gate.get('previous') and response is None:
            raise ValueError('unchanged closure evidence: respond to the previous review with finish_response, '
                             'perform justified work, or end incomplete; another finish request is not progress')
        if response is not None:
            if not isinstance(response, dict) or set(response) != {'review_job', 'issue', 'evidence_ids', 'reason'}:
                raise ValueError('finish_response needs review_job, issue, evidence_ids and reason')
            if response['review_job'] not in gate.get('review_jobs', []):
                raise ValueError('finish_response must address a recorded review for the current evidence')
            if response['issue'] not in ('incorrect_fact', 'misapplied_scope', 'verdict_conflict', 'missing_evidence'):
                raise ValueError('invalid finish_response issue')
            text(response['reason'], 'finish_response reason')
            ids = response['evidence_ids']
            if not isinstance(ids, list) or not ids or any(not isinstance(x, str) or x not in gate.get('fact_ids', []) for x in ids):
                raise ValueError('finish_response must cite supplied program fact IDs')
        if response_key(response) in gate.get('used_responses', []):
            raise ValueError('unchanged closure evidence: this correction was already assessed; rewording is not new evidence')
        basis = decision.get('finish_basis')
        if basis is not None and basis not in context.get('finish_basis_options', []):
            raise ValueError('finish_basis contradicts program completion/reachability facts')
    if action == 'adjust_execution':
        changes = decision.get('role_timeouts')
        if not isinstance(changes, dict) or not changes or set(changes) - set(ROLES):
            raise ValueError('role_timeouts must select development roles; actor/judge/scoring cannot change')
        existing = context['execution_policy']['role_timeouts']
        default = context['execution_policy']['initial_request_timeout_s']
        for role, value in changes.items():
            number(value, 'role timeout', minimum=0)
            if value <= 0:
                raise ValueError('role timeout must be positive')
        if all(existing.get(role, default) == value for role, value in changes.items()):
            raise ValueError('execution adjustment makes no change')


def _comparisons(state):
    # Older acceptance events kept the version only in the measured history.
    recorded_versions = {item['attempt']: item.get('validation_version') for item in state['history']
                         if item['kind'] == 'acceptance'}
    return [{'attempt': event['attempt'], 'parent': event['parent'], 'candidate': event['candidate'],
             'validation_version': event.get('validation_version', recorded_versions.get(event['attempt'])),
             'adopted': event['decision']['adopted'], 'reason': event['decision']['reason'],
             'score': event['decision']['candidate']['score']}
            for event in state['events'] if event['kind'] == 'acceptance']


def ledger(state):
    return {'current_candidate_sha256': state['current']['sha256'],
            'comparisons': _comparisons(state),
            'abandoned_candidates': [event['failure'] for event in state['events']
                                     if event['kind'] == 'candidate_abandoned'],
            'completed_jobs': [{'job': e['job'], 'role': e.get('role'), 'status': e['status']}
                               for e in state['events'] if e['kind'] == 'job_completed'],
            'completed_diagnostics': sum(h['kind'] == 'diagnostic' for h in state['history']),
            'verification': 'Program records; Agent narrative is a hypothesis, not a substitute for these facts.'}


def execution_profile(events):
    profiles = {}
    for e in events:
        role = e.get('role')
        if e['kind'] != 'job_completed' or role not in ROLES:
            continue
        p = profiles.setdefault(role, {'completed': 0, 'failed': 0, 'recent': []})
        p['completed' if e['status'] == 'completed' else 'failed'] += 1
        p['recent'].append({k: e.get(k) for k in ('job', 'status', 'elapsed_s', 'input_bytes', 'timeout_s')})
        p['recent'] = p['recent'][-5:]
    return profiles
