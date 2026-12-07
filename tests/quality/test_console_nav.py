"""Console keeps published bookmark entry points at the transport boundary."""
from pathlib import Path

import pytest

from console.web.transport import static_path

PAGES = ("/", "/index.html", "/domain.html", "/evidence.html", "/evolve.html",
         "/harness.html", "/launch.html", "/plugins.html", "/submit.html", "/trace.html")


@pytest.mark.parametrize("path", PAGES)
def test_existing_console_bookmarks_share_the_app_shell(tmp_path, path):
    root = tmp_path / "static"
    entry = root / "dist" / "index.html"
    entry.parent.mkdir(parents=True)
    entry.write_text("<div id='console-root'></div>")

    assert static_path(path, root=root) == entry


def test_standalone_personal_keeps_its_own_assets_and_missing_files_stay_missing(tmp_path):
    root = tmp_path / "static"
    personal = root / "personal.html"
    script = root / "personal" / "personal.js"
    script.parent.mkdir(parents=True)
    personal.touch()
    script.touch()
    outside = tmp_path / "outside.html"
    outside.touch()
    (root / "escape.html").symlink_to(outside)

    assert static_path("/personal.html", root=root) == personal
    assert static_path("/personal.js", root=root) == script
    for path in ("/api/missing", "/not-a-page", "/console.js", "/escape.html", "/%2e%2e/outside.html"):
        assert static_path(path, root=root) is None
