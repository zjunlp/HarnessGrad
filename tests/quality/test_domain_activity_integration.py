"""Offline coverage of the private activity journal at the worker entry point."""
import json

import pytest

from harnessgrad.customization.workflow import agents, tool_runtime, worker
from harnessgrad.customization.workflow.contracts import read_json
from harnessgrad.customization.workflow.store import atomic
from methods.endpoint_client import EndpointError
from test_domain_web_research import Script, tool, tool_exchanges


API_KEY = "private-activity-fixture-key"


def agent_job(tmp_path, monkeypatch, client, *, model="activity-fixture",
              base_url="http://127.0.0.1:1/v1", tool_policy=None):
    monkeypatch.setenv("HG_CUSTOMIZATION_MODEL", model)
    monkeypatch.setenv("HG_CUSTOMIZATION_BASE_URL", base_url)
    monkeypatch.setenv("HG_CUSTOMIZATION_API_KEY", API_KEY)
    monkeypatch.delenv("HG_CUSTOMIZATION_RESPONSE_FORMAT", raising=False)
    monkeypatch.delenv("HG_CUSTOMIZATION_THINKING", raising=False)
    invoke = agents.invoke
    monkeypatch.setattr(agents, "invoke", lambda role, context, **options:
                        invoke(role, context, client=client, **options))

    directory = tmp_path / "run" / "jobs" / "build"
    payload = {"role": "build", "timeout": 10, "context": {"goal": "Compare synthetic readings."}}
    if tool_policy is not None:
        payload["tool_policy"] = tool_policy
    atomic(directory / "request.json", {"kind": "agent", "payload": payload})
    return directory


def activity_events(directory):
    return [json.loads(line) for line in (directory / "activity.jsonl").read_text().splitlines()]


def event(records, name):
    result, = [record for record in records if record["event"] == name]
    return result


def test_worker_reads_final_qwen_message_and_preserves_native_search(tmp_path, monkeypatch):
    # Reconstruct the observed qwen4-35b-a3b item order and exact message text.
    # The query and source here are representative fixture data.
    progress = 'Running the search on oceanservice.noaa.gov for "What is a tide?" now.'
    final = '{"ok":true}'
    query = "What is a tide?"
    source_url = "https://docs.example/tides"

    class NativeClient:
        def request_json(self, *, path, body, deadline):
            assert path == "responses"
            assert body["model"] == "qwen4-35b-a3b"
            return {
                "status": "completed",
                "output": [
                    {"type": "reasoning", "status": "completed"},
                    {"type": "message", "role": "assistant", "status": "completed",
                     "content": [{"type": "output_text", "text": progress, "annotations": []}]},
                    {"type": "web_search_call", "status": "completed", "action": {
                        "type": "search", "queries": [query],
                        "sources": [{"url": source_url, "title": "Tidal patterns"}],
                    }},
                    {"type": "message", "role": "assistant", "status": "completed",
                     "content": [{"type": "output_text", "text": final, "annotations": []}]},
                ],
                "usage": {"input_tokens": 1485, "output_tokens": 198},
            }, 1

    directory = agent_job(tmp_path, monkeypatch, NativeClient(), model="qwen4-35b-a3b",
                          base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",
                          tool_policy={"web_research": {"allowed_domains": ["docs.example"]}})
    assert worker.main([str(directory)]) == 0
    assert read_json(directory / "result.json")["output"]["reply"] == {"ok": True}

    records = activity_events(directory)
    reply = event(records, "model_reply")
    response = event(records, "native_response")
    search = event(records, "native_search")
    assert reply["text"] == final
    assert reply["call"] == response["call"] == search["call"] == 1
    assert [(item["index"], item["type"]) for item in response["items"]] == [
        (0, "reasoning"), (1, "message"), (2, "web_search_call"), (3, "message"),
    ]
    assert response["final_message_index"] == 3
    assert event(records, "agent_finished")["status"] == "completed"
    evidence = read_json(directory / "search-results" / f"{search['search_id']}.json")
    assert evidence["queries"] == [query]
    result, = evidence["results"]
    assert result["url"] == source_url


def test_worker_preserves_unparseable_model_text_and_links_native_search(tmp_path, monkeypatch):
    raw_text = '未按 JSON 格式回复\nFixture credential: ' + API_KEY + '\n{"ok":true'

    class NativeClient:
        requests = 0

        def request_json(self, *, path, body, deadline):
            assert path == "responses"
            self.requests += 1
            output = [{"type": "message", "role": "assistant",
                       "content": [{"type": "output_text", "text": raw_text}]}]
            assert self.requests == 1
            assert any(spec["type"] == "web_search" for spec in body["tools"])
            output.insert(0, {"type": "web_search_call", "status": "completed", "action": {
                "type": "search", "queries": ["Synthetic observation methods"],
                "sources": [{"url": "https://docs.example/guide", "title": "Fixture guide"}],
            }})
            return {
                "status": "completed", "output": output,
                "usage": {"input_tokens": 7, "output_tokens": 3},
                "provider_private_metadata": "provider-wire-body-fixture",
            }, 1

    directory = agent_job(tmp_path, monkeypatch, NativeClient(), model="gpt-6-luna",
                          base_url="https://api.openai.com/v1",
                          tool_policy={"web_research": {"allowed_domains": ["docs.example"]}})
    assert worker.main([str(directory)]) == 1
    receipt = read_json(directory / "result.json")
    assert receipt["status"] == "failed"
    assert receipt["diagnostics"]["failure"] == "invalid_json"
    assert receipt["diagnostics"]["json_recovery"] == "invalid_or_incomplete_container"
    assert receipt["output"]["usage"]["logical_calls"] == 1
    assert "未按 JSON 格式回复" not in json.dumps(receipt, ensure_ascii=False)
    assert API_KEY not in json.dumps(receipt)

    path = directory / "activity.jsonl"
    log = path.read_text()
    assert API_KEY not in log
    assert "provider-wire-body-fixture" not in log
    records = activity_events(directory)
    start = event(records, "agent_started")
    assert start["role"] == "build"
    assert start["model"] == "gpt-6-luna"
    assert start["timeout_s"] == 10
    assert start["system_prompt"]
    request, = [record for record in records if record["event"] == "model_request"]
    reply, = [record for record in records if record["event"] == "model_reply"]
    failure, = [record for record in records if record["event"] == "model_error"]
    search = event(records, "native_search")
    finish = event(records, "agent_finished")
    assert reply["text"].startswith("未按 JSON 格式回复\nFixture credential: ")
    assert reply["text"].endswith('{"ok":true')
    assert API_KEY not in reply["text"]
    assert reply["usage"]["prompt_tokens"] == 7
    assert reply["diagnostics"]["finish_reason"] == "stop"
    assert failure["diagnostics"]["failure"] == "invalid_json"
    assert request["call"] == reply["call"] == failure["call"] == search["call"]
    assert start["sequence"] < request["sequence"] < reply["sequence"] < finish["sequence"]
    assert reply["sequence"] < search["sequence"] < finish["sequence"]
    assert finish["status"] == "failed"
    evidence = read_json(directory / "search-results" / f"{search['search_id']}.json")
    assert search["result_count"] == len(evidence["results"]) == 1
    assert evidence["results"][0]["url"] == "https://docs.example/guide"
    assert "https://docs.example/guide" not in log
    assert worker.main([str(directory)]) == 0
    assert path.read_text() == log


@pytest.mark.parametrize("tool_followup,deadline_exhausted,expected", [
    (False, True, "build_timeout"),
    (True, True, "build_timeout"),
    (True, False, "tool_followup_failed"),
])
def test_worker_classifies_build_transport_deadline(tmp_path, monkeypatch, tool_followup,
                                                    deadline_exhausted, expected):
    search_id = "a" * 32
    message = ("method endpoint deadline prevents retry after 1 attempt(s)" if deadline_exhausted
               else "method endpoint transport failed after 1 attempt(s)")

    class NativeClient:
        def request_json(self, *, path, body, deadline):
            assert path == "responses"
            exchanges = tool_exchanges(body["input"])
            if tool_followup and not exchanges:
                call = tool("read_search_results", search_id=search_id, length=100)
                return {"status": "completed", "usage": {"input_tokens": 7, "output_tokens": 3},
                        "output": [call.item("call-1", responses=True)]}, 1
            if tool_followup:
                (name, exchange), = exchanges
                assert name == "read_search_results" and "result" in exchange
            raise EndpointError(message, attempts=1, deadline_exhausted=deadline_exhausted)

    directory = agent_job(tmp_path, monkeypatch, NativeClient(), model="qwen4-35b-a3b",
                          base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",
                          tool_policy={"web_research": {"allowed_domains": ["docs.example"]}})
    if tool_followup:
        atomic(directory / "search-results" / f"{search_id}.json", {"search_id": search_id})
    assert worker.main([str(directory)]) == 1

    receipt = read_json(directory / "result.json")
    assert receipt["status"] == "failed"
    assert receipt["diagnostics"]["failure"] == expected
    cause = receipt["diagnostics"]["request_failure"]
    assert cause["type"] == "EndpointError"
    assert cause["message"] == message
    assert cause.get("deadline_exhausted", False) is deadline_exhausted
    assert not cause["response_received"] and cause["transport_attempts"] == 1
    usage = receipt["output"]["usage"]
    assert usage["logical_calls"] == usage["transport_attempts"] == (2 if tool_followup else 1)
    assert len(usage["calls"]) == int(tool_followup)
    if tool_followup:
        assert usage["calls"][0]["completion_tokens"] == 3
    assert event(activity_events(directory), "model_error")["diagnostics"]["message"] == message


@pytest.mark.parametrize("reason,tool_followup", [("max_output_tokens", True), (API_KEY, False)])
def test_worker_records_provider_incomplete_response(tmp_path, monkeypatch, reason, tool_followup):
    search_id = "a" * 32
    raw_text = '{"fixture":"private-partial-reply"}'
    usage = {"input_tokens": 7, "output_tokens": 3}

    class NativeClient:
        def request_json(self, *, path, body, deadline):
            assert path == "responses"
            exchanges = tool_exchanges(body["input"])
            if tool_followup and not exchanges:
                call = tool("read_search_results", search_id=search_id, length=100)
                return {"status": "completed", "usage": usage, "output": [
                    call.item("call-1", responses=True),
                ]}, 1
            if tool_followup:
                (name, exchange), = exchanges
                assert name == "read_search_results" and "result" in exchange
            return {
                "status": "incomplete", "usage": usage, "incomplete_details": {"reason": reason},
                "output": [
                    {"type": "web_search_call", "status": "completed", "action": {
                        "type": "search", "queries": ["Synthetic references"],
                        "sources": [{"url": "https://docs.example/guide"}],
                    }},
                    {"type": "message", "role": "assistant", "status": "incomplete",
                     "content": [{"type": "output_text", "text": raw_text}]},
                ],
            }, 1

    directory = agent_job(tmp_path, monkeypatch, NativeClient(), model="qwen4-35b-a3b",
                          base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",
                          tool_policy={"web_research": {"allowed_domains": ["docs.example"]}})
    if tool_followup:
        atomic(directory / "search-results" / f"{search_id}.json", {"search_id": search_id})
    assert worker.main([str(directory)]) == 1

    receipt = read_json(directory / "result.json")
    assert receipt["status"] == "failed"
    diagnostics = receipt["diagnostics"]
    assert diagnostics["failure"] == "incomplete_response"
    if tool_followup:
        assert diagnostics["incomplete_reason"] == "max_output_tokens"
        assert diagnostics["finish_reason"] == "length"
    else:
        assert "incomplete_reason" not in diagnostics
        assert diagnostics["finish_reason"] is None
    calls = receipt["output"]["usage"]["calls"]
    assert [call["completion_tokens"] for call in calls] == [3] * (2 if tool_followup else 1)
    assert "private-partial-reply" not in json.dumps(receipt)
    assert API_KEY not in json.dumps(receipt)

    records = activity_events(directory)
    reply = [record for record in records if record["event"] == "model_reply"][-1]
    assert reply["text"] == raw_text
    assert reply["diagnostics"]["failure"] == "incomplete_response"
    if tool_followup:
        assert "result" in event(records, "tool_exchange")["exchange"]
    search = event(records, "native_search")
    assert search["call"] == reply["call"]
    evidence = read_json(directory / "search-results" / f"{search['search_id']}.json")
    assert evidence["queries"] == ["Synthetic references"]
    assert API_KEY not in (directory / "activity.jsonl").read_text()


def test_worker_retains_full_tool_result_when_model_context_summarizes_it(tmp_path, monkeypatch):
    value = "tool output " + "x" * agents.TOOL_HISTORY_BYTES + " end"
    call = tool("run_shell", command="synthetic-tool-command")
    final = {"questions": []}

    class Tools:
        definitions = ({"name": "run_shell", "description": "Run a command.",
                        "parameters": {"type": "object"}},)
        web_policy = None
        research_sources = []

        def __init__(self, *args, **kwargs):
            pass

        def call(self, name, arguments, *, timeout):
            assert name == call.name and arguments == call.arguments and timeout > 0
            return {"stdout": value}

    def finish(context):
        (name, exchange), = context.exchanges
        assert name == call.name and "exceeded" in exchange["error"]
        assert value not in repr(exchange)
        return final

    monkeypatch.setattr(tool_runtime, "ToolRuntime", Tools)
    directory = agent_job(tmp_path, monkeypatch, Script(lambda _: call, finish), tool_policy={})
    assert worker.main([str(directory)]) == 0
    records = activity_events(directory)
    first, last = (record for record in records if record["event"] == "model_reply")
    logged = event(records, "tool_exchange")
    assert logged["call"] == first["call"]
    assert first["sequence"] < logged["sequence"] < last["sequence"]
    assert first["invocation"] == logged["invocation"] == last["invocation"]
    assert logged["exchange"]["tool_call"] == {"name": call.name, "arguments": call.arguments}
    assert logged["exchange"]["result"] == {"stdout": value}
    assert json.loads(last["text"]) == final
    assert event(records, "agent_finished")["status"] == "completed"
    assert read_json(directory / "result.json")["output"]["reply"] == final
