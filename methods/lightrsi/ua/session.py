"""One independent SeqBatch per source proposal, including concurrent siblings."""

from __future__ import annotations

import json
import tempfile
import threading
from pathlib import Path

import _siblings

from . import probes
from .batch import accumulate
from .trees import digest, files, require


class Proposal(list):
    """Pass the audit through the host's normal list-of-edits interface."""

    def __init__(self, edits, report):
        super().__init__(edits)
        self.report = report


class Batches:
    def __init__(self, request):
        self.editor = _siblings.load("editor")
        # AHE starts sibling proposals on different threads. Finish loading the
        # shared artifact writer before any of them can observe a partial module.
        _siblings.load("improver_artifacts")
        self.cli = _siblings.load("cli_improver")
        self.lock = threading.Lock()
        self.submitted = {}
        self.workspace = Path(request["workspace"])
        self.workspace.mkdir(parents=True, exist_ok=True)
        probes.preflight()

    def propose(self, parent, channel, ask):
        # Never bind an incumbent's history, credentials or feedback into a check.
        origin = self.editor._editor_audit_identity(parent, channel)
        with tempfile.TemporaryDirectory(
            dir=self.workspace, prefix="proposal-"
        ) as work:
            clean = Path(work) / "parent"
            clean.mkdir()
            for name, (executable, content) in files(parent, self.cli).items():
                path = clean / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(content)
                path.chmod(0o700 if executable else 0o600)
            report = {
                "parent": origin["selected_parent_round"],
                "parent_sha": origin["selected_parent_sha"],
            }

            # Keep protocol metadata outside the study loop. In particular, never
            # add receipt IDs to the earlier outcomes shown in subsequent prompts.
            replies = []
            executions = {}

            def request(current, prompt):
                reply = ask(current, prompt, executions.get(current))
                replies.append(reply)
                return reply

            def apply(current, trial, edits):
                result = self.editor.apply_edits(current, trial, edits)
                if result[0]:
                    # The loop advances to this directory only if every check passes.
                    executions[trial] = replies[-1].get("execution")
                return result

            def audit(batch):
                report.update(batch)
                for row, response in zip(batch["attempts"], replies, strict=True):
                    if "execution" in response:
                        row["editor_call"] = response["execution"]["call"]
                path = self.workspace / "lightrsi-ua.log"
                with self.lock, path.open("a", encoding="utf-8") as log:
                    print(json.dumps(report, sort_keys=True), file=log)

            reply = accumulate(
                parent=clean,
                ask=request,
                apply_edits=apply,
                check=probes.run,
                cli=self.cli,
                workspace=work,
                audit=audit,
                attempts=3,
            )
        if reply.get("files"):
            # Host-specific proposal cards and the final accepted actor receipt
            # belong to the joint submission, even if a later attempt failed.
            last = replies[report["accepted"][-1] - 1]
            reply = {**last, **reply, "files": Proposal(reply["files"], report)}
        return reply

    def applied(self, edits, dest):
        # Associate by proposal, not by completion order or identical sibling bytes.
        with self.lock:
            if isinstance(edits, Proposal):
                self.submitted[Path(dest)] = edits.report
            else:
                self.submitted.pop(Path(dest), None)

    def annotate(self, dest, reported):
        report = self.submitted.get(Path(dest))
        if not report:
            return reported
        require(
            report["final_sha256"] == digest(dest, self.cli),
            "host changed a sealed SeqBatch candidate",
        )
        return {**(reported or {}), "update_accumulation": report}
