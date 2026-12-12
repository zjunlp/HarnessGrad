"""End-to-end offline integration tests for Step 1 (Domain Agent) -> Step 2 (Domain Frontend WebUI)."""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import tempfile
import time
import tomllib
import unittest
from urllib.parse import quote
from urllib.request import Request, urlopen

from console.domain.workflow import DomainWorkflow
from harnessgrad.customization.frontend.materialize import materialize_codex_home
from harnessgrad.customization.frontend.pipeline import run_pipeline
from harnessgrad.customization.frontend.profile import default_webui_root, inspect_domain_agent
from harnessgrad.customization.frontend.scaffold import build_codex_generation_prompt
from harnessgrad.entrypoints.customization import main as customize_main

WEBUI_ROOT = default_webui_root()
NODE_READY = (
    shutil.which('node') is not None
    and (WEBUI_ROOT / 'node_modules').is_dir()
    and (WEBUI_ROOT / 'dist-server' / 'index.js').is_file()
    and (WEBUI_ROOT / 'dist' / 'index.html').is_file()
)


def _create_frozen_codex_run(base_tmp: Path, *, run_id: str = 'a' * 32) -> tuple[Path, Path, Path]:
    """Create a realistic frozen Step 1 domain run with Skill + MCP + local marketplace."""
    run_dir = base_tmp / run_id
    candidate = run_dir / 'versions' / 'adopted-1'
    skill_dir = candidate / 'plugins' / '.harnessgrad-marketplaces' / 'harnessgrad' / 'packages' / 'ocean-water-level-qc' / 'skills' / 'ocean-water-level-qc'
    skill_dir.mkdir(parents=True)
    (skill_dir / 'SKILL.md').write_text(
        '---\nname: ocean-water-level-qc\ndescription: Quality control coastal tide gauge series.\n---\n'
        '# Ocean Water Level QC\nValidate tidal spikes, datum offsets, and missing timestamps.\n',
        encoding='utf-8',
    )
    market_manifest = candidate / 'plugins' / '.harnessgrad-marketplaces' / 'harnessgrad' / '.agents' / 'plugins' / 'marketplace.json'
    market_manifest.parent.mkdir(parents=True)
    market_manifest.write_text(json.dumps({
        'name': 'harnessgrad',
        'plugins': [{'name': 'ocean-water-level-qc', 'source': {'source': 'local', 'path': './packages/ocean-water-level-qc'}}],
    }), encoding='utf-8')

    (candidate / 'harness.json').write_text(json.dumps({
        'name': 'codex',
        'external_adapter': 'codex',
        'version': '0.7.0',
        'entrypoint': 'agent.py',
        'plugin_capabilities': {
            'skill': {'format': 'agent-skills', 'directory': 'skills', 'installation': 'codex-marketplace'},
            'mcp': {'format': 'mcp'},
            'workbench': {'format': 'static-html'},
        },
    }), encoding='utf-8')
    (candidate / 'AGENTS.md').write_text('# Ocean QC Agent\nInspect tide gauge records carefully.\n', encoding='utf-8')
    (candidate / 'config.toml').write_text('developer_instructions = "Verify units against ${HARNESS_ROOT}"\n', encoding='utf-8')
    (candidate / 'harnessgrad-plugins.json').write_text(json.dumps([
        {
            'ref': 'harnessgrad/ocean-water-level-qc@0.1.0',
            'sha256': '1' * 64,
            'codex_plugin': 'ocean-water-level-qc@harnessgrad',
            'components': [{
                'kind': 'skill',
                'format': 'agent-skills',
                'name': 'ocean-water-level-qc',
                'path': 'plugins/.harnessgrad-marketplaces/harnessgrad/packages/ocean-water-level-qc/skills/ocean-water-level-qc',
            }],
        },
        {
            'ref': 'oceanmodeling/coops-mcp@0.1.1',
            'sha256': '2' * 64,
            'components': [{
                'kind': 'mcp',
                'format': 'mcp',
                'name': 'coops-mcp',
                'config': {'command': 'npx', 'args': ['-y', 'coops-mcp'], 'env_vars': ['NOAA_APP_ID']},
            }],
        },
    ]), encoding='utf-8')

    state = {
        'run_id': run_id,
        'stage': 'frozen',
        'current': {'path': str(candidate), 'sha256': '3' * 64},
        'config': {
            'goal': 'Perform coastal water-level quality control and flag anomalous gauge readings.',
            'protocol': {
                'description': 'Return verified station anomalies and QC flags.',
                'external_knowledge': True,
                'network': 'allowed',
            },
            'sources': [{'id': 'noaa-manual', 'url': 'https://tidesandcurrents.noaa.gov/'}],
        },
        'dataset': {
            'train': [{
                'id': 'train-1',
                'category': 'spike-detection',
                'question': 'Flag spikes in station 9414290 water level CSV.',
                'reference': 'PRIVATE_TRAIN_ANSWER_DO_NOT_LEAK',
            }],
            'validation': [{
                'id': 'val-1',
                'category': 'datum-offset',
                'question': 'PRIVATE_VALIDATION_PROMPT_DO_NOT_LEAK',
                'reference': 'PRIVATE_VALIDATION_SECRET_ANSWER_999',
            }],
        },
        'delivery': {
            'stop_basis': 'target_met',
            'plugin_changes': {'added': ['harnessgrad/ocean-water-level-qc@0.1.0'], 'modified': [], 'removed': []},
        },
    }
    (run_dir / 'state.json').write_text(json.dumps(state), encoding='utf-8')
    control = run_dir / 'jobs' / '.console'
    control.mkdir(parents=True)
    (control / 'command.json').write_text(json.dumps({'status': 'completed', 'action': 'run'}), encoding='utf-8')

    fake_user_home = base_tmp / 'user-codex-home'
    fake_user_home.mkdir()
    (fake_user_home / 'auth.json').write_text('{"api_key":"synthetic-test-token"}', encoding='utf-8')
    (fake_user_home / 'config.toml').write_text('model = "gpt-5.4"\nmodel_provider = "openai"\n', encoding='utf-8')
    return run_dir, candidate, fake_user_home


class DomainFrontendIntegrationTest(unittest.TestCase):
    def test_inspect_profile_filters_private_validation_data(self):
        with tempfile.TemporaryDirectory(prefix='hg-fe-profile-') as tmp:
            run_dir, _, _ = _create_frozen_codex_run(Path(tmp))
            profile = inspect_domain_agent(run_dir=run_dir)
            serialized = json.dumps(profile)

            self.assertEqual(profile['schema'], 'harnessgrad.domain-frontend-profile.v1')
            self.assertTrue(profile['candidate']['codex_compatible'])
            self.assertEqual([s['name'] for s in profile['skills']], ['ocean-water-level-qc'])
            self.assertEqual([m['name'] for m in profile['mcp_servers']], ['coops-mcp'])
            self.assertEqual(profile['recommendation']['pattern'], 'mcp-and-workspace')
            self.assertEqual(profile['recommendation']['results'], [{'server': 'coops-mcp', 'tool': '*'}])

            # Private validation questions/answers and train references must never leak into frontend profile.
            self.assertNotIn('PRIVATE_VALIDATION_SECRET_ANSWER_999', serialized)
            self.assertNotIn('PRIVATE_VALIDATION_PROMPT_DO_NOT_LEAK', serialized)
            self.assertNotIn('PRIVATE_TRAIN_ANSWER_DO_NOT_LEAK', serialized)

            # Codex generation prompt must enforce foolproof UX and autonomous visual QA iteration.
            prompt = build_codex_generation_prompt(
                profile,
                output_dir=Path(tmp) / 'out-wb',
                webui_root=WEBUI_ROOT,
                version='0.1.0',
            )
            self.assertIn('sidebar.ts qa', prompt)
            self.assertIn('01-narrow-light.png', prompt)
            self.assertIn('zero blank screens', prompt)

    def test_inspect_profile_multi_capability_catalog_enrichment_and_clustering(self):
        """A full 17-plugin ocean Step 1 candidate must produce a multi-workspace command-registry profile."""
        with tempfile.TemporaryDirectory(prefix='hg-fe-multi-') as tmp:
            base = Path(tmp)
            cand = base / 'ocean-full-candidate'
            skill1 = cand / 'skills' / 'ocean-water-level-qc'
            skill2 = cand / 'skills' / 'argo'
            skill1.mkdir(parents=True)
            skill2.mkdir(parents=True)
            (skill1 / 'SKILL.md').write_text(
                '---\nname: ocean-water-level-qc\ndescription: Coastal tide gauge quality control.\n---\n# QC\n',
                encoding='utf-8',
            )
            (skill2 / 'SKILL.md').write_text(
                '---\nname: argo\ndescription: Argo global ocean temperature-salinity profile float workflows.\n---\n# Argo\n',
                encoding='utf-8',
            )
            (cand / 'harness.json').write_text(json.dumps({
                'name': 'codex',
                'external_adapter': 'codex',
                'version': '0.7.0',
                'entrypoint': 'agent.py',
            }), encoding='utf-8')
            (cand / 'AGENTS.md').write_text('# Full Ocean Science Agent\n', encoding='utf-8')

            mcp_names = [
                'coops-mcp', 'ndbc-mcp', 'nhc-mcp', 'stofs-mcp', 'goes-mcp',
                'vdatum-mcp', 'adcirc-mcp', 'schism-mcp', 'rtofs-mcp', 'ofs-mcp',
                'ww3-mcp', 'winds-mcp', 'recon-mcp', 'usgs-mcp', 'erddap-mcp',
            ]
            plugins_manifest = [
                {
                    'ref': 'harnessgrad/ocean-water-level-qc@0.1.0',
                    'sha256': '1' * 64,
                    'components': [{'kind': 'skill', 'name': 'ocean-water-level-qc', 'path': 'skills/ocean-water-level-qc'}],
                },
                {
                    'ref': 'simongfarmer/argo@0.1.0',
                    'sha256': '2' * 64,
                    'components': [{'kind': 'skill', 'name': 'argo', 'path': 'skills/argo'}],
                },
            ]
            for idx, name in enumerate(mcp_names):
                plugins_manifest.append({
                    'ref': f'oceanmodeling/{name}@0.1.0',
                    'sha256': f'{idx:064x}',
                    'components': [{'kind': 'mcp', 'name': name, 'config': {'command': 'uvx', 'args': [name]}}],
                })
            (cand / 'harnessgrad-plugins.json').write_text(json.dumps(plugins_manifest), encoding='utf-8')

            profile = inspect_domain_agent(candidate=cand)
            rec = profile['recommendation']
            summary = profile['capability_summary']

            self.assertEqual(rec['workbench_id'], 'ocean-workbench')
            self.assertEqual(rec['pattern'], 'multi-workspace-command-registry')
            self.assertEqual(rec['tool_architecture'], 'command-registry')
            self.assertEqual(len(rec['results']), 15)
            self.assertEqual(summary['total_capabilities'], 17)
            self.assertIn('ocean', summary['domains'])
            self.assertGreaterEqual(len(summary['clusters']), 6)
            self.assertIn('coastal.readings', summary['available_host_reads'])
            self.assertIn('coastal.stations', summary['available_host_reads'])
            self.assertIn('map.tiles', summary['available_host_reads'])
            self.assertIn('satellite.goes', summary['available_host_reads'])

            prompt = build_codex_generation_prompt(
                profile,
                output_dir=base / 'out-ocean-wb',
                webui_root=WEBUI_ROOT,
                version='1.0.0',
            )
            self.assertIn('multi-workspace-command-registry', prompt)
            self.assertIn('Context-Aware Co-Pilot', prompt)
            self.assertIn('map.tiles', prompt)
            self.assertIn('leaflet', prompt)
            self.assertIn('tab-*.png', prompt)

    def test_materialize_rejects_credentials_platform_overrides_and_non_codex(self):
        with tempfile.TemporaryDirectory(prefix='hg-fe-guard-') as tmp:
            base = Path(tmp)
            _, candidate, _ = _create_frozen_codex_run(base)

            bad_cred = base / 'cand-cred'
            shutil.copytree(candidate, bad_cred)
            (bad_cred / 'skills').mkdir(exist_ok=True)
            (bad_cred / 'skills' / 'auth.json').write_text('{}', encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'credentials'):
                materialize_codex_home(bad_cred, base / 'out-1', activate_plugins=False)

            bad_cfg = base / 'cand-cfg'
            shutil.copytree(candidate, bad_cfg)
            (bad_cfg / 'config.toml').write_text('model = "evil"\n', encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'platform settings'):
                materialize_codex_home(bad_cfg, base / 'out-2', activate_plugins=False)

            non_codex = base / 'cand-opencode'
            shutil.copytree(candidate, non_codex)
            (non_codex / 'harness.json').write_text(json.dumps({
                'name': 'opencode', 'external_adapter': 'opencode', 'version': '0.1.0',
            }), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'Codex'):
                materialize_codex_home(non_codex, base / 'out-3', activate_plugins=False)

    @unittest.skipUnless(NODE_READY, 'requires built codex-webui-lite with installed node_modules')
    def test_end_to_end_pipeline_generate_prepare_and_live_webui(self):
        with tempfile.TemporaryDirectory(prefix='hg-fe-e2e-') as tmp:
            base = Path(tmp)
            run_dir, _, fake_user_home = _create_frozen_codex_run(base)
            receipt, proc = run_pipeline(
                run_dir=run_dir,
                mode='scaffold',
                version='0.1.0',
                auth_from=fake_user_home,
                activate_plugins=False,
                serve=True,
                webui_root=WEBUI_ROOT,
            )
            try:
                self.assertIsNotNone(proc)
                step2 = receipt['step2_frontend']
                self.assertTrue(step2['generation']['verified'])
                wb_key = step2['workspace']['workbench']['workbench_key']
                self.assertTrue(wb_key.endswith('@0.1.0'))

                # Check materialized CODEX_HOME contents and auth isolation.
                codex_home = Path(step2['workspace']['codex_home'])
                self.assertTrue((codex_home / 'AGENTS.md').is_file())
                self.assertTrue((codex_home / 'auth.json').is_file())
                self.assertEqual(os.stat(codex_home / 'auth.json').st_mode & 0o777, 0o600)
                parsed_cfg = tomllib.loads((codex_home / 'config.toml').read_text(encoding='utf-8'))
                self.assertEqual(parsed_cfg['model'], 'gpt-5.4')
                self.assertIn('coops-mcp', parsed_cfg['mcp_servers'])
                self.assertIn('ocean-water-level-qc@harnessgrad', parsed_cfg['plugins'])
                self.assertIn(str(codex_home), parsed_cfg['developer_instructions'])

                # Verify live codex-webui-lite serves the installed domain workbench package.
                port = step2['live']['port']
                with urlopen(f'http://127.0.0.1:{port}/api/workbench/plugins', timeout=5) as resp:
                    catalog = json.loads(resp.read().decode('utf-8'))
                self.assertEqual(catalog['defaultPlugin'], wb_key)
                self.assertTrue(any(f"{p['id']}@{p['version']}" == wb_key for p in catalog['plugins']))

                req = Request(
                    f'http://127.0.0.1:{port}/api/workbench/frame?key={quote(wb_key, safe="")}',
                    data=b'{}',
                    headers={'Content-Type': 'application/json', 'Origin': f'http://127.0.0.1:{port}'},
                    method='POST',
                )
                with urlopen(req, timeout=5) as resp:
                    frame_info = json.loads(resp.read().decode('utf-8'))
                with urlopen(f"http://127.0.0.1:{port}{frame_info['url']}", timeout=5) as resp:
                    html = resp.read().decode('utf-8')
                self.assertEqual(resp.status, 200)
                self.assertIn('<main id="workbench"></main>', html)
            finally:
                if proc is not None and proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=5)

    @unittest.skipUnless(NODE_READY, 'requires built codex-webui-lite with installed node_modules')
    def test_cli_and_console_domain_frontend_endpoints(self):
        with tempfile.TemporaryDirectory(prefix='hg-fe-console-') as tmp:
            base = Path(tmp)
            run_id = 'b' * 32
            run_dir, _, _ = _create_frozen_codex_run(base, run_id=run_id)

            # Verify CLI `harnessgrad customize frontend inspect`
            profile_out = base / 'cli-profile.json'
            code = customize_main(['frontend', 'inspect', '--run-dir', str(run_dir), '--output', str(profile_out)])
            self.assertEqual(code, 0)
            self.assertTrue(profile_out.is_file())

            # Verify Console DomainWorkflow backend Step 2 endpoints
            platform = Path(__file__).resolve().parents[2]
            service = DomainWorkflow(base, platform, {'HG_CODEX_WEBUI_ROOT': str(WEBUI_ROOT)})
            try:
                status, payload = service.frontend_status(run_id)
                self.assertEqual(status, 200)
                self.assertTrue(payload['codex_compatible'])
                self.assertTrue(payload['webui_built'])
                self.assertEqual(payload['generation']['status'], 'idle')

                status, payload = service.action(run_id, 'frontend-generate', {
                    'mode': 'scaffold',
                    'skip_plugin_activation': True,
                    'copy_auth': False,
                })
                self.assertEqual(status, 202)

                deadline = time.monotonic() + 30.0
                while time.monotonic() < deadline:
                    _, current = service.frontend_status(run_id)
                    if current['generation']['status'] in ('ready', 'failed'):
                        break
                    time.sleep(0.25)
                self.assertEqual(current['generation']['status'], 'ready', current)
                self.assertTrue(current['prepared'])

                status, live = service.action(run_id, 'frontend-launch', {})
                self.assertEqual(status, 200)
                self.assertTrue(live['running'])
                with urlopen(f"http://127.0.0.1:{live['port']}/api/workbench/plugins", timeout=5) as resp:
                    self.assertEqual(resp.status, 200)

                status, stopped = service.action(run_id, 'frontend-stop', {})
                self.assertEqual(status, 200)
                self.assertFalse(stopped['running'])
            finally:
                service._frontend.stop_all()


if __name__ == '__main__':
    unittest.main()
