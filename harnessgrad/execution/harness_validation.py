#!/usr/bin/env python3
"""Check that a directory is a harness the platform can import and measure.

The point of a validator rather than a paragraph: "does my harness conform?" is a
question a contributor should be able to answer by running something, and the
platform should be able to refuse a non-conforming harness before spending money
on it.

Usage:
    python tools/validate_harness.py <harness-dir> [--smoke]
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager, ExitStack, nullcontext
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path, PureWindowsPath

from eval.service import mock_model

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

REQUIRED = ("name", "version", "entrypoint")
#: Keys a harness author may use. This list is what the *platform reads*, and it has to
#: be kept in step with it: it was stale the moment `env_kinds` and `runtime_paths`
#: landed, and it then reported them as "ignored by the platform" while the platform
#: was refusing runs on the strength of them. A validator that misdescribes the
#: contract is worse than no validator, because it is believed.
KNOWN = ("name", "version", "path", "entrypoint", "backend", "install",
         "env_kinds", "runtime_paths", "runtime", "role", "notes", "mock_model", "checkpoint_files",
         "external_adapter", "smoke_mock_model", "plugin_activation_probe",
         # Read by `harnessgrad.core.components.declared_components` and written onto every curve
         # point as `editable_surface_components` (`harnessgrad/loops/mode_a.py`). It landed
         # on 2026-11-02 with the declarations themselves; leaving it out of this tuple would
         # make the validator print "ignored by the platform" about the one key whose entire
         # purpose is to stop attribution from being empty -- exactly the stale-list failure
         # the comment above records.
         "components")

#: What a harness *is*. `control` is for something the platform ships to check its own
#: instruments rather than to be measured -- `base_harness/oracle` runs the dataset's own
#: reference solution. It is a real distinction and it has to be declared rather than
#: guessed from a name or a docstring: the UI lists harnesses, and a control that appears
#: there is a control whose curve somebody will eventually quote.
ROLES = ("harness", "control")

#: Keys that are allowed and read by nobody -- documentation for the next reader.
DOCUMENTATION_ONLY = ("notes",)

#: Directories inside a harness that are not the harness. `.git` is the checkpoint
#: machinery, `__pycache__` is output, and `_harnessgrad` is the platform<->method channel
#: (`methods/apply.py:CHANNEL`) -- a harness that shipped a copy of it would be carrying
#: the platform's own files into a measured tree.
_NOT_SOURCE = (".git", "__pycache__", "_harnessgrad", "node_modules", ".state")

_MANAGED_PYTHON_SMOKE_UNSUPPORTED = (
    'managed Python smoke is not supported by the legacy validate API; '
    'use tools/validate_harness.py <dir> --smoke --work-root <external-dir> '
    'with its native sandbox and prepared bound runtime')


def _resolve(path: Path) -> Path:
    """Normalize old pathlib's loop RuntimeError into a refused input."""
    try:
        return path.resolve(strict=True)
    except RuntimeError as exc:  # Python 3.10-3.12; newer Python raises OSError.
        raise ValueError(f'unsafe path {path}: {exc}') from exc


def _owned(root: Path, path: Path) -> Path:
    """Resolve before reading; a lexical child may point outside the artifact."""
    resolved = _resolve(path)
    if not resolved.is_relative_to(root):
        raise ValueError(f"unsafe path {path}: target is outside the harness")
    return resolved


def _tree_files(root: Path, ignored=(), *, boundary: Path | None = None) -> list[tuple[str, Path]]:
    """Logical relative names and owned files, including safe directory aliases.

    Track ancestors, not a global visited set: two aliases are two input paths,
    while a directory pointing to its ancestor is a cycle, not another subtree.
    """
    files: list[tuple[str, Path]] = []
    boundary = boundary if boundary is not None else root

    def walk(directory: Path, relative: Path, ancestors: frozenset):
        owned = _owned(boundary, directory)
        if owned in ancestors:
            raise ValueError(f"unsafe path {relative}: directory link cycle")
        for child in owned.iterdir():
            if child.name in ignored:
                continue
            name = relative / child.name
            target = _owned(boundary, child)
            if target.is_dir():
                walk(target, name, ancestors | {owned})
            elif target.is_file():
                files.append((name.as_posix(), target))
            else:
                raise ValueError(f"unsafe path {name}: not a regular file or directory")

    walk(root, Path(), frozenset())
    return sorted(files, key=lambda item: item[0].encode('utf-8'))


#: Bytecode is excluded from the legacy submission identity. It is *derived* from sources
#: that are hashed anyway, and it appears or disappears depending on whether the tree has
#: ever been imported -- measured 2026-11-01: a `base_harness/loop` copy gained a
#: `__pycache__/` when the test suite loaded its `agent.py`, and the same submission then
#: hashed differently. Legacy/Bun input keeps everything else. Managed Python uses its
#: source-only copying policy: generated environments and runtime state are not inputs.
_BYTECODE = '__pycache__'


def source_identity(root: Path) -> dict:
    """`submission_sha256` of the input tree, before staging creates Git/runtime state.

    Sort regular-file paths by their relative POSIX UTF-8 bytes. For each path,
    update SHA-256 with path bytes, one NUL byte, then the original file bytes.
    `entries` counts these file paths; directories contribute no entry. Safe
    in-tree links use their logical path and target bytes; escaping, broken or
    cyclic links are refused. Bytecode (`__pycache__/`, `*.pyc`) is excluded -- see
    `_BYTECODE`; every other legacy input file is included, including Bun state.
    Managed Python also excludes generated environments/state using its source-copy policy.

    **This is the submission contract's `path\\0content` hash, not a Git tree hash.** The
    platform records two identities for an external harness and they are different
    functions of the same tree, so they are named apart: `submission_sha256` (here) is the
    digest of the directory that was handed in, and `harness_sha`
    (`eval/ckpt/git_state.py:content_sha`) is the Git tree hash of the staged copy that
    actually ran -- the same name and the same function the curve point carries.
    """
    root = _resolve(Path(root))
    ignored, bytecode = (_BYTECODE,), ('.pyc',)
    try:
        manifest = json.loads((root / 'harness.json').read_bytes())
    except (OSError, ValueError):
        manifest = {}
    runtime = manifest.get('runtime') if isinstance(manifest, dict) else None
    if isinstance(runtime, dict) and runtime.get('kind') == 'python':
        from eval.ckpt.source_tree import PYTHON_BYTECODE, PYTHON_GENERATED
        ignored, bytecode = PYTHON_GENERATED, PYTHON_BYTECODE
    files = [(name, path) for name, path in _tree_files(root, ignored=ignored)
             if not name.endswith(bytecode)]
    digest = hashlib.sha256()
    for name, path in files:
        digest.update(name.encode('utf-8') + b'\0')
        with path.open('rb') as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b''):
                digest.update(chunk)
    return {'submission_sha256': digest.hexdigest(), 'entries': len(files)}


def filesystem_identity(root: Path, *, generated_root=()) -> dict:
    """Complement path+content identity with the normalized owned source filesystem.

    Includes root/empty directories, regular-file/link types and all rwx bits.
    Links name their direct normalized root-relative target; chained links and
    symlink components in a target are conservatively refused. Absolute in-tree
    links compare equal to their relative owned-snapshot rewrite. Cache exclusions
    match the strict snapshot: __pycache__ of any type and non-directory *.pyc.
    generated_root projects out only newly created root staging artifacts; callers
    must never exclude source-provided entries. No timestamps, ownership, ACL/xattrs
    or external runtime closure are attested.
    """
    import os

    original = Path(root)
    if original.is_symlink():
        raise ValueError('filesystem identity root must not be a symlink')
    root = _resolve(original)
    if not root.is_dir():
        raise ValueError('filesystem identity root must be a directory')
    # Check included logical aliases for cycles/escapes without reading content.
    _tree_files(root, ignored=(_BYTECODE,))
    entries = []

    def visit(path):
        relative = path.relative_to(root).as_posix()
        if path.parent == root and path.name in generated_root:
            return
        relative.encode('utf-8')  # Refuse names without a deterministic UTF-8 representation.
        info = path.lstat()
        mode = stat.S_IMODE(info.st_mode)
        link = stat.S_ISLNK(info.st_mode)
        directory = stat.S_ISDIR(info.st_mode)
        target = None
        if link:
            raw = Path(os.readlink(path))
            lexical = Path(os.path.normpath(str(raw if raw.is_absolute() else path.parent / raw)))
            if _resolve(path) != lexical:
                raise ValueError('filesystem identity refuses links whose traversal differs from normalized target')
            if not lexical.is_relative_to(root):
                raise ValueError('unsafe filesystem link: target is outside the harness')
            cursor = root
            for part in lexical.relative_to(root).parts:
                cursor = cursor / part
                if cursor.is_symlink():
                    raise ValueError('filesystem identity refuses chained or aliased link targets')
            resolved = _resolve(lexical)
            if resolved != lexical or not (resolved.is_file() or resolved.is_dir()):
                raise ValueError('unsafe filesystem link target')
            target = resolved.relative_to(root).as_posix()
            directory = resolved.is_dir()
        # Files/aliases ending .pyc are stripped; meaningful directories are retained.
        if path != root and (path.name == _BYTECODE or
                             (path.name.endswith('.pyc') and not directory)):
            return
        if mode & 0o7000:
            raise ValueError('filesystem identity refuses special permission bits')
        item = {'path': relative, 'mode': mode}
        if link:
            if _BYTECODE in Path(target).parts or (target.endswith('.pyc') and not directory):
                raise ValueError('reviewed filesystem link targets stripped bytecode')
            item.update(kind='link', target=target)
        elif directory:
            item['kind'] = 'directory'
        elif stat.S_ISREG(info.st_mode):
            item['kind'] = 'file'
        else:
            raise ValueError('filesystem identity requires regular files/directories or safe links')
        entries.append(item)
        if directory and not link:
            for child in sorted(path.iterdir(), key=lambda p: p.name.encode('utf-8')):
                visit(child)

    visit(root)
    entries.sort(key=lambda item: item['path'].encode('utf-8'))
    payload = {'schema': 'harnessgrad-owned-source-filesystem-v1', 'entries': entries}
    encoded = json.dumps(payload, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode()
    return {'schema': payload['schema'], 'sha256': hashlib.sha256(encoded).hexdigest(),
            'entries': len(entries)}


def _compile_problems(base: Path, ignored=_NOT_SOURCE, *, boundary: Path | None = None) -> list[str]:
    """Python in this harness that does not compile.

    **Not part of `smoke`.** `smoke` runs the harness, and the candidate path turns it
    off -- `eval/run/candidate.py` calls `validate(..., smoke=False)`, because running a
    candidate to decide whether it is a candidate is circular and expensive. So the syntax
    of a candidate tree was never checked on the one path where a tree is most likely to
    be broken: a method wrote it.

    Measured (2026-10-04, `B2-llm`): the method's edit replaced `agent.py` with two lines
    and a `SyntaxError`; the candidate validated (re-verified by running this validator on
    the saved state: "NO PROBLEMS"), and the run recorded **five `harness_failed` tasks
    and a 0.000 curve point** where one named problem belonged. `eval/run/candidate.py`'s own
    docstring already listed "Python that does not compile" as one of the three outcomes
    its check exists to separate.

    Every `.py` file, not only the entrypoint's import closure: the tree *is* the artifact,
    a file that does not compile cannot be imported by whatever the method adds next, and
    the message names the file, so the fix is obvious. It is a `compile()` call, so it
    costs no subprocess and cannot execute anything.
    """
    problems: list[str] = []
    for name, path in _tree_files(base, ignored, boundary=boundary):
        rel = Path(name)
        if rel.suffix != '.py':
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


def check(root: Path) -> list[dict]:
    """Static problems shared by the CLI, driver and submission gate.

    No code is imported/executed and nothing is printed. The legacy `validate`
    adapter below retains string diagnostics for existing candidate callers.
    """
    problems: list[dict] = []

    def problem(code, detail, field=None):
        item = {'code': code, 'detail': detail}
        if field is not None:
            item['field'] = field
        problems.append(item)

    try:
        root = _resolve(Path(root))
    except (OSError, ValueError) as exc:
        return [{'code': 'manifest-missing', 'detail': f'harness directory could not be read: {exc}'}]
    man_path = root / "harness.json"
    try:
        owned_manifest = _owned(root, man_path)
    except ValueError as exc:
        return [{'code': 'unsafe-path', 'detail': str(exc), 'field': 'harness.json'}]
    except OSError as exc:
        return [{'code': 'manifest-missing', 'detail': f'no readable harness.json at {root}: {exc}'}]
    if not owned_manifest.is_file():
        return [{'code': 'manifest-invalid', 'detail': 'harness.json must be a regular file'}]
    try:
        man = json.loads(man_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        return [{'code': 'manifest-invalid', 'detail': f'harness.json is not valid JSON: {exc}'}]
    except (OSError, UnicodeError) as exc:
        return [{'code': 'manifest-invalid', 'detail': f'harness.json could not be read as UTF-8 JSON: {exc}'}]
    if not isinstance(man, dict):
        return [{'code': 'manifest-invalid', 'detail': 'harness.json must contain a JSON object'}]

    for field in REQUIRED:
        if not isinstance(man.get(field), str) or not man[field].strip():
            problem('manifest-invalid', f"harness.json field {field!r} must be a non-empty string", field)
    if 'plugin_activation_probe' in man and type(man['plugin_activation_probe']) is not bool:
        problem('manifest-invalid', 'plugin_activation_probe must be a boolean', 'plugin_activation_probe')
    if 'external_adapter' in man:
        from eval.containers import external_runtime
        try:
            external_runtime.adapter_name(man, root)
        except external_runtime.RuntimeUnavailable as exc:
            problem('manifest-invalid', str(exc), 'external_adapter')

    backend = man.get("backend", "cli")
    if backend != "cli":
        problem('backend-unsupported', f"backend {backend!r} is not implemented; only 'cli' is", 'backend')

    def declared_path(base, value, field):
        if not isinstance(value, str) or not value:
            problem('manifest-invalid', f'`{field}` must be a non-empty string', field)
            return None
        if Path(value).is_absolute() or PureWindowsPath(value).drive or '..' in Path(value).parts:
            problem('unsafe-path', f'`{field}` must be a relative path inside the harness: {value!r}', field)
            return None
        try:
            return _owned(root, base / value)
        except ValueError as exc:
            problem('unsafe-path', str(exc), field)
        except OSError as exc:
            code = {'entrypoint': 'entrypoint-missing', 'install': 'install-missing'}.get(field, 'manifest-invalid')
            problem(code, f'{field} {value!r} could not be read: {exc}', field)
        return None

    sub = man.get("path", ".")
    base = declared_path(root, sub, 'path')
    if base is not None and not base.is_dir():
        problem('manifest-invalid', '`path` must name a directory', 'path')
        base = None
    declared = man.get("entrypoint")
    if base is not None and isinstance(declared, str) and declared:
        entry = declared_path(base, declared, 'entrypoint')
        if entry is not None and not entry.is_file():
            problem('entrypoint-missing', f'entrypoint {declared!r} is not a regular file', 'entrypoint')

    install = man.get('install')
    if base is not None and install is not None:
        entry = declared_path(base, install, 'install')
        if entry is not None and not entry.is_file():
            problem('install-missing', f'install file {install!r} is not a regular file', 'install')

    kinds = man.get('env_kinds')
    if kinds is not None and (not isinstance(kinds, list) or any(not isinstance(k, str) or not k for k in kinds)):
        problem('manifest-invalid', '`env_kinds` must be a list of non-empty strings', 'env_kinds')
    if "mock_model" in man and (man["mock_model"] != mock_model.PROFILE or kinds not in (None, ["files"])):
        problem('manifest-invalid', '`mock_model` must be "chat-completions" and requires a files harness',
                'mock_model')
    if "smoke_mock_model" in man and man["smoke_mock_model"] not in mock_model.SMOKE_PROFILES:
        problem('manifest-invalid', '`smoke_mock_model` must be "chat-completions" or "responses"',
                'smoke_mock_model')

    role = man.get("role", "harness")
    if role not in ROLES:
        problem('manifest-invalid', f"role {role!r} is not one of {list(ROLES)}", 'role')

    from eval.ckpt.source_tree import BUN_GENERATED, PYTHON_GENERATED, runtime_spec
    try:
        runtime = runtime_spec(root)
    except (OSError, ValueError) as exc:
        problem('manifest-invalid', str(exc), 'runtime')
        runtime = None
    ignored = (PYTHON_GENERATED if runtime and runtime["kind"] == "python"
               else BUN_GENERATED if runtime else _NOT_SOURCE)
    if runtime and runtime["kind"] == "python":
        try:
            from harnessgrad.execution.python_runtime.python_harness_runtime import descriptor, source_fingerprint
            descriptor(root)
            source_fingerprint(root)
        except (OSError, ValueError) as exc:
            problem('manifest-invalid', str(exc), 'runtime')
    try:
        # Check links throughout the source, not only the declared entrypoint.
        _tree_files(root, ignored)
        if base is not None:
            for detail in _compile_problems(base, ignored, boundary=root):
                problem('manifest-invalid', detail)
    except (OSError, ValueError) as exc:
        problem('unsafe-path', f'harness source could not be read safely: {exc}')
    return problems


def validate(root: Path, smoke: bool, *, work_root: Path | None = None) -> list[str]:
    """Compatibility adapter for existing CLI and candidate string diagnostics."""
    root = Path(root)
    errs = [p['detail'] for p in check(root)]
    if errs:
        return errs
    try:
        man = json.loads((root/'harness.json').read_text(encoding='utf-8'))
    except (OSError, ValueError) as exc:
        return [f'harness.json could not be read as UTF-8 JSON: {exc}']
    if not isinstance(man, dict):
        return ['harness.json must contain a JSON object']
    unknown = [k for k in man if k not in KNOWN and not k.startswith('_')]
    if unknown:
        print(f"  note: extra manifest keys ignored by the platform: {unknown}")
    if smoke:
        runtime = man.get('runtime')
        if isinstance(runtime, dict) and runtime.get('kind') == 'python':
            return [_MANAGED_PYTHON_SMOKE_UNSUPPORTED]
        return _sandbox_smoke(root, work_root)

    return errs


_SMOKE_TIMEOUT = 120


def _sandbox_smoke(root, work_root):
    scratch = tempfile.TemporaryDirectory(prefix="hg-cli-smoke-") if work_root is None else nullcontext()
    with scratch as directory:
        target = Path(directory) / "work" if work_root is None else work_root
        return [problem["detail"] for problem in smoke(root, platform=ROOT, work_root=target,
                                                        trusted_external=True)]


def _smoke_tail(stdout, stderr) -> str:
    def tail(value):
        if isinstance(value, bytes):
            value = value.decode('utf-8', errors='replace')
        return '\n'.join((value or '').splitlines()[-20:])[-16000:]
    return f"stdout tail:\n{tail(stdout)}\nstderr tail:\n{tail(stderr)}"


@contextmanager
def _smoke_temporary(parent, prefix, io_budget=None):
    """Reserve before writing; release transient bytes only after owned cleanup."""
    reserved = 0
    directory = None
    def charge(amount):
        nonlocal reserved
        if io_budget is not None:
            io_budget(amount)
        reserved += amount
    try:
        charge(4096)
        directory = Path(tempfile.mkdtemp(prefix=prefix,dir=parent))
        yield directory,charge
    finally:
        if directory is not None:
            shutil.rmtree(directory)
        if reserved and io_budget is not None:
            io_budget(-reserved)


def _smoke_copy(source, target, charge, *, root, ignored=(), managed=False, allow_links=False):
    mode = source.lstat().st_mode
    if stat.S_ISDIR(mode):
        charge(4096)
        target.mkdir()
        for child in source.iterdir():
            if child.name in ignored:
                continue
            if managed:
                from eval.ckpt.source_tree import PYTHON_GENERATED, PYTHON_BYTECODE
                if child.name in PYTHON_GENERATED or child.name.endswith(PYTHON_BYTECODE):
                    continue
            if source == root and child.name == '.state':
                continue  # State is per-task tmpfs, never the uploaded cache contents.
            _smoke_copy(child, target/child.name, charge, root=root, ignored=ignored,
                        managed=managed, allow_links=allow_links)
    elif stat.S_ISREG(mode):
        charge(4096)
        with source.open('rb') as incoming, target.open('xb') as output:
            while chunk := incoming.read(65536):
                charge(len(chunk))
                output.write(chunk)
        target.chmod(0o644 | (mode & 0o111))
    elif allow_links and stat.S_ISLNK(mode):
        try:
            owned = _owned(root, source)
        except ValueError as exc:
            raise OSError(str(exc)) from exc
        charge(4096)
        # The copy has the same relative layout. Rebase even absolute source links.
        target.symlink_to(os.path.relpath(owned, source.parent))
    else:
        raise OSError(f'smoke source contains a nonordinary entry: {source.name}')


def _smoke_work_root(path, io_budget):
    if path.is_dir():
        return
    _smoke_work_root(path.parent,io_budget)
    if io_budget is not None:
        io_budget(4096)
    path.mkdir()


def _smoke(entry: Path, *, runner, temp_root=None, io_budget=None) -> list[str]:
    """Run the harness on a trivial task and check it writes an answer.

    Deliberately trivial: this checks the *contract*, not the harness's quality.
    """
    errs: list[str] = []
    with _smoke_temporary(temp_root,'hg-validate-',io_budget) as (tmpd,charge):
        task = tmpd / "task.json"
        payload = json.dumps({
            "task_id": "smoke",
            "goal": "Write the word ok into answer.txt.",
        }).encode('utf-8')
        charge(4096+len(payload))
        task.write_bytes(payload)
        try:
            argv = [sys.executable, str(entry.resolve()), "--task", str(task),
                    "--workdir", str(tmpd)]
            proc = runner(argv, tmpd)
        except subprocess.TimeoutExpired as exc:
            return [f"smoke run timed out after {_SMOKE_TIMEOUT}s; "
                    + _smoke_tail(exc.stdout, exc.stderr)]
        except OSError as exc:
            return [f"smoke run could not start: {exc}"]

        if proc.returncode != 0:
            errs.append(f"smoke run exited {proc.returncode}; "
                        + _smoke_tail(proc.stdout, proc.stderr))
        if not (tmpd / "answer.txt").exists():
            errs.append("smoke run did not write answer.txt (required: F3); "
                        + _smoke_tail(proc.stdout, proc.stderr))
    return errs


def prepared_dependency_binding(root: Path) -> dict:
    """Read-only template source/dependency check, not actor-source admission.

    Installed templates may contain installer-generated bytecode. Only the later
    source-only snapshot is admitted as executable candidate source.
    """
    from harnessgrad.execution.python_runtime import python_exec_runtime, python_harness_runtime
    if python_exec_runtime.descriptor(root) is not None:
        return python_exec_runtime.prepare(root, build=False,
            envs={'smoke': {'kind': 'files'}})['identity']
    return python_harness_runtime.identity(root)


def smoke(root: Path, *, platform: Path, work_root: Path, io_budget=None, trusted_external=False) -> list[dict]:
    """Shared smoke contract in the existing sandbox, with no host fallback.

    CLI smoke can mount an admitted external release. Uploaded paths are never
    runtime mounts. A charged private copy stays read-only, with the runner's
    per-task state tmpfs and a separate writable task directory.
    This is an interface probe, not a benchmark measurement.
    """
    from eval.ckpt.source_tree import BUN_GENERATED
    from eval.containers import bun_runtime, external_runtime, npm_runtime, sandbox
    from eval.service.modelgate import GatewayUnavailable
    from eval.service.native_model_route import NativeModelRoute
    from harnessgrad.execution import candidate_runtime
    from harnessgrad.execution.python_runtime import python_exec_runtime

    root, platform, work_root = Path(root).resolve(), Path(platform).resolve(), Path(work_root).resolve()
    if (work_root == platform or work_root.is_relative_to(platform)
            or root == work_root or root.is_relative_to(work_root)
            or work_root.is_relative_to(root)):
        return [{'code': 'service-not-ready', 'detail': 'smoke work root must be separate from platform and source'}]
    problems = check(root)
    if problems:
        return problems
    man = json.loads((root/'harness.json').read_text(encoding='utf-8'))
    kind = (man.get('runtime') or {}).get('kind')
    managed = kind == 'python'
    bun = kind == 'bun'
    npm = npm_runtime.owns_source(man)
    if npm and not trusted_external:
        return [{'code': 'service-not-ready', 'detail': 'Pi editable smoke requires a trusted external installation'}]
    if bun and not trusted_external:
        return [{'code': 'service-not-ready', 'detail': 'Bun smoke requires a trusted local runtime'}]
    profile = man.get("smoke_mock_model", man.get("mock_model"))
    external_paths = ()
    try:
        adapter = external_runtime.adapter_name(man, root) if trusted_external else None
        if profile is None and adapter:
            # Older installations retain the manifest that was copied at install time.
            template = json.loads((ROOT / 'base_harness' / adapter / 'harness.json').read_text())
            profile = template.get("smoke_mock_model")
        if adapter and not (managed or bun):
            external_runtime.require_prepared(root, {})
            values = external_runtime.identities(root, {})
            if not any(identity.get("installation_sha256") for identity in values.values()):
                raise ValueError(f'prepare the external release with harnessgrad harness install {adapter}')
            external_paths = tuple(map(Path, man.get("runtime_paths") or ()))
    except (OSError, ValueError) as exc:
        return [{'code': 'service-not-ready', 'detail': str(exc)}]
    binding = None
    if managed:
        try:
            # Check prepared dependencies before allocating any smoke workspace.
            binding = prepared_dependency_binding(root)
        except (OSError, ValueError, candidate_runtime.RuntimeUnavailable) as exc:
            return [{'code': 'service-not-ready', 'detail': str(exc)}]
    state = root/'.state'
    if state.is_symlink() or (state.exists() and not state.is_dir()):
        return [{'code':'smoke-failed','detail':'.state must be an ordinary directory'}]
    env = {'PATH': '/usr/bin:/bin', 'HOME': '/tmp', 'TMPDIR': '/tmp',
           'HG_AGENT_BACKEND': 'mock', 'PYTHONDONTWRITEBYTECODE': '1'}
    limits = sandbox.configured_limits()

    def admit_copy():
        try:
            candidate_runtime.admit(copy_root, binding, envs={'smoke': {'kind': 'files'}}, sandbox=True)
        except ValueError as exc:
            # Classify malformed runtime/source declarations at their own boundary.
            # Caller quota failures can also inherit ValueError and must propagate.
            raise sandbox.SandboxUnavailable(str(exc)) from exc

    def run(argv, task_dir):
        try:
            runtime_paths = external_paths
            visible_paths = ()
            try:
                package_overlays = npm_runtime.overlays(copy_root) if npm else ()
            except ValueError as exc:
                raise sandbox.SandboxUnavailable(str(exc)) from exc
            if managed:
                admit_copy()
                artifact = python_exec_runtime.placement(binding)['artifact']
                runtime_paths = tuple(Path(path) for path in artifact['runtime_paths'])
                hidden = sandbox.hidden_trees(work_root, platform)
                visible_paths = tuple(path for path in runtime_paths
                                      if any(path.is_relative_to(tree) for tree in hidden))
                entry = Path(man.get('path', '.')) / man['entrypoint']
                argv = python_exec_runtime.actor_argv(binding, {'kind': 'files'}, copy_root, entry) + argv[2:]

            # Check infrastructure with trusted code before interpreting subject exit.
            try:
                ready = sandbox.run(['/bin/true'], platform=platform, work_root=work_root,
                                    task_dir=task_dir, env=env, repo=copy_root,
                                    timeout_s=_SMOKE_TIMEOUT, cwd=task_dir, network='none')
            except subprocess.TimeoutExpired as exc:
                raise sandbox.SandboxUnavailable('smoke namespace readiness probe timed out') from exc
            if ready.returncode:
                raise sandbox.SandboxUnavailable('smoke namespace could not start: '
                                                 + _smoke_tail(ready.stdout, ready.stderr))
            if managed:
                admit_copy()
            with ExitStack() as session:
                child_env, route_options = env, {}
                if bun:
                    bun_env = bun_runtime.admit(copy_root, env)
                    prepared = bun_runtime.prepare(copy_root, lifetime=session, environment=env)
                    bun_env['HG_HARNESS_BUN'] = prepared['execution_binary']
                    runtime_paths = tuple(Path(path) for path in prepared['runtime_paths'])
                    child_env = {**env, **bun_env}
                if profile:
                    model_env = session.enter_context(mock_model.environment(man["name"], child_env, profile=profile))
                    child_env = {**child_env, **model_env}
                    route = NativeModelRoute(model_env["HG_AGENT_BASE_URL"]).start()
                    session.callback(route.stop)
                    route_options = {"model_socket": route.socket_path, "model_path": route.path}
                result = sandbox.run(argv, platform=platform, work_root=work_root,
                                   task_dir=task_dir, env=child_env, repo=copy_root, state_dirs=(state,),
                                   timeout_s=_SMOKE_TIMEOUT, cwd=task_dir, network='none',
                                   limits=limits, runtime_paths=runtime_paths,
                                   visible_paths=visible_paths, platform_interpreter=not managed,
                                   package_overlays=package_overlays,
                                   opaque_source_dirs=('.git', '_harnessgrad', '.opencode-state', '.state') if managed else (),
                                   **route_options)
            if managed:
                admit_copy()
            return result
        except OSError as exc:
            raise sandbox.SandboxUnavailable(f'smoke sandbox could not start: {exc}') from exc

    try:
        _smoke_work_root(work_root,io_budget)
        with _smoke_temporary(work_root,'hg-smoke-source-',io_budget) as (temporary,charge):
            copy_root = temporary/'harness'
            ignored = BUN_GENERATED if bun else _NOT_SOURCE
            _smoke_copy(root, copy_root, charge, root=root, ignored=ignored, managed=managed,
                        allow_links=trusted_external and not managed)
            state = copy_root/'.state'
            charge(4096)
            state.mkdir()
            env['HARNESSGRAD_STATE'] = str(state)
            if managed:
                artifact = python_exec_runtime.placement(binding)['artifact']
                env = python_exec_runtime.actor_environment(env, artifact)
            base = copy_root/man.get('path','.')
            errors = _smoke(base/man['entrypoint'],runner=run,
                            temp_root=work_root.parent,io_budget=io_budget)
    except (sandbox.SandboxUnavailable, GatewayUnavailable, OSError, candidate_runtime.RuntimeUnavailable,
            bun_runtime.RuntimeUnavailable) as exc:
        return [{'code': 'service-not-ready', 'detail': str(exc)}]
    return [{'code': 'smoke-failed', 'detail': error} for error in errors]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("harness")
    ap.add_argument("--work-root", type=Path, help="external writable root for smoke (required for managed Python)")
    ap.add_argument("--check-runtime", action="store_true", help="read-only template source/prepared dependency check; not actor-source admission")
    ap.add_argument("--smoke", action="store_true",
                    help="also run the harness on a trivial task")
    args = ap.parse_args()

    root = Path(args.harness)
    print(f"validating {root}")
    from harnessgrad.execution import candidate_runtime
    managed = candidate_runtime.has_python(root) if not check(root) else False
    errs = validate(root, args.smoke and not managed, work_root=args.work_root)
    if not errs and args.check_runtime:
        if not managed:
            errs = ['--check-runtime requires a managed Python harness']
        else:
            try:
                prepared_dependency_binding(root)
            except (OSError, ValueError, RuntimeError) as exc:
                errs = [str(exc)]
    if not errs and args.smoke and managed:
        if args.work_root is None:
            errs = ['managed Python smoke requires --work-root outside source/platform; prepare with tools/configure_harness.py first']
        else:
            errs = [item['detail'] for item in smoke(root, platform=ROOT, work_root=args.work_root)]
    if errs:
        for e in errs:
            print(f"  FAIL  {e}")
        return 1
    print(f"  OK    harness.json valid"
          + (", prepared source/dependencies checked (actor source not admitted)" if args.check_runtime else "")
          + (", smoke run produced an answer" if args.smoke else ""))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
