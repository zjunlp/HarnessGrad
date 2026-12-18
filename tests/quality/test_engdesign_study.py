"""Offline contract tests for the DGM engineering study."""

import hashlib
import io
import json
import sys
import tarfile

import pytest

from data.datasets import engdesign
from harnessgrad.entrypoints.run_parser import build_parser
from tools.studies import engdesign as study
from tools.studies.prepare_engdesign import extract


def test_pinned_cohorts_and_command_lines(monkeypatch, tmp_path):
    monkeypatch.setenv("HG_STUDY_HARNESS", str(tmp_path))
    monkeypatch.setenv("HG_AGENT_MODEL", "solver")
    monkeypatch.setenv("HG_IMPROVER_MODEL", "editor")
    parser = build_parser()
    train = parser.parse_args(study.train_flags("experiment", None, "codex"))
    assert (train.rounds, train.trials, train.jobs, int(train.seed)) == (10, 4, 32, 42)
    assert train.agent_model == "solver" and train.improver_model == "editor"
    manifest = json.loads((study.ROOT / train.split).read_text())
    ids = sorted(r["task_id"] for r in engdesign.ROSTER)
    assert len(ids) == 61 and manifest["split"] == {"train": ids, "eval": []}
    assert train.fail_on_incomplete and train.side == "train"
    for i in [0, 1, 8]:
        flags = study.eval_flags("experiment", i, "solver", "codex")
        exam = parser.parse_args(flags)
        assert exam.harness == "codex"
        assert (exam.from_run, exam.from_round) == ("experiment", i)
        assert (exam.rounds, exam.jobs, exam.trials, int(exam.seed)) == (0, 1, 1, 42)
        assert exam.fail_on_incomplete and exam.side == "eval"
        assert "--method-entrypoint" not in flags
        cohort = flags[flags.index("--tasks") + 1].split(",")
        assert len(cohort) == len(set(cohort)) == 45
        assert set(cohort).isdisjoint(study.EXCLUDED)


def test_changed_selection_is_rejected(monkeypatch):
    monkeypatch.setattr(study.frontier_eng, "ROSTER", study.frontier_eng.ROSTER[1:])
    with pytest.raises(ValueError, match="selection"):
        study.frontier_ids()


def test_pairing_keeps_zeros_and_never_imputes_missing():
    rows = [
        {"per_task": {"a": 0, "b": 1}, "invalid": {"c": {}}, "n_scored": 2},
        {"per_task": {"a": 1, "b": 1, "c": 0}, "n_scored": 3},
    ]
    for row in rows:
        study.checked_scores(row, ["a", "b", "c"])
    assert study.paired(rows) == (2, [0.5, 1.0])
    with pytest.raises(ValueError, match="roster"):
        study.checked_scores(rows[0], ["a", "b", "c", "d"])
    with pytest.raises(ValueError, match="jointly"):
        study.paired([*rows, {"per_task": {"c": 1}}])


def test_report_checks_source_and_harness(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(study, "frontier_ids", lambda: ["a"])
    identity = {"harness_sha": "abc", "agent_model": "solver", "trials": 1}
    row = {
        "run_id": study.eval_id("study", 0),
        "side": "eval",
        "identity": identity,
        "per_task": {"a": 0.67},
        "n_scored": 1,
        "evaluated_from": {
            "run_id": "study",
            "round": 0,
            "harness_sha": "abc",
            "train_score": 1.0,
        },
    }
    folder = tmp_path / row["run_id"]
    folder.mkdir()
    curve = folder / "curve.jsonl"
    curve.write_text(json.dumps(row))
    points = [{"identity": identity, "per_task": {"b": 1}}]
    study.report(tmp_path / "study", points, [0])
    assert "0.670000" in capsys.readouterr().out
    row["evaluated_from"]["harness_sha"] = "other"
    curve.write_text(json.dumps(row))
    with pytest.raises(ValueError, match="Checkpoint mismatch"):
        study.report(tmp_path / "study", points, [0])


def test_default_only_preflights(monkeypatch, tmp_path):
    calls = []
    monkeypatch.setattr(study, "ROOT", tmp_path)
    monkeypatch.setattr(study, "resources", lambda stage: None)
    monkeypatch.setattr(
        study, "resolve", lambda **kwargs: {"ok": True, "version": "0.177.3"}
    )
    monkeypatch.setattr(
        study.subprocess,
        "run",
        lambda argv, **kw: calls.append((argv, kw["env"]["HG_DGM_CHILDREN"])),
    )
    (tmp_path / "harness.json").write_text('{"name":"miniswe"}')
    for key, value in {
        "HG_STUDY_HARNESS": str(tmp_path),
        "HG_DATA_ROOT": str(tmp_path),
        "HG_IMPROVER_MODEL": "editor",
        "HG_AGENT_MODEL": "solver",
        "HG_AGENT_BASE_URL": "http://127.0.0.1:9000/v1",
        "HG_DGM_CHILDREN": "9",
    }.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(sys, "argv", ["study", "train", "example", "--jobs", "2"])
    assert study.main() == 0
    [(cmd, children)] = calls
    assert children == "3" and cmd[-1] == "--check-only"
    assert cmd[cmd.index("--jobs") + 1] == "2"
    (tmp_path / "runs/example").mkdir(parents=True)
    with pytest.raises(ValueError, match="already exists"):
        study.main()
    assert len(calls) == 1


def test_checksums_and_no_overwrite(tmp_path):
    src = tmp_path / "source.tar.gz"
    with tarfile.open(src, "w:gz") as f:
        entry = tarfile.TarInfo("repo/file")
        entry.size = 1
        f.addfile(entry, io.BytesIO(b"x"))
    dest = tmp_path / "out"
    item = {"dst": src.name, "sha256": "incorrect"}
    with pytest.raises(ValueError, match="checksum"):
        extract(tmp_path, item, dest)
    item["sha256"] = hashlib.sha256(src.read_bytes()).hexdigest()
    assert (extract(tmp_path, item, dest) / "file").read_bytes() == b"x"
    with pytest.raises(ValueError, match="clean destination"):
        extract(tmp_path, item, dest)
