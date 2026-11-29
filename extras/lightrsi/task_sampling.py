"""Training-only sampling plans; estimates never become measured full-set scores.

Uses past observed outcomes, with explicit inclusion probabilities. The host owns
task execution, provenance, cost accounting and the RSI method's decisions.
"""
from dataclasses import dataclass
import hashlib
import json
import math
import random
from typing import Mapping, Sequence, Tuple


@dataclass(frozen=True)
class SamplePlan:
    task_ids: Tuple[str, ...]
    inclusion_probabilities: Mapping[str, float]
    strata: Mapping[str, Tuple[str, ...]]
    allocation: Mapping[str, int]
    population_size: int
    evidence_sha256: str
    policy: str
    seed: int


def plan_sample(task_ids: Sequence[str], history: Sequence[dict], *,
                current_round: int, budget: int, seed: int,
                policy: str = 'history_stratified') -> SamplePlan:
    """Choose tasks before seeing current outcomes; no method/candidate selection.

    Each nonempty stratum gets one slot, then slots go to the least sampled
    fraction. If there are fewer slots than strata, use uniform sampling so all
    tasks retain a positive inclusion probability. History may be partial.
    """
    roster = tuple(sorted(task_ids))
    if not roster or any(not isinstance(t, str) or not t for t in roster) or len(set(roster)) != len(roster):
        raise ValueError('invalid training roster')
    if type(current_round) is not int or current_round < 1:
        raise ValueError('invalid current round')
    if type(budget) is not int or not 1 <= budget <= len(roster) or type(seed) is not int:
        raise ValueError('invalid budget or seed')
    if policy not in ('uniform', 'history_stratified'):
        raise ValueError('unknown sampling policy')
    observations = {task: [] for task in roster}
    seen_rounds = set()
    canonical = []
    for row in sorted(history, key=lambda item: item['round']):
        round_id = row['round']
        if (type(round_id) is not int or not 0 <= round_id < current_round
                or round_id in seen_rounds or row.get('score_kind') != 'training'):
            raise ValueError('history must contain distinct past training rounds')
        seen_rounds.add(round_id)
        scores = row['per_task']
        if not isinstance(scores, Mapping) or not set(scores) <= set(roster):
            raise ValueError('history contains tasks outside training roster')
        for task, score in scores.items():
            if type(score) not in (int, float) or not math.isfinite(score) or not 0 <= score <= 1:
                raise ValueError('invalid historical score')
            observations[task].append(score)
        canonical.append({'round': round_id, 'score_kind': 'training', 'per_task': dict(scores)})
    groups = {}
    for task, values in observations.items():
        if not values:
            label = 'unknown'
        elif len(set(values[-4:])) > 1:
            label = 'changed'
        elif values[-1] == 1:
            label = 'stable_full'
        elif values[-1] == 0:
            label = 'stable_zero'
        else:
            label = 'partial'
        groups.setdefault(label, []).append(task)
    if policy == 'uniform' or budget < len(groups):
        groups = {'uniform': list(roster)}
    allocation = {label: 1 for label in groups}
    while sum(allocation.values()) < budget:
        available = [label for label in groups if allocation[label] < len(groups[label])]
        label = min(available, key=lambda name: (allocation[name] / len(groups[name]), name))
        allocation[label] += 1
    rng = random.Random(seed)
    selected, probabilities = [], {}
    for label in sorted(groups):
        population = groups[label]
        picked = rng.sample(population, allocation[label])
        selected.extend(picked)
        probabilities.update({task: allocation[label] / len(population) for task in picked})
    digest = hashlib.sha256(json.dumps({'roster': roster, 'history': canonical},
        sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    return SamplePlan(tuple(sorted(selected)), probabilities,
        {label: tuple(values) for label, values in groups.items()}, allocation,
        len(roster), digest, policy, seed)


def estimate_mean(plan: SamplePlan, observed: Mapping[str, float]) -> dict:
    """Horvitz–Thompson estimate; explicitly not a complete evaluation receipt."""
    if set(observed) != set(plan.task_ids):
        raise ValueError('sample scores missing or contain unselected tasks')
    if any(type(v) not in (int, float) or not math.isfinite(v) or not 0 <= v <= 1
           for v in observed.values()):
        raise ValueError('invalid observed scores')
    value = sum(score / plan.inclusion_probabilities[task] for task, score in observed.items())
    return {'estimated_mean': value / plan.population_size,
            'observed_tasks': len(observed), 'population_size': plan.population_size,
            'full_coverage': len(observed) == plan.population_size,
            'measurement_kind': 'training_sample_estimate',
            'authorizes_method_acceptance': False}


def bound_mean_change(parent_scores: Mapping[str, float], observed: Mapping[str, float]) -> dict:
    """Exact bounds for a fixed finite roster and bounded [0,1] scores.

    No statistical/model stability assumption. Parent must be the selected
    parent's complete training measurement under the same host-admitted identity.
    This function cannot establish that identity, select a parent, or accept a
    candidate. A bound on mean change does not prove absence of task regressions.
    """
    if not parent_scores or not set(observed) <= set(parent_scores):
        raise ValueError('invalid parent roster or foreign observation')
    for scores in (parent_scores, observed):
        if any(type(v) not in (int, float) or not math.isfinite(v) or not 0 <= v <= 1
               for v in scores.values()):
            raise ValueError('invalid scores')
    missing = set(parent_scores) - set(observed)
    delta = sum(value - parent_scores[task] for task, value in observed.items())
    worst_loss = sum(parent_scores[task] for task in missing)
    best_gain = sum(1 - parent_scores[task] for task in missing)
    size = len(parent_scores)
    low, high = (delta - worst_loss) / size, (delta + best_gain) / size
    signal = ('positive' if low > 1e-12 else 'negative' if high < -1e-12
              else 'tie' if not missing and abs(delta) < 1e-12 else 'unresolved')
    return {'lower_delta': low, 'upper_delta': high, 'mean_change_signal': signal,
            'observed_tasks': len(observed), 'remaining_tasks': len(missing),
            'observed_regressions': sorted(t for t in observed if observed[t] < parent_scores[t]),
            'full_coverage': not missing, 'authorizes_method_acceptance': False}
