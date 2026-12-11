"""Version-bound evaluation, adoption and handoff to delivery."""
from __future__ import annotations

from pathlib import Path

from harnessgrad.core.source_tree import identity

from .. import acceptance, candidates, evaluation, execution, scorers, timeline
from ..contracts import checkpoint_pause, digest, read_json, text
from ..store import atomic, lock


class EvaluationOperations:
    def __init__(self, flow):
        self.flow = flow

    def _completed_measurement(self, state, side, candidate, job_id, *, role):
        """One complete receipt per measurement binding, independent of dispatch."""
        binding = evaluation.measure_spec(self.flow.root, state, side, candidate, env=self.flow.env)
        directory = Path(self.flow.root) / 'grading' / 'measurement-receipts'
        receipt = digest(binding)
        path = directory / (receipt + '.json')
        index = Path(self.flow.root) / 'jobs' / job_id / ('measurement-' + role + '.json')
        context = {'binding': binding, 'trials': state['config']['execution']['trials'],
                   'case_ids': [row['id'] for row in state['dataset'][side]]}
        with lock(path.with_suffix('.lock')):
            checkpoint_pause(self.flow.paused)
            if path.exists():
                result = read_json(path)
                if result['binding'] != binding:
                    raise ValueError('saved measurement belongs to different settings')
                total = result['summary']['count'] * state['config']['execution']['trials']
                self.flow.progress(job_id, {'completed': total, 'total': total,
                                             'measurement_id': result['measurement_id']})
                timeline.record('measurement', 'reused', directory=self.flow.root, job=job_id,
                                operation=side, artifact_id=result['measurement_id'])
            else:
                try:
                    result = evaluation.measure(
                        self.flow.root, state, side, candidate, env=self.flow.env, job_id=job_id,
                        progress=lambda value: self.flow.progress(job_id, value), pause_requested=self.flow.paused)
                except Exception as exc:
                    if hasattr(exc, 'measurement_issues'):
                        atomic(index, {**context, 'issues': exc.measurement_issues,
                                       'observations': getattr(exc, 'measurement_observations', {})})
                    raise
                if result['binding'] != binding:
                    raise ValueError('measurement settings changed during evaluation')
                atomic(path, result)
            atomic(index, {**context, 'receipt': receipt,
                           'observations': execution.observation_index(result['measurements'])})
            return result, receipt

    def run(self, state, entry):
        kind, job_id = entry['kind'], entry['id']
        request = entry['inputs']
        current = request['current']
        if current != state['current']:
            raise ValueError('the adopted Harness changed before evaluation started')
        if kind not in ('train', 'validate', 'compare'):
            raise ValueError('unknown evaluation job')
        side = 'train' if kind == 'train' else 'validation'
        if request.get('dataset') != digest(state['dataset'][side]):
            raise ValueError('the published questions changed before evaluation started')
        if kind in ('train', 'validate'):
            result, receipt = self._completed_measurement(state, side, current, job_id, role='current')
            return {'current': current, 'measurement': result, 'measurement_receipts': {'current': receipt}}
        candidate = request['candidate']
        active = state.get('candidate')
        if not active or any(candidate[key] != active[key] for key in ('path', 'sha256')):
            raise ValueError('the proposed Harness changed before evaluation started')
        if candidate['sha256'] == current['sha256']:
            raise ValueError('the proposed Harness has no changes to evaluate')
        baseline, baseline_receipt = self._completed_measurement(state, side, current, job_id, role='current')
        proposed, proposed_receipt = self._completed_measurement(state, side, candidate, job_id, role='candidate')
        decision = evaluation.compare(state, baseline, proposed)
        return {'current': current, 'candidate': candidate, 'baseline': baseline,
                'measurement': proposed, 'decision': decision,
                'measurement_receipts': {'current': baseline_receipt, 'candidate': proposed_receipt}}

    def _version(self, state):
        version = state.get('validation_version')
        if version is None:
            rows = state['dataset']['validation']
            _, sha256 = scorers.validation_snapshot(state, rows)
            version = {'sha256': sha256, 'count': len(rows),
                       'original_user_count': 0, 'flagged_original_count': 0}
            state['validation_version'] = version
        return version

    def _measurement_matches(self, state, side, candidate, measurement):
        actual = evaluation.measure_spec(self.flow.root, state, side, candidate, env=self.flow.env)
        if measurement['binding'] != actual:
            raise ValueError('measurement belongs to an earlier Harness, question or scoring version')

    def _pinned_models(self, state, measurement):
        grading = {key: value for key, value in measurement['models'].items()
                   if key in ('JUDGE', 'JUDGE_REVIEW')}
        if grading:
            state['models'].pop('JUDGE_REVIEW', None)
            state['models'].update(grading)
            state['scoring_models_locked'] = True

    def _set_validation(self, state, result):
        state['validation_measurements'] = result['measurements']
        state['validation_binding'] = result['binding']
        state['validation_summary'] = {**result['summary'], 'version': state['validation_version']}

    @staticmethod
    def _save_receipt_links(state, job_id, result):
        if job_id in state['work'] and 'measurement_receipts' in result:
            state['work'][job_id]['measurement_receipts'] = result['measurement_receipts']

    def commit(self, state, entry, result):
        """Commit a complete evaluation result and return the Agent-visible report."""
        kind, job_id = entry['kind'], entry['id']
        if kind == 'compare':
            previous = next((row for row in state['history']
                             if row['kind'] == 'acceptance' and row.get('job') == job_id), None)
            if previous is not None:
                return previous
        current, measurement = result['current'], result['measurement']
        if current != state['current']:
            raise ValueError('the adopted Harness changed before recording evaluation results')
        if kind == 'train':
            self._measurement_matches(state, 'train', current, measurement)
            self._pinned_models(state, measurement)
            self._save_receipt_links(state, job_id, result)
            state['train_measurements'] = measurement['measurements']
            state['train_binding'] = measurement['binding']
            report = measurement['summary']
            self.flow.store.event(state, 'training_measured', job=job_id, training=report,
                                  phase=state['phase'], candidate=current['sha256'])
            return report
        version = self._version(state)
        if kind == 'validate':
            self._measurement_matches(state, 'validation', current, measurement)
            self._pinned_models(state, measurement)
            self._save_receipt_links(state, job_id, result)
            self._set_validation(state, measurement)
            report = {**measurement['summary'], 'version': version}
            self.flow.store.event(state, 'baseline_measured', job=job_id, validation=report,
                                  phase=state['phase'], candidate=current['sha256'])
            return report
        if kind != 'compare':
            raise ValueError('unknown evaluation job')
        candidate = result['candidate']
        active = state.get('candidate')
        if not active or candidate['sha256'] != active['sha256']:
            raise ValueError('the proposed Harness changed before applying the comparison')
        self._measurement_matches(state, 'validation', current, result['baseline'])
        self._measurement_matches(state, 'validation', candidate, measurement)
        self._pinned_models(state, measurement)
        self._save_receipt_links(state, job_id, result)
        decision = result['decision']
        state['attempt'] += 1
        row = {'kind': 'acceptance', 'attempt': state['attempt'], **decision,
               'validation_version': version, 'job': job_id,
               'parent_sha256': current['sha256'], 'candidate_sha256': candidate['sha256']}
        state['history'].append(row)
        self.flow.store.event(state, 'acceptance', phase=state['phase'], attempt=state['attempt'], job=job_id,
                              decision=decision, parent=current['sha256'],
                              candidate=candidate['sha256'], validation_version=version)
        self._set_validation(state, measurement if decision['adopted'] else result['baseline'])
        if decision['adopted']:
            state['current'] = {key: active[key] for key in ('path', 'sha256')}
            state['train_measurements'] = {}
            state.pop('train_binding', None)
            authored = active.get('authored_plugins', {})
            state['authored_plugins'].update(authored)
            for ref in authored:
                state.get('authored_drafts', {}).pop(ref, None)
        state['last_candidate_feedback'] = {
            'parent_sha256': current['sha256'], 'candidate_sha256': candidate['sha256'],
            'plugin_changes': active.get('plugin_changes', {}), 'hypothesis': active.get('hypothesis', ''),
            'attempt': state['attempt'], 'comparison': row}
        state['candidate'] = None
        return row

    def finish_request(self, state, reason, unresolved):
        reason = text(reason, 'finish reason')
        if not isinstance(unresolved, list) or any(not isinstance(item, str) or not item.strip()
                                                   for item in unresolved):
            raise ValueError('list unresolved issues as nonempty text, or use an empty list')
        if state.get('candidate') is not None:
            raise ValueError('settle the active candidate before requesting delivery')
        work = state.get('work', {})
        pending = ('queued', 'running', 'paused')
        if any(job.get('kind') != 'finish' and job.get('status') in pending
               for job in work.values()):
            raise ValueError('complete or cancel outstanding work before requesting delivery')

        current = state['current']
        if not state['dataset']['train']:
            raise ValueError('publish training cases before requesting delivery')
        actual = evaluation.measure_spec(self.flow.root, state, 'validation', current, env=self.flow.env)
        if state.get('validation_binding') != actual:
            raise ValueError('measure the adopted Harness on the current validation version before delivery')
        rows = state['dataset']['validation']
        validation = acceptance.summary(rows, state['validation_measurements'],
                                        state['config']['execution']['trials'])
        hard_failures = [category for category, floor in state['config']['acceptance']['hard_floors'].items()
                         if validation['categories'].get(category, -1) < floor]
        if hard_failures:
            raise ValueError('the adopted Harness does not meet these required minimums: ' + ', '.join(hard_failures))
        if state.get('train_measurements'):
            self._measurement_matches(state, 'train', current, {'binding': state.get('train_binding')})
            acceptance.summary(state['dataset']['train'], state['train_measurements'],
                               state['config']['execution']['trials'])

        target = state['config'].get('target')
        target_met = validation['score'] >= target if target is not None else None
        comparison_keys = sorted({digest([row.get('validation_version'), row.get('parent_sha256'),
                                          row.get('candidate_sha256'), row.get('baseline'),
                                          row.get('candidate'), row.get('p_value'), row.get('adopted')])
                                  for row in state['history'] if row['kind'] == 'acceptance'})
        binding = digest({'validation': actual, 'observations': [
            receipt['identity'] for row in rows for receipt in state['validation_measurements'][row['id']]],
            'training': digest(state['dataset']['train']), 'train_binding': state.get('train_binding'),
            'sources': [(item['id'], item.get('sha256')) for item in state['sources']],
            'compared': comparison_keys, 'policy': state['config']['acceptance'], 'target': target})
        return {'reason': reason, 'unresolved': unresolved, 'binding': binding,
                'needs_review': target_met is not True, 'current': current,
                'completion': {'candidate_sha256': current['sha256'], 'target': target,
                               'target_met': target_met, 'validation_score': validation['score'],
                               'validation_complete': True, 'training_complete': bool(state['train_measurements']),
                               'active_candidate': False, 'hard_failures': []},
                'validation': {**{key: value for key, value in validation.items() if key != 'per_task'},
                               'version': self._version(state)},
                'acceptance_reachability': acceptance.reachability(
                    rows, state['validation_measurements'], trials=state['config']['execution']['trials'],
                    policy=state['config']['acceptance'])}

    def deliver(self, state, request, review=None):
        verified = self.finish_request(state, request['reason'], request['unresolved'])
        if request['binding'] != verified['binding']:
            raise ValueError('the evidence used for the finish request changed')
        basis = 'target_met'
        if verified['needs_review']:
            basis = (review or {}).get('basis')
            if ((review or {}).get('verdict') != 'approve'
                    or basis not in ('scope_complete', 'no_supported_plan')):
                raise ValueError('delivery needs independent approval of this finish request')
        if identity(state['current']['path']) != state['current']['sha256']:
            raise ValueError('the adopted Harness changed since it was evaluated')
        bundle = candidates.deliver(self.flow.root, state)
        report = {'status': 'frozen', 'current': state['current'], 'reason': verified['reason'],
                  'unresolved': verified['unresolved'], 'stop_basis': basis,
                  'completion': verified['completion'], 'validation': verified['validation'],
                  'finish_review': review, 'plugin_bundle': bundle, 'phase': state['phase'],
                  'attempts': state['attempt']}
        atomic(Path(self.flow.root) / 'delivery.json', report)
        state['plugin_bundle'] = bundle
        state['stop_basis'] = basis
        state['stage'] = 'frozen'
        return report
