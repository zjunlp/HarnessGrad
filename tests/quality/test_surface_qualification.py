"""Qualification refuses edited-but-unloaded and unproven native surfaces."""
from pathlib import Path
import json, os, sys
import pytest
from tools.harness_surface_qualification import runner


def plan():
    return {'schema': runner.SCHEMA, 'harness': 'example',
            'surfaces': [{'id':'instructions','paths':['AGENTS.md'],
                          'instruction':'Change instructions to produce an observable native marker.',
                          'marker':'qualification-instructions'}],
            'checks':[{'id':'native','argv':['python','probe.py','{candidate}','{phase}','{receipt}'],
                       'surfaces':['instructions'],'receipt':'receipt.json'}]}


def test_uncovered_surface_is_not_a_qualification_plan():
    p=plan(); p['checks'][0]['surfaces']=[]
    with pytest.raises(ValueError,match='every surface'):
        runner.validate_plan(p)


@pytest.mark.parametrize('bad',['../AGENTS.md','/home/user/AGENTS.md','a\\b'])
def test_resource_patterns_cannot_address_external_files(bad):
    p=plan();p['surfaces'][0]['paths']=[bad]
    with pytest.raises(ValueError,match='candidate-relative'):
        runner.validate_plan(p)


def test_marker_in_unchanged_file_does_not_count_as_edit(tmp_path):
    (tmp_path/'AGENTS.md').write_text('qualification-instructions')
    proof=runner.changed_surface_evidence(plan(),tmp_path,[])
    assert proof['complete'] is False
    assert proof['surfaces']['instructions']['status']=='missing_edit'


def test_adapter_rewrite_is_not_an_allowed_extension_edit(tmp_path):
    (tmp_path/'AGENTS.md').write_text('qualification-instructions')
    proof=runner.changed_surface_evidence(plan(),tmp_path,['AGENTS.md','agent.py'])
    assert proof['complete'] is False
    assert proof['unexpected_changes']==['agent.py']


def receipt(status='passed'):
    return {'execution_kind':'native','runtime':{'executable_sha256':'a'*64},
            'surfaces':{'instructions':{'status':status,'evidence':['native request captured']}}}


def test_native_pass_requires_effect_and_executable_identity():
    r=receipt();r['surfaces']['instructions']['evidence']=[]
    with pytest.raises(ValueError,match='native effect'):
        runner.validate_native_receipt(r,['instructions'])
    r=receipt();r['runtime']={}
    with pytest.raises(ValueError,match='executable identity'):
        runner.validate_native_receipt(r,['instructions'])


def test_baseline_must_show_marker_absence():
    with pytest.raises(ValueError,match='native effect'):
        runner.validate_native_receipt(receipt(),['instructions'],'baseline')
    runner.validate_native_receipt(receipt('absent'),['instructions'],'baseline')


def test_meta_environment_excludes_task_model_credentials(monkeypatch):
    monkeypatch.setenv('HG_AGENT_API_KEY','task-secret')
    monkeypatch.setenv('OTHER_VENDOR_API_KEY','unrelated-secret')
    with runner.meta_environment({'DEEPSEEK_API_KEY':'meta-secret','HG_AGENT_API_KEY':'bad','HG_DSH_ROOT':'/runtime'},120):
        assert os.environ['DEEPSEEK_API_KEY']=='meta-secret'
        assert 'HG_AGENT_API_KEY' not in os.environ
        assert 'OTHER_VENDOR_API_KEY' not in os.environ
    assert os.environ['HG_AGENT_API_KEY']=='task-secret'


def test_native_nonzero_cannot_be_hidden_by_receipt(tmp_path):
    script=tmp_path/'probe.py'
    script.write_text('import sys\nraise SystemExit(4)\n')
    p=plan();p['checks'][0]['argv']=[sys.executable,str(script)]
    with pytest.raises(RuntimeError,match='native.*baseline'):
        runner.run_native_checks(p,tmp_path,tmp_path/'results',phase='baseline')
    row=json.loads((tmp_path/'results/checks.json').read_bytes())[0]
    assert row['exit_code']==4


def test_started_cli_failure_retains_usage_unknown_and_launch_evidence(tmp_path,monkeypatch):
    monkeypatch.syspath_prepend(str(runner.ROOT/'methods'))
    import cli_improver
    from harnessgrad.improvers import resolver
    source=tmp_path/'source';source.mkdir();(source/'harness.json').write_text('{}')
    p=tmp_path/'plan.json';p.write_text(json.dumps(plan()))
    private=tmp_path/'environment.json';private.write_text('{}')
    class StartedFailure(RuntimeError):
        execution_started=True
        observed_transcript='dsh-usage {"input_tokens":100,"output_tokens":20,"total_tokens":120}\n'
        capture_complete=False
        transcript_archive={'complete':False,'coverage':'partial'}
    monkeypatch.setattr(runner,'run_native_checks',lambda *a,**k:[])
    monkeypatch.setattr(resolver,'resolve',lambda **k:{'ok':True,'argv_style':'dsh','model':'deepseek-v4.1-flash-1017'})
    def fail(*a,**k):raise StartedFailure('started then archive failed')
    monkeypatch.setattr(cli_improver,'propose',fail)
    out=tmp_path/'attempt'
    with pytest.raises(StartedFailure):runner.qualify(p,source,out,private)
    receipt=json.loads((out/'attempt.json').read_bytes())
    assert receipt['paid_meta_execution_started'] is True
    assert receipt['usage']['complete'] is False
    assert receipt['cost_usd'] is None
    assert receipt['transcript_archive']['complete'] is False


def test_fixed_native_controls_reject_post_dispatch_mutation(tmp_path):
    script=tmp_path/'control.py';script.write_text('from pathlib import Path\nROOT=Path(__file__).resolve().parents[2]\nprint("fixed-control")\n')
    p=plan();p['checks'][0]['argv']=[sys.executable,str(script)]
    out=tmp_path/'attempt';out.mkdir()
    effective,records=runner.freeze_controls(p,out)
    pinned=Path(effective['checks'][0]['argv'][1])
    assert pinned.read_text().splitlines()[1]=='ROOT = Path('+repr(str(runner.ROOT))+')'
    script.write_text('raise RuntimeError("concurrent change")\n')
    runner.verify_controls(records)  # The original source may evolve; frozen bytes cannot.
    pinned.chmod(0o600);pinned.write_text('print("tampered")\n')
    with pytest.raises(RuntimeError,match='verifier changed'):
        runner.verify_controls(records)


def test_evidence_output_cannot_recursively_copy_inside_source(tmp_path):
    source=tmp_path/'source';source.mkdir();(source/'harness.json').write_text('{}')
    p=tmp_path/'plan.json';p.write_text(json.dumps(plan()));private=tmp_path/'private.json';private.write_text('{}')
    with pytest.raises(ValueError,match='outside the source'):
        runner.qualify(p,source,source/'attempt',private)
