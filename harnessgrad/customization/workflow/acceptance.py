"""Fixed paired comparison on independent question families, never model judgment."""
from __future__ import annotations

from bisect import bisect_left
from collections import defaultdict
import math
import random
import statistics

from .contracts import digest, number


def minimum_validation_families(alpha):
    """Smallest k such that the best possible sign-flip p-value is at most alpha."""
    # frexp gives alpha = fraction * 2**exponent with 0.5 <= fraction < 1.
    return 1 - math.frexp(alpha)[1]


def _monte_carlo_denominator(alpha):
    # Retain the usual precision and increase it when the plus-one correction
    # would otherwise make the smallest sampled p-value exceed alpha.
    denominator = max(16_384, math.ceil(1 / alpha))
    if 1 / denominator > alpha:
        denominator += 1
    return denominator


def _sign_sums(values):
    totals = [0.0]
    for value in values:
        totals = [total - value for total in totals] + [total + value for total in totals]
    return totals


def _exact_p_value(differences, midpoint, threshold):
    left = _sign_sums(differences[:midpoint])
    right = sorted(_sign_sums(differences[midpoint:]))
    # Each left sum defines a suffix of right sums that exceeds the threshold.
    exceed = sum(len(right) - bisect_left(right, threshold - total) for total in left)
    return exceed / (len(left) * len(right))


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
    denominator = _monte_carlo_denominator(policy['alpha'])
    return {'status': 'unreachable' if reasons else 'not_ruled_out', 'reasons': reasons,
            'baseline_score': report['score'], 'score_upper_bound': 1.0,
            'maximum_gain': max_gain, 'improvable_families': len(families),
            'p_value_lower_bound': p_floor, 'alpha': policy['alpha'], 'min_gain': policy['min_gain'],
            'monte_carlo_resolution': 1 / denominator, 'monte_carlo_draws': denominator - 1,
            'scope': 'Current baseline measurements, dataset and acceptance policy only; '
                     'not an ability ceiling or permission to change data or policy.'}


def compare(rows, baseline, candidate, *, trials, policy):
    a, b = summary(rows, baseline, trials), summary(rows, candidate, trials)
    for row in rows:
        for original, proposed in zip(baseline[row['id']], candidate[row['id']], strict=True):
            binding = original.get('execution_sha256')
            proposed_binding = proposed.get('execution_sha256')
            if (('case' in row or binding or proposed_binding)
                    and (not binding or proposed_binding != binding or original['trial'] != proposed['trial'])):
                raise ValueError('case inputs, environment or verifier changed between measurements')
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
    threshold = observed - 1e-12
    sign_count = len(differences)
    midpoint = sign_count // 2
    denominator = _monte_carlo_denominator(policy['alpha'])
    draws = 0
    if not differences or delta <= 0:
        p = 1.0
        method = 'paired-family-sign-flip-exact'
        resolution = None
    # Count exact assignments with two half-tables when they are smaller than
    # the sampling effort already required at this alpha.
    elif (1 << midpoint) + (1 << (sign_count - midpoint)) <= denominator - 1:
        p = _exact_p_value(differences, midpoint, threshold)
        method = 'paired-family-sign-flip-exact'
        resolution = 2.0 ** -sign_count
    else:
        rng = random.Random(digest([differences, 'paired-family-v1']))
        draws = denominator - 1
        exceed = sum(sum(rng.choice((-1, 1)) * value for value in differences) >= threshold
                     for _ in range(draws))
        p = (exceed + 1) / denominator
        method = 'paired-family-sign-flip-monte-carlo'
        resolution = 1 / denominator
        # Sampling cannot provide evidence stronger than a proven probability
        # bound. Exact enumeration already satisfies this bound.
        p = max(p, 2.0 ** -sum(value > 0 for value in differences))
    adopted = not failures and delta > policy['min_gain'] and p <= policy['alpha']
    return {'adopted': adopted, 'baseline': a, 'candidate': b, 'delta': delta,
            'p_value': p, 'method': method, 'independent_families': len(groups),
            'p_value_resolution': resolution, 'monte_carlo_draws': draws,
            'hard_failures': failures,
            'reason': 'accepted' if adopted else 'hard_constraint' if failures else
                      'no_improvement' if delta <= policy['min_gain'] else 'insufficient_evidence'}
