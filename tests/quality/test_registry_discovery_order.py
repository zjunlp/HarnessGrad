"""Pin the dataset catalog order without importing any dataset adapters.

The catalog is a user-visible sequence, even though filesystem enumeration order
is removed by registry.published(). See docs/registry-discovery-order.md.
"""
from __future__ import annotations

import ast
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from data.scaffolds import registry  # noqa: E402
from tools.dataset_maintenance import dataset_lint
from tools import datasets  # noqa: E402


# Deliberately literal: changing the discovery root must preserve this sequence.
# Membership changes need a reviewed expectation update, not another sorted(...).
EXPECTED_DATASETS = (
    "agentdojo", "aime", "alfworld", "apex_agents", "appworld", "authored_example_fix_bug",
    "bfcl_v3", "bird_minidev", "chessbench_puzzles", "cooperbench", "costbench",
    "costbench_dynamic", "deepswe", "ds1000", "engdesign", "fever", "frontier_eng", "gaia", "gdpval", "gsm8k", "harvey_lab", "hotpotqa",
    "jericho", "jobbench", "kumo", "livecodebench", "locomo", "memoryagentbench",
    "musique", "personamem_v2", "physicsquestions", "ptc_bench", "reasoning_gym",
    "robocasa365", "scienceworld", "sportsunderstanding", "spreadsheetbench",
    "spreadsheetbench2", "strategyqa", "strongreject", "swe_bench_pro", "swe_bench_verified", "tau2_bench",
    "tau3_bench", "tau_bench", "terminal_bench", "triviaqa", "twowikimultihopqa",
    "wtm_bench",
)


@pytest.fixture
def declared_catalog(monkeypatch):
    """Read literal KIND declarations, with no adapter imports or data loading.

    agentdojo is out of scope: its catalog name is an explicit assumption from
    the existing inventory, and neither its module nor its assets are opened.
    This tests ordering for declared/importable adapters, not runtime readiness.
    """
    def declared_kind(name):
        if name == "agentdojo":
            return registry.KIND_DATASET
        source = ROOT / "data" / "datasets" / f"{name}.py"
        for node in ast.parse(source.read_text(encoding="utf-8")).body:
            if isinstance(node, ast.Assign) and any(
                    isinstance(target, ast.Name) and target.id == "KIND"
                    for target in node.targets):
                return ast.literal_eval(node.value)
        return registry.KIND_FIXTURE

    monkeypatch.setattr(registry, "kind_of", declared_kind)


@pytest.mark.parametrize("reverse_glob", [False, True])
def test_current_catalog_order_is_checked_in(declared_catalog, monkeypatch, reverse_glob):
    """Both the actual directory listing and its reverse yield the pinned catalog."""
    if reverse_glob:
        original_glob = Path.glob

        def reversed_glob(path, pattern):
            return iter(reversed(list(original_glob(path, pattern))))

        monkeypatch.setattr(Path, "glob", reversed_glob)
    assert registry.published() == EXPECTED_DATASETS


def test_discovery_sorts_declarations_and_filters_without_runtime_imports(monkeypatch):
    """Unreadable declarations and fixtures are excluded; missing runtimes are harmless."""
    directory = Path(registry.__file__).resolve().parent
    candidates = [directory / f"{name}.py" for name in (
        "z_order", "registry", "fixture", "broken", "a_order", "__init__")]
    monkeypatch.setattr(Path, "glob", lambda path, pattern: iter(candidates))
    read = []
    original_read = Path.read_bytes

    def read_bytes(path):
        if path.stem not in {"a_order", "broken", "fixture", "z_order"}:
            return original_read(path)
        read.append(path.stem)
        if path.stem == "broken":
            return b"KIND ="
        kind = registry.KIND_FIXTURE if path.stem == "fixture" else registry.KIND_DATASET
        return f'KIND = "{kind}"\nraise ImportError("runtime unavailable")\n'.encode()

    monkeypatch.setattr(Path, "read_bytes", read_bytes)
    monkeypatch.setattr(registry, "importlib", SimpleNamespace(
        import_module=lambda name: pytest.fail("catalog discovery imported a runtime")))
    assert registry.published() == ("a_order", "z_order")
    assert read == ["a_order", "broken", "fixture", "z_order"]


@pytest.mark.parametrize("json_output", [False, True])
def test_download_list_preserves_the_catalog_order(
        declared_catalog, monkeypatch, capsys, json_output):
    """Exercise discovery -> downloads rows -> real --list serialization."""
    entry = {"kind": "file", "name": "synthetic", "version": "v1",
             "size": "0 B", "note": "Synthetic ordering test; nothing is fetched."}
    monkeypatch.setattr(datasets, "importlib", SimpleNamespace(
        import_module=lambda name: SimpleNamespace(downloads=lambda: [entry])))
    assert datasets.main(["--list", *(["--json"] if json_output else [])]) == 0
    output = capsys.readouterr().out
    if json_output:
        names = [row["dataset"] for row in json.loads(output)]
    else:
        names = [line.split(":", 1)[0] for line in output.splitlines()
                 if line and not line.startswith(" ")]
    assert tuple(names) == EXPECTED_DATASETS


def test_lint_json_preserves_the_catalog_order(declared_catalog, monkeypatch, capsys):
    """Stub lint work, keeping discovery, result sequencing and serialization real."""
    monkeypatch.setattr(dataset_lint, "load_schema", lambda: {})
    monkeypatch.setattr(dataset_lint, "lint_dataset",
                        lambda name, schema, **kwargs: dataset_lint.Result(name))
    assert dataset_lint.main(["--json"]) == 0
    rows = json.loads(capsys.readouterr().out)
    assert tuple(row["dataset"] for row in rows) == EXPECTED_DATASETS
