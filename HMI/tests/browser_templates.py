"""Run offline browser checks for the template library and four workbenches."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

HMI = Path(__file__).resolve().parents[1]
PAGES = ("library.html", "templates.html", "index.html", "science/index.html", "embodied/index.html", "logic/index.html")
PREVIEWS = ("index.html?pressure=1000&reference=off", "embodied/index.html?blocker=D5", "logic/index.html?premise=H3")


def check(root, firefox, page, width, suite="templates"):
    work = root / (page.replace("/", "-") + "-" + str(width))
    app = work / "app"
    work.mkdir()
    if suite != "sessions":
        shutil.copytree(HMI / "prototype", app, ignore=shutil.ignore_patterns("__pycache__", "*.py", "*.pyc"))
    profile = work / "profile"
    profile.mkdir()
    (profile / "user.js").write_text('user_pref("browser.dom.window.dump.enabled", true);\n')
    runtime = work / "runtime"
    runtime.mkdir(mode=0o700)
    env = {**os.environ, "XRE_PROFILE_PATH": str(profile), "XRE_PROFILE_LOCAL_PATH": str(profile),
           "XDG_RUNTIME_DIR": str(runtime), "XDG_CACHE_HOME": str(work / "cache"),
           "XDG_CONFIG_HOME": str(work / "config"), "XDG_DATA_HOME": str(work / "data"),
           "GSETTINGS_BACKEND": "memory"}
    file_name, separator, query = page.partition("?")
    cmd = [firefox, "--headless", "--no-remote", "--profile", str(profile), "--window-size", f"{width},960"]
    if suite == "sessions":
        target = HMI / "tests" / page
        prefix = "SESSION-CLIENT "
    else:
        target = app / file_name
        test_file = "domain-surface.js" if suite == "surface" else "template-browser.js"
        js = (HMI / "tests" / test_file).read_text()
        target.write_text(target.read_text().replace("</body>", "<script>" + js + "</script></body>"))
        cmd.extend(["--screenshot", str(work / "viewport.png")])
        prefix = "SURFACE-RESULT " if suite == "surface" else "TEMPLATE-RESULT "
    cmd.append(target.as_uri() + separator + query)
    log = work / "firefox.log"
    with log.open("w") as stream, subprocess.Popen(cmd, stdout=stream, stderr=subprocess.STDOUT, env=env) as process:
        deadline = time.monotonic() + 35
        try:
            while process.poll() is None and time.monotonic() < deadline:
                if prefix in log.read_text(errors="replace") and (suite == "sessions" or (work / "viewport.png").exists()):
                    break
                time.sleep(.15)
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill()
    output = log.read_text(errors="replace")
    rows = [json.loads(line[len(prefix):]) for line in output.splitlines() if line.startswith(prefix)]
    if not rows or not rows[-1]["ok"]:
        raise RuntimeError(f"{page} at {width}px: {rows or output[-1000:]}")
    return rows[-1]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--firefox", default="firefox")
    parser.add_argument("--suite", choices=["templates", "surface", "sessions"], default="templates")
    args = parser.parse_args()
    pages = PAGES[2:] if args.suite == "surface" else PAGES + PREVIEWS
    if args.suite == "sessions":
        pages = ("session-client.browser.html",)
    with tempfile.TemporaryDirectory(prefix="harnessgrad-template-") as directory, ThreadPoolExecutor(2) as pool:
        futures = [pool.submit(check, Path(directory), args.firefox, page, width, args.suite)
                   for page in pages for width in (1440, 390)]
        for future in futures:
            print(future.result(), flush=True)
