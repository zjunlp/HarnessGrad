"""Actor output state and safe collection, independent of verification and service lifetime."""
from __future__ import annotations

from dataclasses import dataclass
import json
from urllib.parse import urlsplit

from eval.run import trial_evidence
from eval.run.outcomes import _invalid


PROTECTED_ADAPTERS = frozenset(("pi", "oh-my-pi", "hermes-agent", "opencode"))
PUBLIC_KEY_ENV = "HG_AGENT_PUBLIC_CREDENTIAL"


def protect_agent_output(adapter, env, *, platform_mock=False, editing=False):
    """Project the platform's credential classification into the actor environment."""
    env.pop(PUBLIC_KEY_ENV, None)
    if not editing and adapter not in PROTECTED_ADAPTERS:
        return None
    key = env.get("HG_AGENT_API_KEY")
    if platform_mock or (key == "local" and _public_local_endpoint(env.get("HG_AGENT_BASE_URL", ""))):
        env[PUBLIC_KEY_ENV] = "1"
        return None
    return key or None


def _public_local_endpoint(url):
    try:
        parsed = urlsplit(url)
        return (parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1", "::1")
                and not any((parsed.username, parsed.password, parsed.query, parsed.fragment)))
    except ValueError:
        return False


def redact_diagnostic(text, key):
    if key and isinstance(text, str):
        spellings = {key, *(json.dumps(key, ensure_ascii=ascii_only)[1:-1] for ascii_only in (False, True))}
        for spelling in sorted(spellings, key=len, reverse=True):
            text = text.replace(spelling, "<redacted>")
    return text


def _redact_value(value, key):
    if isinstance(value, dict):
        return {redact_diagnostic(name, key): _redact_value(item, key) for name, item in value.items()}
    if isinstance(value, list):
        return [_redact_value(item, key) for item in value]
    return redact_diagnostic(value, key)


def redact_trace(trace, key):
    if not key or not isinstance(trace, str):
        return trace
    lines = []
    for line in trace.split("\n"):
        masked = redact_diagnostic(line, key)
        if masked != line:
            try:
                value = json.loads(line)
            except ValueError:
                line = masked
            else:
                suffix = "\r" if line.endswith("\r") else ""
                line = json.dumps(_redact_value(value, key), ensure_ascii=False) + suffix
        lines.append(line)
    return "\n".join(lines)


def answer_contains_credential(answer, key):
    return bool(key and answer and key in answer)


def credential_refusal(task):
    return _invalid(task, "The harness submission contains the model credential",
                    stage="harness output", service="agent model")


@dataclass(frozen=True)
class CollectedOutput:
    answer_path: object
    answer: str
    trace: str


class TaskOutputCapture:
    def __init__(self, workdir, evidence):
        self.workdir, self.evidence = workdir, evidence
        self.process = None
        self.error = None
        self.attempted = False
        self.collected = False
        self.credential = None
        self.credential_in_answer = False

    def capture_pending(self):
        if self.evidence is not None and not self.collected:
            output = trial_evidence.capture_output(
                self.workdir, attempted=self.attempted, process=self.process, error=self.error)
            self.credential_in_answer = answer_contains_credential(output.get("answer"), self.credential)
            if self.credential_in_answer:
                output.update(answer=None, answer_status="withheld")
                output.pop("answer_bytes_base64", None)
            for field in ("stdout", "stderr", "trace", "answer_error", "trace_error"):
                if field in output:
                    original = output[field]
                    redact = redact_trace if field == "trace" else redact_diagnostic
                    output[field] = redact(original, self.credential)
                    if output[field] != original:
                        output.pop(field + "_bytes_base64", None)
            if output["launch_error"] is not None:
                detail = output["launch_error"]["detail"]
                output["launch_error"]["detail"] = redact_diagnostic(detail, self.credential)
            self.evidence.update(output)

    def collect(self, *, stepwise):
        if self.evidence is not None:
            self.capture_pending()
            self.collected = True
        answer_path = self.workdir / 'answer.txt'
        trace_path = self.workdir / 'trace.jsonl'
        if self.evidence is not None:
            answer = self.feedback_text(self.evidence.get('answer') or '') if not stepwise else ''
            trace = self.feedback_text(self.evidence.get('trace') or '')
        else:
            answer = answer_path.read_text() if not stepwise and answer_path.exists() else ''
            trace = trace_path.read_text() if trace_path.exists() else ''
            self.credential_in_answer = answer_contains_credential(answer, self.credential)
            trace = redact_trace(trace, self.credential)
        return CollectedOutput(answer_path, answer, trace)

    @staticmethod
    def feedback_text(value):
        # Feedback preserves read_text newline behavior; archival bytes stay raw.
        return value.replace('\r\n', '\n').replace('\r', '\n')
