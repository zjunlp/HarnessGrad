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
    adopted = not failures and delta > policy['min_gain'] and p <= policy['alpha']
    return {'adopted': adopted, 'baseline': a, 'candidate': b, 'delta': delta,
            'p_value': p, 'method': method, 'independent_families': len(groups),
            'hard_failures': failures,
            'reason': 'accepted' if adopted else 'hard_constraint' if failures else
                      'no_improvement' if delta <= policy['min_gain'] else 'insufficient_evidence'}
