"""Retained native execution recipes preserve the platform evaluation protocol."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from harnessgrad.experiment.config import load, to_argv

RECIPES = {'terminal-bench2': 'terminal_bench', 'swe-bench-pro-v2': 'swe_bench_pro'}


def command_flags():
    from harnessgrad.entrypoints.run_parser import build_parser
    return set(build_parser()._option_string_actions)


@pytest.mark.parametrize('slug,dataset', RECIPES.items())
def test_recipe_pair_has_one_genuine_method_and_an_unchanged_exam_protocol(slug, dataset):
    train = load(ROOT / f'experiments/rsi-{slug}.json')
    exam = load(ROOT / f'experiments/rsi-{slug}-eval.json')
    assert train['dataset'] == exam['dataset'] == dataset
    assert train['harness'] == exam['harness'] == 'loop'
    assert train['method'] == 'dgm'
    manifest = json.loads((ROOT / 'methods' / train['method'] / 'method.json').read_text())
    assert manifest['kind'] == 'published'
    assert 'method' not in exam  # A saved checkpoint is measured, never edited on exam.
    assert train['side'] == 'train' and exam['side'] == 'eval'
    assert train['split'] == exam['split'] == f'splits/{slug}.json'
    assert train['sampling'] == exam['sampling'] == 'random_5'
    assert train['rounds'] == exam['from_round'] == 1
    assert exam['rounds'] == 0 and exam['from_run'] == train['run_id']
    assert train['jobs'] == exam['jobs'] == train['trials'] == exam['trials'] == 1
    assert train['fail_on_incomplete'] is True and exam['fail_on_incomplete'] is True
    flags = command_flags()
    for config in (train, exam):
        emitted = to_argv(config)
        assert '--fail-on-incomplete' in emitted
        assert {value for value in emitted if value.startswith('--')} <= flags


def test_recipe_document_uses_existing_provisioners_and_declares_heavy_routes():
    document = (ROOT / 'docs/rsi-experiments.md').read_text()
    for source in ('tools/configure_harness.py', 'tools/import_env.py',
                   'data/scaffolds/native_harbor_runtime/prepare_runtime.py',
                   'data/datasets/swe_bench_pro/prepare.py'):
        assert source in document and (ROOT / source).is_file()
    for slug in RECIPES:
        assert f'experiments/rsi-{slug}.json' in document
        assert f'experiments/rsi-{slug}-eval.json' in document
    assert 'custom' in document.lower() and 'five held-out tasks' in document
    assert 'prepared-host recipe' in document
    assert '2026-09-22' in document
