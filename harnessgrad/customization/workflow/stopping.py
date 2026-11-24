"""Independent review of a proposed finish without a measured target attainment."""
from .contracts import text
from . import evidence


def review(reply, context):
    if not isinstance(reply, dict) or set(reply) != {
            'verdict', 'basis', 'reason', 'remaining_gaps', 'alternatives', 'assessment'}:
        raise ValueError('finish review needs verdict, basis, reason, remaining_gaps, alternatives and assessment')
    if reply['verdict'] not in ('approve', 'reject', 'uncertain'):
        raise ValueError('invalid finish review verdict')
    if reply['basis'] not in ('scope_complete', 'no_supported_plan'):
        raise ValueError('finish review cannot declare target attainment')
    text(reply['reason'], 'finish review reason')
    gaps = reply['remaining_gaps']
    if not isinstance(gaps, list) or any(not isinstance(x, str) or not x.strip() for x in gaps):
        raise ValueError('finish review remaining_gaps must be a list of nonempty strings')
    if context['completion']['target_met'] is False and not gaps:
        raise ValueError('finish review must report the unmet target and remaining gaps')
    if not isinstance(reply['assessment'], dict):
        raise ValueError('finish assessment must be an evidence analysis object')
    assessment = evidence.validate_analysis(reply['assessment'], context)
    if not assessment['findings']:
        raise ValueError('finish assessment needs checked findings')
    facts = evidence.registry(context)
    alternatives = reply['alternatives']
    if not isinstance(alternatives, list) or not alternatives:
        raise ValueError('finish review must assess executable alternatives')
    seen = set()
    checked_alternatives = []
    for index, alternative in enumerate(alternatives):
        if not isinstance(alternative, dict) or set(alternative) != {
                'action', 'disposition', 'reason', 'evidence_ids'}:
            raise ValueError('finish alternative needs action, disposition, reason and evidence_ids')
        action = alternative['action']
        if not isinstance(action, str) or action not in context['continuation_actions'] or action in seen:
            raise ValueError('finish review has an unknown or repeated alternative')
        seen.add(action)
        if alternative['disposition'] not in ('available', 'unsupported', 'blocked', 'outside_scope'):
            raise ValueError('invalid finish alternative disposition')
        text(alternative['reason'], 'finish alternative reason')
        ids = alternative['evidence_ids']
        if (not isinstance(ids, list) or not ids or
                any(not isinstance(fid, str) or fid not in facts for fid in ids)):
            raise ValueError(f'finish alternative {index} must cite known program_facts IDs')
        # Values and version bindings already belong to the program. Requiring
        # the reviewer to copy them again for every alternative adds a redundant
        # interface failure without verifying its narrative interpretation.
        checked_alternatives.append({**alternative, 'evidence': [facts[fid] for fid in ids]})
        if reply['verdict'] == 'approve' and alternative['disposition'] == 'available':
            raise ValueError('cannot approve finishing with an available justified alternative')
    if reply['verdict'] == 'approve' and seen != set(context['continuation_actions']):
        raise ValueError('finish approval must assess every supplied continuation action')
    available = {item['action'] for item in alternatives if item['disposition'] == 'available'}
    if reply['verdict'] == 'reject' and not available:
        raise ValueError('finish rejection needs an available justified continuation action. '
                         'If evidence for closure is missing, return uncertain and identify it; '
                         'if no useful authorized plan remains, assess approval with the gap recorded. '
                         'Approval means ending this workflow, not declaring the target met.')
    if (context.get('acceptance_reachability', {}).get('status') == 'unreachable'
            and 'improve' in available and 'extend_validation' not in available):
        raise ValueError('finish review contradicts acceptance_reachability: more candidate edits alone '
                         'cannot enable adoption under the fixed measurements and policy. '
                         'Identify an authorized validation expansion or revise this alternative; '
                         'remaining score headroom is not evidence that adoption is reachable.')
    return {**reply, 'assessment': assessment, 'alternatives': checked_alternatives,
            'verification': 'Independent stopping judgment with checked observations; not proof of an achievable score ceiling.'}
