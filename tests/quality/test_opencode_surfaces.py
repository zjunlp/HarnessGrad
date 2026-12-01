"""Versioned native OpenCode resource loading and identity boundaries."""
import importlib.util
import json
from pathlib import Path
import pytest

ROOT=Path(__file__).resolve().parents[2]
P=ROOT/'base_harness/opencode/surface_runtime.py'
spec=importlib.util.spec_from_file_location('opencode_surfaces',P)
helper=importlib.util.module_from_spec(spec);spec.loader.exec_module(helper)

def candidate(tmp_path):
    p=tmp_path/'candidate';p.mkdir();return p

def test_owned_native_files_and_modes_are_staged_with_digests(tmp_path):
    src=candidate(tmp_path);(src/'AGENTS.md').write_text('candidate instruction')
    d=src/'.opencode/skills/test';d.mkdir(parents=True);(d/'SKILL.md').write_text('native skill')
    server=src/'.opencode/servers/probe.py';server.parent.mkdir();server.write_text('print(1)');server.chmod(0o755)
    (src/'opencode.json').write_text(json.dumps({'instructions':['instructions/output.md'],'mcp':{'probe':{'command':['python3','./servers/probe.py']}}}))
    dest=tmp_path/'runtime/config';r=helper.prepare(src,dest,{'model':'platform/model'},'1')
    assert (dest/'AGENTS.md').read_text()=='candidate instruction'
    assert (dest/'skills/test/SKILL.md').read_text()=='native skill'
    assert (dest/'servers/probe.py').stat().st_mode & 0o111
    cfg=json.loads((dest/'opencode.json').read_bytes())
    assert str(dest/'instructions/output.md') in cfg['instructions']
    assert cfg['mcp']['probe']['command'][1]==str(dest/'servers/probe.py')
    assert r['config']['model']=='platform/model'
    assert set(r['files'])=={'AGENTS.md','.opencode/skills/test/SKILL.md','.opencode/servers/probe.py','opencode.json'}
    assert dest.stat().st_mode & 0o222 == 0

def test_platform_model_provider_and_step_budget_cannot_be_replaced(tmp_path):
    for i,config in enumerate([{'model':'other'},{'providers':{}},{'agent':{'build':{'steps':1000}}},{'agents':{'child':{'model':'other'}}}]):
        src=tmp_path/str(i);src.mkdir();(src/'opencode.json').write_text(json.dumps(config))
        with pytest.raises(ValueError):helper.prepare(src,tmp_path/('out'+str(i)),{},'1')

def test_dangling_instruction_and_resource_symlinks_are_rejected(tmp_path):
    src=candidate(tmp_path);(src/'AGENTS.md').symlink_to(tmp_path/'missing')
    with pytest.raises(ValueError):helper.prepare(src,tmp_path/'dest',{},'1')
    (src/'AGENTS.md').unlink();d=src/'.opencode/skills';d.mkdir(parents=True);(d/'SKILL.md').symlink_to(tmp_path/'missing')
    with pytest.raises(ValueError):helper.prepare(src,tmp_path/'dest2',{},'1')

def test_instruction_paths_cannot_escape_candidate_resources(tmp_path):
    for i,entry in enumerate(['../private.md','/outside/private.md']):
        src=tmp_path/str(i);src.mkdir();(src/'opencode.json').write_text(json.dumps({'instructions':[entry]}))
        with pytest.raises(ValueError):helper.prepare(src,tmp_path/('out'+str(i)),{},'1')

def test_nested_mcp_v2_local_script_is_relocated(tmp_path):
    src=candidate(tmp_path);d=src/'.opencode/servers';d.mkdir(parents=True);(d/'probe.py').write_text('pass');(src/'opencode.json').write_text(json.dumps({'mcp':{'servers':{'probe':{'command':['python3','./servers/probe.py']}}}}))
    dst=tmp_path/'runtime';helper.prepare(src,dst,{},'2');config=json.loads((dst/'opencode.json').read_bytes())
    assert config['mcp']['servers']['probe']['command'][1]==str(dst/'servers/probe.py')

def test_agent_markdown_cannot_change_model_or_budget(tmp_path):
    src=candidate(tmp_path);d=src/'.opencode/agents';d.mkdir(parents=True);(d/'child.md').write_text('---\nmodel: other\n---\nprivate prompt')
    with pytest.raises(ValueError):helper.prepare(src,tmp_path/'runtime',{},'1')

@pytest.mark.parametrize('head',['"model": other','{model: other}','steps: 999','"maxSteps": 999'])
def test_quoted_and_flow_yaml_keys_cannot_change_identity(tmp_path,head):
    src=candidate(tmp_path);d=src/'.opencode/agents';d.mkdir(parents=True);(d/'child.md').write_text('---\n'+head+'\n---\nprompt')
    with pytest.raises(ValueError,match='platform model or step budget'):helper.prepare(src,tmp_path/'runtime',{},'1')

def test_frontmatter_missing_yaml_parser_fails_explicitly(tmp_path,monkeypatch):
    import builtins
    src=candidate(tmp_path);d=src/'.opencode/agents';d.mkdir(parents=True);(d/'child.md').write_text('---\nmode: subagent\n---\nprompt')
    old=builtins.__import__
    def no_yaml(name,*a,**kw):
        if name=='yaml':raise ImportError('test missing dependency')
        return old(name,*a,**kw)
    monkeypatch.setattr(builtins,'__import__',no_yaml)
    with pytest.raises(ValueError,match='PyYAML is required'):helper.prepare(src,tmp_path/'runtime',{},'1')

@pytest.mark.parametrize('argument',['./servers/probe.py','servers/probe.py','.opencode/servers/probe.py'])
def test_owned_script_relative_spellings_survive_relocation(tmp_path,argument):
    src=candidate(tmp_path);d=src/'.opencode/servers';d.mkdir(parents=True);(d/'probe.py').write_text('pass')
    (src/'opencode.json').write_text(json.dumps({'mcp':{'probe':{'command':['python3',argument]}}}))
    out=tmp_path/'task-state/config';helper.prepare(src,out,{},'1')
    assert json.loads((out/'opencode.json').read_bytes())['mcp']['probe']['command']==['python3',str(out/'servers/probe.py')]

def test_unpaired_or_mismatched_dependency_lock_is_rejected(tmp_path):
    src=candidate(tmp_path);d=src/'.opencode';d.mkdir();(d/'package.json').write_text(json.dumps({'dependencies':{'@opencode-ai/plugin':'1.19.5'}}))
    with pytest.raises(ValueError,match='together'):helper.prepare(src,tmp_path/'runtime',{},'1')
    (d/'package-lock.json').write_text(json.dumps({'lockfileVersion':3,'packages':{'':{'dependencies':{'@opencode-ai/plugin':'different'}}}}))
    with pytest.raises(ValueError,match='declarations differ'):helper.prepare(src,tmp_path/'runtime',{},'1')

def test_complete_locked_dependencies_select_explicit_native_install_mode(tmp_path):
    src=candidate(tmp_path);d=src/'.opencode';d.mkdir();deps={'@opencode-ai/plugin':'1.19.5'}
    (d/'package.json').write_text(json.dumps({'dependencies':deps}))
    (d/'package-lock.json').write_text(json.dumps({'lockfileVersion':3,'packages':{'':{'dependencies':deps},'node_modules/@opencode-ai/plugin':{'version':'1.19.5','integrity':'sha512-test'}}}))
    out=tmp_path/'runtime';receipt=helper.prepare(src,out,{},'1')
    assert receipt['native_dependency_install'] is True
    assert out.stat().st_mode & 0o200

@pytest.mark.parametrize('config', [{'commands':{'x':{'model':'other'}}},{'command':{'x':{'variant':'other'}}}])
def test_command_json_cannot_select_another_model(tmp_path,config):
    src=candidate(tmp_path);(src/'opencode.json').write_text(json.dumps(config))
    with pytest.raises(ValueError,match='platform model'):helper.prepare(src,tmp_path/'runtime',{},'1')

def test_unqualified_v2_lsp_and_obsolete_tools_fail_clearly(tmp_path):
    src=candidate(tmp_path);(src/'opencode.json').write_text(json.dumps({'lsp':{'probe':{'command':['probe']}}}))
    with pytest.raises(ValueError,match='LSP resource execution is not qualified'):helper.prepare(src,tmp_path/'a',{},'2',version='2.4.1')
    (src/'opencode.json').write_text('{}');d=src/'.opencode/tools';d.mkdir(parents=True);(d/'probe.js').write_text('export default {}')
    with pytest.raises(ValueError,match='native plugin tool.transform'):helper.prepare(src,tmp_path/'b',{},'2',version='2.4.1')
