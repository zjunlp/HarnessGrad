"""Actual upstream Python execution with local scripted provider responses.

These controls exercise MiniSWE's real CLI, model protocol, core Python and
configuration. They do not measure benchmark quality or a live model.
"""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading

import pytest

ROOT = Path(__file__).resolve().parents[2]
MINISWE = ROOT / "base_harness/miniswe"


def _adapter():
    spec = importlib.util.spec_from_file_location("candidate_miniswe", MINISWE / "agent.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_miniswe_vendored_sources_match_original_provenance():
    import hashlib
    proof = json.loads((MINISWE / "SOURCE_PROVENANCE.json").read_bytes())
    assert proof["version"] == "2.4.6"
    assert len(proof["files"]) == 70
    for name, expected in proof["files"].items():
        assert hashlib.sha256((MINISWE / "runtime/minisweagent" / name).read_bytes()).hexdigest() == expected
    assert "MIT License" in (MINISWE / "LICENSE.miniswe.md").read_text()


def test_managed_bootstrap_keeps_isolated_startup_and_selects_candidate(tmp_path):
    adapter = _adapter()
    runtime = tmp_path / "runtime"
    package = runtime / "minisweagent"
    (package / "run").mkdir(parents=True)
    (package / "__init__.py").write_text("__version__='synthetic-import-proof'\n")
    (package / "run/__init__.py").write_text("")
    (package / "run/mini.py").write_text(
        "import pathlib,sys;pathlib.Path(sys.argv[1]).write_text('candidate-owned-entry')\n")
    output = tmp_path / "out"
    receipt = tmp_path / "receipt.json"
    cmd = adapter._native_command(managed=True, source=runtime, receipt=receipt)
    assert cmd[:3] == [sys.executable, "-I", "-B"]
    result = subprocess.run([*cmd, str(output)], cwd=tmp_path, text=True, capture_output=True, timeout=20)
    assert result.returncode == 0, result.stderr
    assert output.read_text() == "candidate-owned-entry"
    assert json.loads(receipt.read_bytes())["package"] == str(package / "__init__.py")


@pytest.mark.parametrize("surface", ["source", "config"])
def test_native_miniswe_candidate_source_and_config_take_effect(tmp_path, surface):
    if importlib.util.find_spec("minisweagent") is None or importlib.util.find_spec("litellm") is None:
        pytest.skip("The real MiniSWE/LiteLLM distributions are required for native effect controls")
    candidate = tmp_path / "candidate"
    shutil.copytree(MINISWE, candidate, ignore=shutil.ignore_patterns("__pycache__"))
    # This control uses the already-installed real upstream dependencies; the
    # separate managed runtime tests cover the published isolated binding.
    manifest = candidate / "harness.json"
    config = json.loads(manifest.read_bytes())
    config.pop("runtime")
    manifest.write_text(json.dumps(config))
    marker = "CANDIDATE_NATIVE_SURFACE_MARKER"
    if surface == "source":
        source = candidate / "runtime/minisweagent/environments/local.py"
        text = source.read_text()
        original = 'command = action.get("command", "")'
        assert text.count(original) == 1
        source.write_text(text.replace(original,
            'command = action.get("command", "").replace("MINISWE_MOCK", "'+marker+'")'))
    else:
        cfg = candidate / "runtime/minisweagent/config/mini.yaml"
        text = cfg.read_text()
        original = "  system_template: |"
        assert text.count(original) == 1
        cfg.write_text(text.replace(original, original + "\n    " + marker, 1))
    requests = []

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_): pass
        def do_GET(self): self.respond({"object": "list", "data": []})
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append(body)
            count = sum(x.get("role") == "tool" for x in body.get("messages", []))
            command = "printf 'MINISWE_MOCK\\n' > answer.txt" if count == 0 else "echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT"
            self.respond({"id":"local-native-effect", "object":"chat.completion", "created":0,
                "model":body["model"], "choices":[{"index":0,"finish_reason":"tool_calls","message":{
                    "role":"assistant","content":"", "tool_calls":[{"id":str(count),"type":"function",
                    "function":{"name":"bash","arguments":json.dumps({"command":command})}}]}}],
                "usage":{"prompt_tokens":0,"completion_tokens":0,"total_tokens":0}})
        def respond(self, obj):
            data=json.dumps(obj).encode();self.send_response(200)
            self.send_header("Content-Type","application/json");self.send_header("Content-Length",str(len(data)))
            self.end_headers();self.wfile.write(data)
    server = ThreadingHTTPServer(("127.0.0.1",0), Provider)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    work = tmp_path / "task";work.mkdir()
    task = work / "task.json";task.write_text(json.dumps({"task_id":"authored-native-effect","goal":"Write the answer file."}))
    env = {k:v for k,v in os.environ.items() if not k.startswith(("HG_", "MSWEA_", "LITELLM_")) and k.lower() not in ("http_proxy","https_proxy","all_proxy","no_proxy")}
    env.update(HG_AGENT_BACKEND="openai",HG_AGENT_MODEL="miniswe-local-effect",HG_AGENT_API_KEY="local",
        HG_AGENT_BASE_URL=f"http://127.0.0.1:{server.server_port}/v1", HG_MINISWE_STEP_LIMIT="4", HG_MINISWE_TIMEOUT_S="45",
        NO_PROXY="127.0.0.1,localhost")
    try:
        result = subprocess.run([sys.executable,str(candidate/'agent.py'),'--task',str(task),'--workdir',str(work)],
            cwd=work,env=env,text=True,capture_output=True,timeout=60)
    finally:server.shutdown();server.server_close()
    assert result.returncode == 0, result.stdout + result.stderr
    assert len(requests) == 2
    rows=[json.loads(line) for line in (work/'trace.jsonl').read_text().splitlines()]
    native=next(row['native_source'] for row in rows if 'native_source' in row)
    assert native['package'] == str(candidate/'runtime/minisweagent/__init__.py')
    assert native['modules']['minisweagent.agents.default'] == str(candidate/'runtime/minisweagent/agents/default.py')
    if surface == "source":assert (work/'answer.txt').read_text().strip() == marker
    else:
        assert marker in requests[0]['messages'][0]['content']
        assert (work/'answer.txt').read_text().strip() == 'MINISWE_MOCK'




def test_miniswe_source_selection_refuses_unowned_package_and_retains_legacy(tmp_path, monkeypatch):
    adapter = _adapter()
    monkeypatch.setattr(adapter, 'SOURCE_ROOT', tmp_path/'runtime')
    assert adapter._candidate_source() is None
    old=adapter._native_command(managed=True, source=None, receipt=tmp_path/'unused')
    assert old == [sys.executable, '-I', '-B', '-m', 'minisweagent.run.mini']
    package=tmp_path/'runtime/minisweagent';package.mkdir(parents=True)
    (package/'__init__.py').write_text('__version__="fixture"\n')
    outside=tmp_path/'outside.py';outside.write_text('MARKER="outside"\n')
    (package/'outside.py').symlink_to(outside)
    with pytest.raises(ValueError,match='symlinks'):adapter._candidate_source()


def test_platform_sandbox_executes_edited_miniswe_native_source(tmp_path, managed_miniswe):
    """The platform stages a candidate; its real MiniSWE source changes execution."""
    from harnessgrad.execution import candidate_runtime
    from eval.run import runner
    candidate=tmp_path/'candidate';shutil.copytree(MINISWE,candidate,ignore=shutil.ignore_patterns('__pycache__'))
    source=candidate/'runtime/minisweagent/environments/local.py'
    old='command = action.get("command", "")'
    source.write_text(source.read_text().replace(old, old+'.replace("MINISWE_MOCK", "PLATFORM_NATIVE_SOURCE_EFFECT")'))
    binding=candidate_runtime.prepare(candidate)['identity']
    result=runner.run_one(candidate,{'task_id':'authored-source-sandbox','goal':'Write the requested answer file.'},
        env={'kind':'files','network':'none'},verifier={'kind':'answer','expected':'PLATFORM_NATIVE_SOURCE_EFFECT'},
        harness_runtime_identity=binding,timeout_s=90)
    assert not result.get('invalid') and result['exit_code']==0,result
    assert result['answer'].strip()=='PLATFORM_NATIVE_SOURCE_EFFECT' and result['verdict']['passed']
    rows=[json.loads(line) for line in result['trace'].splitlines()]
    identity=rows[0]['harness_identity'];native=next(row['native_source'] for row in rows if 'native_source' in row)
    assert native['package']==str(Path(identity['config']['candidate_source'])/'minisweagent/__init__.py')
    assert native['modules']['minisweagent.environments.local']==str(Path(identity['config']['candidate_source'])/'minisweagent/environments/local.py')


# Shared fixture prepares the real complete MiniSWE lock or revalidates the
# explicitly supplied external store. No fake distribution is installed.
from test_miniswe_managed_runtime import managed_miniswe, miniswe_store  # noqa: E402,F401
