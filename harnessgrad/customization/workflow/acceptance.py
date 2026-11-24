"""Fixed paired comparison on independent question families, never model judgment."""
from __future__ import annotations

from collections import defaultdict
import itertools
import random
import statistics

from .contracts import digest, number


def summary(rows, measurements, trials):
    per_task, categories = {}, defaultdict(list)
    for row in rows:
        values = measurements.get(row['id'])
        if not isinstance(values, list) or len(values) != trials:
            raise ValueError('measurement coverage is incomplete')
        for item in values:
            if item.get('status') != 'scored':
                raise ValueError('unmeasured trial cannot enter acceptance')
            number(item.get('score'), 'measured score', maximum=1)
        score = statistics.mean(item['score'] for item in values)
        per_task[row['id']] = score
        categories[row['category']].append(score)
    if not per_task:
        raise ValueError('empty measurement set')
    return {'score': statistics.mean(per_task.values()), 'count': len(per_task),
            'categories': {name: statistics.mean(values) for name, values in categories.items()},
            'per_task': per_task}


def reachability(rows, baseline, *, trials, policy):
    """A necessary-condition certificate, not a prediction of candidate ability.

    Scores are bounded by one. Only families with a non-perfect baseline can
    improve. In a sign-flip test, the event that all positive differences keep
    their signs alone has probability 2**-k; every negative difference, under
    either sign, is at least its observed negative value. Thus no comparison
    can have p below 2**-k when at most k families can improve.
    """
    report = summary(rows, baseline, trials)
    families = {row['family'] for row in rows if report['per_task'][row['id']] < 1.0}
    p_floor = 2.0 ** -len(families)
    max_gain = 1.0 - report['score']
    reasons = []
    if max_gain <= policy['min_gain']:
        reasons.append('insufficient_score_headroom')
    if p_floor > policy['alpha']:
        reasons.append('insufficient_independent_families')
    return {'status': 'unreachable' if reasons else 'not_ruled_out', 'reasons': reasons,
            'baseline_score': report['score'], 'score_upper_bound': 1.0,
            'maximum_gain': max_gain, 'improvable_families': len(families),
            'p_value_lower_bound': p_floor, 'alpha': policy['alpha'], 'min_gain': policy['min_gain'],
            'scope': 'Current baseline measurements, dataset and acceptance policy only; '
                     'not an ability ceiling or permission to change data or policy.'}


def compare(rows, baseline, candidate, *, trials, policy):
    a, b = summary(rows, baseline, trials), summary(rows, candidate, trials)
    delta = b['score'] - a['score']
    failures = [category for category, floor in policy['hard_floors'].items()
                if b['categories'].get(category, -1) < floor]
    # Cluster sign-flips preserve dependent variants; retain task weights so the
    # statistic and the reported overall objective use exactly the same weights.
    groups = defaultdict(float)
    for row in rows:
        groups[row['family']] += b['per_task'][row['id']] - a['per_task'][row['id']]
    differences = [value for _, value in sorted(groups.items()) if value != 0]
    observed = sum(differences)
    if not differences or delta <= 0:
        p = 1.0
        method = 'paired-family-sign-flip-exact'
    elif len(differences) <= 16:
        totals = [sum(sign * value for sign, value in zip(signs, differences))
                  for signs in itertools.product((-1, 1), repeat=len(differences))]
        p = sum(value >= observed - 1e-12 for value in totals) / len(totals)
        method = 'paired-family-sign-flip-exact'
    else:
        rng = random.Random(digest([differences, 'paired-family-v1']))
        exceed = sum(sum(rng.choice((-1, 1)) * value for value in differences) >= observed - 1e-12
                     for _ in range(16383))
        p = (exceed + 1) / 16384
        method = 'paired-family-sign-flip-monte-carlo'
        # Sampling cannot provide evidence stronger than a proven probability
        # bound. Exact enumeration already satisfies this bound.
        p = max(p, 2.0 ** -sum(value > 0 for value in differences))
    adopted = not failures and delta > policy['min_gain'] and p <= policy['alpha']
    return {'adopted': adopted, 'baseline': a, 'candidate': b, 'delta': delta,
            'p_value': p, 'method': method, 'independent_families': len(groups),
            'hard_failures': failures,
            'reason': 'accepted' if adopted else 'hard_constraint' if failures else
                      'no_improvement' if delta <= policy['min_gain'] else 'insufficient_evidence'}
