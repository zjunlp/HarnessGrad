"""Program-owned progress, closure identity and development execution controls."""
from .contracts import digest, number, text, validate_main_decision

ROLES = ('main', 'adapt', 'plan_data', 'build', 'solve', 'verify', 'analyze', 'improve',
         'review_finish', 'research', 'helper', 'map_import', 'review_mapping', 'review_overlap')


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


def closure_key(state):
    # New job IDs, planner prose and repeated analysis are not new measurements.
    return digest({'current': state['current']['sha256'], 'config': state['config_sha256'],
                   'dataset': state['dataset'], 'train': state['train_measurements'],
                   'validation': state['validation_measurements'], 'sources': state['sources'],
                   'knowledge': state['knowledge'], 'history': state['history']})


def response_key(response):
    if response is None:
        return 'initial'
    return digest({'evidence_ids': sorted(set(response['evidence_ids'])), 'issue': response['issue']})


def validate_plan(decision, context):
    validate_main_decision(decision, allowed_actions=context['allowed_actions'],
                           training_ids=context.get('training_ids', []))
    action = decision['action']
    for field, owner in (('finish_response', 'finish'), ('finish_basis', 'finish'),
                         ('role_timeouts', 'adjust_execution')):
        if field in decision and action != owner:
            raise ValueError(field + ' is only valid for ' + owner)
    if action == 'retry' and 'task_ids' in decision:
        if context.get('retry_role') not in ('analyze', 'improve', 'helper'):
            raise ValueError('retry scope only applies to training-side analyze/improve/helper jobs')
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


def ledger(state):
    comparisons = [e for e in state['events'] if e['kind'] == 'acceptance']
    # Older acceptance events kept the version only in the measured history.
    recorded_versions = {item['attempt']: item.get('validation_version') for item in state['history']
                         if item['kind'] == 'acceptance'}
    return {'current_candidate_sha256': state['current']['sha256'],
            'comparisons': [{'attempt': e['attempt'], 'parent': e['parent'], 'candidate': e['candidate'],
                             'validation_version': e.get('validation_version', recorded_versions.get(e['attempt'])),
                             'adopted': e['decision']['adopted'], 'reason': e['decision']['reason'],
                             'score': e['decision']['candidate']['score']} for e in comparisons],
            'abandoned_candidates': [event['failure'] for event in state['events']
                                     if event['kind'] == 'candidate_abandoned'],
            'completed_jobs': [{'job': e['job'], 'role': e.get('role'), 'status': e['status']}
                               for e in state['events'] if e['kind'] == 'job_completed'],
            'completed_diagnostics': sum(h['kind'] == 'diagnostic' for h in state['history']),
            'completed_research': sum(e['kind'] == 'job_completed' and e.get('role') == 'research'
                                      and e['status'] == 'completed' for e in state['events']),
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
