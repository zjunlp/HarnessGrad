"""The canonical Web gateway and retained CLI expose one shared implementation."""
import importlib
import importlib.util
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]


def test_legacy_import_shares_class_and_patch_targets(monkeypatch):
    old = importlib.import_module('tools.web_gateway')
    current = importlib.import_module('eval.service.web_gateway')
    assert old is current and old.WebGateway is current.WebGateway
    marker = object()
    monkeypatch.setattr(old, '_fetch_url', marker)
    assert current.WebGateway.fetch_request.__globals__['_fetch_url'] is marker


def test_path_loaded_wrapper_and_outside_checkout_help(tmp_path):
    path = ROOT / 'tools/web_gateway.py'
    spec = importlib.util.spec_from_file_location('_authored_web_gateway', path)
    wrapper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wrapper)
    assert wrapper.WebGateway is importlib.import_module('eval.service.web_gateway').WebGateway
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE='1')
    env.pop('PYTHONPATH', None)
    result = subprocess.run([sys.executable, str(path), '--help'], cwd=tmp_path,
                            env=env, text=True, capture_output=True, timeout=20)
    assert result.returncode == 0 and 'usage:' in result.stdout.lower(), result.stderr
