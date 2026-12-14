"""Version-library snapshot provenance, branch preservation and launch pinning."""
import json
from concurrent.futures import ThreadPoolExecutor
from functools import partial
import shutil
from types import SimpleNamespace
import sys

import pytest

from console.experiments import launch
from console.harness import version_library as library
from eval.ckpt import git_state
from harnessgrad.core import snapshot


pytestmark = pytest.mark.skipif(sys.platform != "linux", reason="descriptor-relative capture uses Linux")


@pytest.fixture
def registry(tmp_path):
    bases = tmp_path / "bases"
    tree = bases / "loop"
    tree.mkdir(parents=True)
    (tree / "harness.json").write_text(json.dumps({"name": "fixture", "version": "0.1", "path": ".",
        "entrypoint": "agent.py", "backend": "cli", "install": None}))
    (tree / "agent.py").write_text("print(1)\n")
    state = tmp_path / "state"
    run = tmp_path / "fixture-run"
    run.mkdir()
    save = partial(library.register, state, bases=bases, candidates=tmp_path / "candidates",
                   allowed_bases=lambda: ["loop"], find_run=lambda name: run if name == run.name else None)
    body = {"name": "Study", "label": "Initial", "source": {"kind": "base", "name": "loop"}}
    return state, tree, run, save, body


def test_concurrent_creation_and_pinned_historical_launch(registry):
    state, source, _, save, root = registry
    with ThreadPoolExecutor(max_workers=2) as pool:
        a, b = list(pool.map(save, (root, root)))
    assert sorted((a[0], b[0])) == [200, 201]
    assert a[1] == b[1]
    original = library.catalogue(state)[0]["versions"][0]
    path, v = library.resolve(state, original["ref"])
    assert v["git_tree"] is None and v["parent"] is None
    paths = SimpleNamespace(library_resolver=partial(library.resolve, state))
    pinned = {"harness": v["ref"], "candidate_sha256": v["source_sha"],
              "candidate_filesystem_sha256": v["filesystem_sha"]}
    for label in ("A", "B"):
        (source / "agent.py").write_text(f"print('{label}')\n")
        status, ident = save({"library": a[1]["library"], "parent": v["id"], "label": label, "source": root["source"]})
        assert status == 201, ident
    assert {item['label'] for item in library.launch_choices(state)} == {"Initial", "Initial / A", "Initial / B"}
    assert save(root)[0] == 409
    versions = library.catalogue(state)[0]["versions"]
    assert {c["parent"] for c in versions if c["id"] != v["id"]} == {v["id"]}
    assert all(c["changes"] == {"count": 1, "paths": ["agent.py"]} for c in versions if c["parent"])
    assert launch._candidate_spec(pinned, paths) == (path, v["source_sha"], v["filesystem_sha"])
    assert (path / "agent.py").read_text() == "print(1)\n"
    with pytest.raises(ValueError, match="changed since preview"):
        launch._candidate_spec({**pinned, "candidate_sha256": "stale"}, paths)
    assert library.edit_source(state, v["ref"]) == path
    (path / "agent.py").write_text("print(0)\n")
    with pytest.raises(ValueError, match="changed"):
        library.edit_source(state, v["ref"])
    with pytest.raises(ValueError):
        library.edit_source(state, "library:../other:missing")
    with pytest.raises(ValueError, match="registered Harness changed"):
        launch._candidate_spec(pinned, paths)


def test_preserves_git_tree_and_original_snapshot_parent(registry):
    state, source, run, save, body = registry
    git_state.init_repo(source)
    tree = git_state.content_sha(source)
    initial = snapshot.write(run, 0, source, run_id=run.name, harness_sha=tree)
    parent = snapshot.load(initial)["id"]
    original = snapshot.write(run, 1, source, run_id=run.name, harness_sha=tree, parent_id=parent)
    status, result = save({**body, "source": {"kind": "round", "run": run.name, "round": 1}})
    assert status == 201, result
    version = library.catalogue(state)[0]["versions"][0]
    assert version["origin"]["artifact"] == "snapshot" and version["parent"] is None
    assert (version["snapshot_id"], version["snapshot_parent"], version["git_tree"]) == (
        snapshot.load(original)["id"], parent, tree)
    path, _ = library.resolve(state, version["ref"])
    assert snapshot.collect(path) == snapshot.load(original)["files"]


def test_retained_state_only_and_invalid_artifacts(registry):
    state, source, run, save, body = registry
    shutil.copytree(source, run / "state_after_round0")
    source_round = {"kind": "round", "run": run.name, "round": 0}
    assert save({**body, "source": source_round})[0] == 201
    version = library.catalogue(state)[0]["versions"][0]
    assert version["origin"]["artifact"] == "state" and version["git_tree"] is None
    # A present but invalid original cannot be replaced with a new capture from state.
    (run / "snapshots").mkdir()
    (run / "snapshots/round-0.json").write_text("{}")
    assert save({**body, "name": "Invalid", "source": source_round})[0] == 400
    assert save({**body, "source": {**source_round, "round": 99}})[0] == 409
    assert save({**body, "source": {"kind": "base", "name": ".."}})[0] == 400
    assert len(library.catalogue(state)) == 1


def test_display_numbers_follow_ancestry_and_append_order(registry):
    state, _, _, save, root = registry
    _, result = save(root)

    def add(parent, label):
        code, child = save({"library": result["library"], "parent": parent, "label": label,
                            "source": root["source"]})
        assert code == 201
        return child["version"]

    def numbers():
        [lib] = library.catalogue(state)
        return {node["id"]: node["number"] for node in lib["versions"]}

    start = result["version"]
    a = add(start, "First")
    aa = add(a, "Continue")
    b = add(start, "Other")
    bb = add(b, "Manual · r1 · abc123")
    first = {start: "v1.0", a: "v1.1", aa: "v1.2", b: "v1.1-b", bb: "v1.2-b"}
    assert numbers() == first
    c = add(a, "Another fork")
    d = add(b, "Nested fork")
    assert numbers() == {**first, c: "v1.2-c", d: "v1.2-d"}
    options = {item["ref"].split(":")[-1]: item for item in library.launch_choices(state)}
    assert options[bb]["display_label"] == "v1.2-b Manual · r1 · abc123"
    assert options[bb]["label"] == "Initial / Other / Manual · r1 · abc123"
    assert "number" not in library.resolve(state, options[bb]["ref"])[1]


def test_display_numbers_support_tied_times_and_more_than_26_branches():
    # All nodes have the same timestamp. The parent can follow its child in ID order.
    versions = [{"id": str(n), "label": "branch", "parent": "root"} for n in range(27)]
    versions.append({"id": "root", "parent": None, "label": "start"})
    library._version_names(versions)
    assert versions[-1]["number"] == "v1.0"
    assert versions[25]["number"] == "v1.1-z"
    assert versions[26]["number"] == "v1.1-aa"
    assert len({node["number"] for node in versions}) == len(versions)
