"""Guard the source commit, build inputs and artifact published by Pages."""
import json
from pathlib import Path
from shutil import copyfile, which
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[2]
SITE = ROOT / 'website'


def test_pages_builds_the_website_from_the_triggering_main_commit():
    workflow = (ROOT / '.github/workflows/deploy.yml').read_text()
    assert not (ROOT / '.github/workflows/site-redirect.yml').exists()
    assert not (SITE / '.github/workflows/deploy.yml').exists()
    assert 'branches: [main]' in workflow
    assert "if: github.ref == 'refs/heads/main'" in workflow
    for path in ('website/**', 'docs/contributors.html', '.github/workflows/deploy.yml'):
        assert f"- '{path}'" in workflow
    assert 'workflow_dispatch:' in workflow
    assert workflow.count('actions/checkout@') == 1
    assert 'ref: ${{ github.sha }}' in workflow
    assert 'cache-dependency-path: website/pnpm-lock.yaml' in workflow
    assert 'working-directory: website' in workflow
    assert 'pnpm install --frozen-lockfile' in workflow
    assert workflow.index('pnpm build') < workflow.index('actions/upload-pages-artifact@v3')
    assert 'path: website/dist' in workflow
    assert 'group: pages' in workflow and 'cancel-in-progress: false' in workflow
    assert 'name: github-pages' in workflow
    assert 'actions/deploy-pages@v4' in workflow


def test_site_stages_the_contributor_record_before_checking_links(tmp_path):
    build = json.loads((SITE / 'package.json').read_text())['scripts']['build']
    assert build.index('astro build') < build.index('stage-contributors.mjs') < build.index('check-links.mjs')
    node = which('node')
    if node is None:
        pytest.skip('Node is required to exercise the website build step')
    # Mirror a checkout so this also catches copies from a fixed or moving source.
    scripts = tmp_path / 'website' / 'scripts'
    scripts.mkdir(parents=True)
    dist = tmp_path / 'website' / 'dist'
    dist.mkdir()
    docs = tmp_path / 'docs'
    docs.mkdir()
    record = b'<!doctype html>\n<!-- pinned contributor record -->\n'
    (docs / 'contributors.html').write_bytes(record)
    stage = scripts / 'stage-contributors.mjs'
    copyfile(SITE / 'scripts' / stage.name, stage)
    subprocess.run([node, stage], check=True, cwd=tmp_path)
    assert (dist / 'contributors.html').read_bytes() == record
