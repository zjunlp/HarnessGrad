"""Offline contract and identity regressions for the native Claude Code adapter."""
import importlib.util,json,os,shutil,struct
from pathlib import Path
import pytest
ROOT=Path(__file__).resolve().parents[2];BASE=ROOT/'base_harness/claude-code'
def load(name):
 s=importlib.util.spec_from_file_location('_claude_test_'+name,BASE/(name+'.py'));m=importlib.util.module_from_spec(s);s.loader.exec_module(m);return m

def test_native_events_preserve_tools_and_unknown_cache():
 rows=[];t=load('agent').ClaudeTrace(rows.append)
 t.feed('\n'.join(map(json.dumps,[{'type':'assistant','message':{'content':[{'type':'tool_use','id':'tool1','name':'Bash','input':{'command':'echo alpha'}}]}},{'type':'user','message':{'content':[{'type':'tool_result','tool_use_id':'tool1','content':'alpha'}]}},{'type':'result','subtype':'success','usage':{'input_tokens':2,'output_tokens':3},'result':'alpha'}])))
 action=next(x for x in rows if x.get('command'));assert action['command']=='Bash' and action['observation']['returncode'] is None
 u=next(x['usage'] for x in rows if 'usage' in x);assert u['cache_read_input_tokens'] is None and u['native_presence']['cache_read_input_tokens'] is False and u['provider_presence']['cache_read_input_tokens'] is None and u['calls'] is None

def test_subagent_usage_is_not_assumed_complete():
 rows=[];t=load('agent').ClaudeTrace(rows.append);t.feed(json.dumps({'type':'assistant','parent_tool_use_id':'parent','message':{'content':[]}}));t.feed(json.dumps({'type':'result','usage':{'input_tokens':5,'output_tokens':1,'cache_read_input_tokens':0}}));u=rows[-1]['usage'];assert u['scope']=='subagent_usage_unverified' and u['cache_read_input_tokens'] is None and u['reported_native_result']['cache_read_input_tokens']==0

def test_candidate_cannot_replace_model_or_auth(tmp_path):
 r=load('resources');(tmp_path/'candidate').mkdir();(tmp_path/'out').mkdir();(tmp_path/'candidate/settings.json').write_text('{"env":{"ANTHROPIC_BASE_URL":"elsewhere"}}')
 with pytest.raises(ValueError,match='identity'):r.stage(tmp_path/'candidate',tmp_path/'out','frozen')

def test_unsafe_resources_are_refused(tmp_path):
 r=load('resources');c=tmp_path/'c';c.mkdir();o=tmp_path/'o';o.mkdir();outside=tmp_path/'private';outside.write_text('secret');(c/'CLAUDE.md').symlink_to(outside)
 with pytest.raises(ValueError,match='symlinks'):r.stage(c,o,'frozen')

def test_manifest_and_surface_classification():
 from tools.validate_harness import validate
 assert validate(BASE,smoke=False)==[]

def test_cli_instruction_is_not_rewritten_for_native_slash_command():
 a=load('agent');assert a.task_prompt({'cli_task':'/plugin:command arg'})=='/plugin:command arg'
 assert a.submission_paths({'goal':'go'}) is None

def test_child_result_cannot_become_parent_answer_or_double_usage():
 rows=[];t=load('agent').ClaudeTrace(rows.append);t.feed(json.dumps({'type':'result','parent_tool_use_id':'child','subtype':'success','result':'child answer','usage':{'input_tokens':3,'output_tokens':1}}));assert t.result is None and not [x for x in rows if 'usage' in x]

def test_native_synthesized_cache_zero_does_not_prove_provider_presence():
 rows=[];t=load('agent').ClaudeTrace(rows.append);t.feed(json.dumps({'type':'result','subtype':'success','result':'ok','usage':{'input_tokens':3,'output_tokens':1,'cache_read_input_tokens':0}}));u=rows[-1]['usage'];assert u['cache_read_input_tokens'] is None and u['raw']['cache_read_input_tokens']==0 and u['native_presence']['cache_read_input_tokens'] and u['provider_presence']['cache_read_input_tokens'] is None

def test_result_without_native_usage_is_explicitly_unknown():
 rows=[];t=load('agent').ClaudeTrace(rows.append);t.feed(json.dumps({'type':'result','subtype':'success','result':'ok'}));u=rows[-1]['usage'];assert u['input_tokens'] is None and u['scope']=='native_result_usage_unreported'

def test_candidate_env_cannot_override_child_selector(tmp_path):
 r=load('resources');c=tmp_path/'c';c.mkdir();o=tmp_path/'o';o.mkdir();(c/'settings.json').write_text('{"env":{"CLAUDE_CODE_SUBAGENT_MODEL":"other"}}')
 with pytest.raises(ValueError,match='identity'):r.stage(c,o,'frozen')

@pytest.mark.parametrize('value',['nan','inf','-1','0'])
def test_deadline_must_be_finite_positive(value):
 with pytest.raises(ValueError,match='finite and positive'):load('agent').limits({'HG_AGENT_DEADLINE_S':value})

def test_task_output_budget_uses_platform_value():
 a=load('agent');assert a.limits({'HG_AGENT_MAX_OUTPUT_TOKENS':'512'})[2]==512
 assert a.limits({'HG_AGENT_MAX_TOKENS':'600'})[2]==600
 with pytest.raises(ValueError,match='positive'):a.limits({'HG_AGENT_MAX_OUTPUT_TOKENS':'0'})

def test_bound_native_content_change_is_rejected(tmp_path):
 import tempfile
 r=load('claude_runtime')
 with tempfile.TemporaryDirectory(prefix='hg-claude-binding-',dir='/var/tmp') as d:
  root=Path(d);binary=root/'claude';header=bytearray(64);header[:5]=b'\x7fELF\x02';header[18:20]=b'>\0';binary.write_bytes(header);binary.chmod(0o755)
  # Authored native-header fixture verifies admission only; no execution.
  record=r.installation(binary,version='2.1.201');candidate=root/'candidate';candidate.mkdir();(candidate/'harness.json').write_text(json.dumps({'runtime_paths':record['runtime_paths'],r.RECORD:record}));assert r.resolve(candidate,{})==record
  binary.write_bytes(bytes(header)+b'changed')
  with pytest.raises(ValueError,match='changed'):r.resolve(candidate,{})

def test_incomplete_binding_version_never_executes_a_program(tmp_path):
 r=load('claude_runtime');(tmp_path/'harness.json').write_text(json.dumps({'runtime_paths':[],r.RECORD:{'schema':1,'runtime_paths':[],'version':None,'argv':['/unexpected/program']}}))
 with pytest.raises(ValueError,match='version'):r.resolve(tmp_path,{})
