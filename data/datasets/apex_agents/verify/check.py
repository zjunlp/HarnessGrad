import json
from pathlib import Path


def check(case, tools):
    record = json.loads(Path("trusted_episode/episode.json").read_text())
    binding = record["binding"]
    payload = record["payload"]
    if (
        record["schema"] != "harnessgrad.interaction-record.v1"
        or binding["task_id"] != case["task_id"]
        or binding["input_sha256"] != case["sha256"]
        or not binding["run_id"]
        or not binding["trial_id"]
        or payload["task_id"] != case["task_id"]
        or payload["score"] not in (0, 1)
        or type(payload["submitted"]) is not bool
        or (payload["score"] and not payload["submitted"])
    ):
        raise ValueError("invalid APEX record")
    return float(payload["score"]), payload
