"""Apply an edit sequence, and check the result is still a harness.

This is the **method's** copy, and the copy is deliberate rather than an oversight.

`eval/candidate.py` holds the platform's judgement, and a method cannot reach it: a
method's sandbox hides the platform (measured -- a probe method asking for
`data/probe_set.py`, `.env` and `eval/runner.py` gets none of them), so an
`import eval.candidate` inside `methods/editor.py` fails with `ModuleNotFoundError`. And
sharing one module the other way is worse than duplication: the sandbox makes the whole
method directory **writable**, so a checker living in `methods/` could be rewritten by
the thing it checks.

So the two files are two roles, not two drafts of one:

    methods/apply.py    a pre-check, so a method can find out that its sequence does not
                        apply *before* reporting it, and re-propose (editor.propose_and_apply)
    eval/candidate.py   the platform's own check on the candidate it is about to measure,
                        reusing tools/validate_harness.py so the door, the CLI and the run
                        path agree on what a harness is

The platform's is the one that decides. A method that skips this module and hands over a
tree anyway is caught there, and the round is recorded as a failed step rather than as a
weak harness.

Whole-file edits accept UTF-8 ``content`` or canonical ``content_b64`` bytes.
An optional boolean ``executable`` carries the same execution capability as a
Snapshot, and can be used alone for an existing file. These additive forms keep
native plugin assets and shell hooks intact; they cannot change the manifest or
target source aliases. The decoded per-file limit applies to both forms.
"""
from __future__ import annotations

import json
import base64
import binascii
try:
    from .source_tree import copy_harness
except ImportError:
    from source_tree import copy_harness
import os
import shutil
from pathlib import Path, PureWindowsPath

#: A file a method may not rewrite: it *names* the harness, and a method that could edit
#: it could rename the thing it is measured as.
PROTECTED = {"harness.json"}

#: The framework<->method channel, not part of the harness. Excluded from every copy
#: because it must never reach a measured tree: the harness runs inside that tree.
CHANNEL = "_harnessgrad"

#: Applies to decoded content, including binary native extension assets.
MAX_EDIT_BYTES = 2 * 1024 * 1024

#: Directories that are never the harness's own source, so their syntax is not its
#: problem. Mirrors `tools/validate_harness.py`; the two cannot import each other (a
#: method's sandbox hides `tools/`) -- see this module's docstring for why that duplication
#: is a role difference and not an oversight.
_NOT_SOURCE = {"__pycache__", ".git", "node_modules", ".venv", "venv", CHANNEL}


def _compile_problems(repo: Path) -> list[str]:
    """Python in this harness that does not compile.

    **The check that made the repair attempt useless.** `editor.apply_edits` calls this
    module's `validate` and, when it reports a problem, hands the text back to the improver
    for one repair (`editor.repair_block`). The platform's `tools/validate_harness.py` has
    compiled every `.py` file since 2026-10-04 and this module did not -- so the one class
    of failure a method is *most* likely to cause was the one class its repair loop could
    not see. Measured (`v4`-`v12`, and again in stage 3's smoke runs on 2026-10-05): the
    improver wrote an `agent.py` that did not parse, the method reported `changed: true`,
    and the platform recorded the round `unmeasured` with `agent.py does not compile:
    invalid syntax`. A wasted round, and the improver was never told.

    Cannot import `tools/validate_harness.py` -- a method's sandbox hides `tools/` (see
    this module's docstring) -- so the rule is restated narrowly here, for the same reason
    the manifest checks are. The platform still re-checks authoritatively.

    Every `.py` file, not only the entrypoint: the tree is the artifact. `compile()` costs
    no subprocess and cannot execute anything.
    """
    problems: list[str] = []
    for path in sorted(repo.rglob("*.py")):
        rel = path.relative_to(repo)
        if any(part in _NOT_SOURCE for part in rel.parts):
            continue
        try:
            source = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            problems.append(f"{rel} could not be read as text: {exc}")
            continue
        try:
            compile(source, str(rel), "exec")
        except SyntaxError as exc:
            problems.append(f"{rel} does not compile: {exc.msg} (line {exc.lineno})")
        except ValueError as exc:
            # A null byte in the source raises ValueError, not SyntaxError.
            problems.append(f"{rel} cannot be compiled: {exc}")
    return problems


def _target(dest: Path, rel: str) -> tuple[Path | None, str | None]:
    """Where an edit lands, or why it may not land there.

    Checked once, before either edit shape is applied. It used to sit inside the
    whole-file branch, so a *replacement* could name `harness.json` or climb out of the
    harness and never meet the rule -- the guard was on the shape, not on the path, and
    the shape was the newer code.
    """
    if (not isinstance(rel, str) or not rel or '\x00' in rel or '\\' in rel
            or Path(rel).is_absolute() or PureWindowsPath(rel).drive
            or '..' in Path(rel).parts):
        return None, f"names a path outside the harness: {rel!r}"
    root = dest.resolve()
    lexical = dest
    for part in Path(rel).parts:
        lexical = lexical / part
        if lexical.is_symlink():
            return None, f"names a symlink rather than an owned source file: {rel!r}"
    try:
        target = lexical.resolve()
    except (OSError, RuntimeError) as exc:
        return None, f"names an invalid source path: {rel!r}: {exc}"
    try:
        inside = os.path.commonpath([str(target), str(root)]) == str(root)
    except ValueError:                       # different drives, on Windows
        inside = False
    if not inside or target == root:
        return None, f"names a path outside the harness: {rel!r}"
    if target.relative_to(root).as_posix() in PROTECTED:
        return None, f"rewrites the protected file {rel!r}"
    return target, None


def apply(base: Path, dest: Path, edits) -> tuple[list[str], list[str]]:
    """Apply an edit sequence onto a copy of `base`. Returns `(applied, problems)`.

    `problems` non-empty means the sequence did not apply. `applied` still lists what
    landed before the rejection, because "three of your four edits landed" is what a
    repair round needs to hear.

    Every rejection is **reported**. A method whose edit was dropped for a traversal
    reason and which then reports "nothing to change" has told the platform a lie about
    its own behaviour, and the record cannot tell that from a method that genuinely found
    nothing.
    """
    base, dest = Path(base), Path(dest)
    if dest.exists():
        shutil.rmtree(dest)
    copy_harness(base, dest, ignore=shutil.ignore_patterns(".git", CHANNEL))

    if not isinstance(edits, list):
        return [], [f"no edit sequence: `files` was {type(edits).__name__}, not a list"]
    if not edits:
        return [], ["the edit sequence is empty"]

    applied: list[str] = []
    problems: list[str] = []
    for index, edit in enumerate(edits):
        if not isinstance(edit, dict):
            problems.append(f"edit {index} is {type(edit).__name__}, not an object")
            continue
        rel = edit.get("path")
        if not isinstance(rel, str) or not rel:
            problems.append(f"edit {index} names no path")
            continue
        target, why = _target(dest, rel)
        # A legacy source copy can dereference links. Refuse an edited base
        # alias as well, so neither copy policy authorizes editing through it.
        _, base_why = _target(base, rel)
        if why is None and base_why is not None:
            why = base_why
            target = None
        if target is None:
            problems.append(f"edit {index} ({rel!r}) {why}")
            continue

        # **A deletion is an edit, and it needs a form of its own.** A CLI improver edits a
        # tree, so what it produces is a *diff*, and a diff includes files it removed --
        # removing dead code is a structural change, not an absence of one. Without a
        # deletion form the translation from that diff into this vocabulary had nowhere to
        # put it, and `methods/editor.py:_ask_cli` dropped it silently in a `continue` on
        # `OSError`. Reported here rather than ignored, like every other rejection.
        if edit.get("delete") is True:
            if 'content_b64' in edit or 'executable' in edit:
                problems.append(f"edit {index} ({rel!r}) mixes deletion with file data or mode")
                continue
            if not target.is_file():
                problems.append(f"edit {index} ({rel!r}) is a deletion, but no such file "
                                f"exists in the tree")
                continue
            try:
                target.unlink()
            except OSError as exc:
                problems.append(f"edit {index} ({rel!r}) could not be deleted: {exc}")
                continue
            applied.append(rel)
            continue

        executable = edit.get('executable')
        if 'executable' in edit and type(executable) is not bool:
            problems.append(f"edit {index} ({rel!r}) needs a boolean `executable` flag")
            continue
        find, replace = edit.get("find"), edit.get("replace")
        content = edit.get("content")
        encoded = edit.get('content_b64')
        if 'content_b64' in edit:
            if (not isinstance(encoded, str) or any(key in edit for key in ('content', 'find', 'replace'))):
                problems.append(f"edit {index} ({rel!r}) needs only a `content_b64` string and optional executable flag")
                continue
            # Bound before allocating the decoded body and verify canonical
            # encoding, not a permissive decoder that drops invalid characters.
            if len(encoded) > 4 * ((MAX_EDIT_BYTES + 2) // 3):
                problems.append(f"edit {index} ({rel!r}) is larger than {MAX_EDIT_BYTES} bytes")
                continue
            try:
                data = base64.b64decode(encoded, validate=True)
                if base64.b64encode(data).decode('ascii') != encoded:
                    raise ValueError('non-canonical base64')
            except (ValueError, binascii.Error) as exc:
                problems.append(f"edit {index} ({rel!r}) has invalid `content_b64`: {exc}")
                continue
            if len(data) > MAX_EDIT_BYTES:
                problems.append(f"edit {index} ({rel!r}) is larger than {MAX_EDIT_BYTES} bytes")
                continue
            try:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
                _set_executable(target, executable)
            except OSError as exc:
                problems.append(f"edit {index} ({rel!r}) could not be written: {exc}")
                continue
            applied.append(rel)
            continue
        if find is not None or replace is not None:
            # **A whole-file rewrite is a lossy regeneration.** Measured with a model
            # asked for `content`: `"content" must be the COMPLETE new file` (the old
            # `DEFAULT_SYSTEM`), 147 then 133 lines of the harness -- every docstring and
            # every measured-history comment -- disappeared across two rounds while the
            # behaviour barely moved. The model was not being lazy: a 14 kB file has to
            # fit an output budget, and prose is what gets dropped. A replacement cannot
            # delete what it did not name.
            if not isinstance(find, str) or not isinstance(replace, str):
                problems.append(f"edit {index} ({rel!r}) is a replacement, so it needs "
                                f"both `find` and `replace` strings")
                continue
            if not target.is_file():
                problems.append(f"edit {index} ({rel!r}) replaces text in a file that "
                                f"does not exist; use `content` to create one")
                continue
            if len(replace.encode("utf-8", "replace")) > MAX_EDIT_BYTES:
                problems.append(f"edit {index} ({rel!r}) is larger than "
                                f"{MAX_EDIT_BYTES} bytes")
                continue
            try:
                text = target.read_text(encoding="utf-8")
            except (OSError, UnicodeError) as exc:
                problems.append(f"edit {index} ({rel!r}) cannot replace text in a non-UTF-8 file: {exc}")
                continue
            hits = text.count(find)
            if hits == 0:
                problems.append(f"edit {index} ({rel!r}): `find` does not appear in the "
                                f"file. Copy the exact text you are replacing, "
                                f"including whitespace")
                continue
            if hits > 1:
                # Ambiguity is a refusal, never a first-match guess: `return None` and
                # its neighbours appear many times in a harness, and replacing the wrong
                # one produces a candidate nobody asked for that still validates.
                problems.append(f"edit {index} ({rel!r}): `find` appears {hits} times; "
                                f"include more surrounding text so it is unique")
                continue
            try:
                target.write_text(text.replace(find, replace, 1), encoding="utf-8")
                _set_executable(target, executable)
            except (OSError, UnicodeError) as exc:
                problems.append(f"edit {index} ({rel!r}) could not be written: {exc}")
                continue
            applied.append(rel)
            continue

        if content is None and 'executable' in edit:
            if not target.is_file():
                problems.append(f"edit {index} ({rel!r}) changes executable flag on a missing file")
                continue
            try:
                _set_executable(target, executable)
            except OSError as exc:
                problems.append(f"edit {index} ({rel!r}) could not change executable flag: {exc}")
                continue
            applied.append(rel)
            continue
        if not isinstance(content, str):
            problems.append(f"edit {index} ({rel!r}) carries neither a `content` string "
                            f"nor a `find`/`replace` pair nor `delete: true`")
            continue
        try:
            data = content.encode('utf-8')
        except UnicodeError as exc:
            problems.append(f"edit {index} ({rel!r}) has invalid UTF-8 content: {exc}")
            continue
        if len(data) > MAX_EDIT_BYTES:
            problems.append(f"edit {index} ({rel!r}) is larger than {MAX_EDIT_BYTES} "
                            f"bytes")
            continue
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            _set_executable(target, executable)
        except OSError as exc:
            problems.append(f"edit {index} ({rel!r}) could not be written: {exc}")
            continue
        applied.append(rel)
    return applied, problems


def _set_executable(path: Path, value) -> None:
    """Use the same executable capability represented in a platform Snapshot."""
    if value is not None:
        mode = path.stat().st_mode & 0o777
        path.chmod(mode | 0o111 if value else mode & ~0o111)


def validate(repo: Path) -> list[str]:
    """Is this still a harness? The method's own pre-check.

    Split into two groups on purpose. The manifest checks are *schema*, which
    `tools/validate_harness.py` owns and which this cannot import (a method's sandbox
    hides `tools/`); they are restated here narrowly so a method finds out before it
    reports, and the platform re-checks the same things authoritatively.
    """
    repo = Path(repo)
    problems: list[str] = []
    man_path = repo / "harness.json"
    if not man_path.is_file():
        return [f"no harness.json at {repo}"]
    try:
        man = json.loads(man_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        return [f"harness.json is not valid JSON: {exc}"]
    if not isinstance(man, dict):
        return ["harness.json is not an object"]
    for field in ("name", "version", "entrypoint"):
        if not man.get(field):
            problems.append(f"harness.json is missing required field {field!r}")
    if man.get("backend", "cli") != "cli":
        problems.append(f"backend {man['backend']!r} is not implemented; only 'cli' is")
    sub = man.get("path", ".")
    if not isinstance(sub, str):
        problems.append(f"`path` must be a string, not {type(sub).__name__}")
        sub = "."
    declared = man.get("entrypoint")
    if declared is not None and not isinstance(declared, str):
        problems.append(f"`entrypoint` must be a string naming one file, not "
                        f"{type(declared).__name__}")
    elif declared:
        if not (repo / sub / declared).is_file():
            problems.append(f"entrypoint {declared!r} not found under {sub!r}")
    install = man.get("install")
    if install and not (repo / sub / install).is_file():
        problems.append(f"install file {install!r} not found under {sub!r}")
    # Last, and unconditionally: a manifest that is fine does not make unparseable Python
    # a valid harness, and this is the failure a method's own edit causes most often.
    problems.extend(_compile_problems(repo))
    return problems


def describe(base: Path, dest: Path, edits) -> dict:
    """The whole two-step outcome, for a method's own log or for a caller's record.

    Paths rather than contents: a curve point has to say *which* files the method
    touched without carrying harness source into every round.
    """
    applied, problems = apply(base, dest, edits)
    if not problems:
        problems = validate(dest)
    return {"applied": applied, "problems": problems, "ok": not problems,
            "proposed": [str((e or {}).get("path") or "?") for e in (edits or [])
                         if isinstance(e, dict)]}
