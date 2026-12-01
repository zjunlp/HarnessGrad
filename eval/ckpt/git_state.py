"""Harness state, backed by git. See INTERFACE.md §1 and §4.

Why git and not tarballs: a harness is code, so the state of the art in
versioning code already exists. Commits give us checkpoints, prefixes give us
rollback, and identical prefixes are deduplicated for free.
"""
from __future__ import annotations

from eval.ckpt.source_tree import PYTHON_BYTECODE, PYTHON_GENERATED, copy_harness, has_python_runtime, runtime_spec

import json
import os
import shutil
import subprocess
from pathlib import Path, PurePosixPath

#: The harness's own writable scratch space inside its tree during a task. Named
#: here because three modules need to agree on it: `init_repo` creates it,
#: `eval/containers/sandbox.py` makes it writable, and `run_one` exports its path.
STATE_DIRNAME = ".state"
CHECKPOINT_FILES = "checkpoint_files"


def _git_environment():
    """Isolate framework Git only; native harness child env is unchanged."""
    from harnessgrad.env_file import reviewed_environment_only
    if not reviewed_environment_only():
        return None
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_SYSTEM='/dev/null',
               GIT_CONFIG_NOSYSTEM='1', GIT_ATTR_NOSYSTEM='1', GIT_TEMPLATE_DIR='',
               GIT_CONFIG_COUNT='3', GIT_CONFIG_KEY_0='core.hooksPath', GIT_CONFIG_VALUE_0='/dev/null',
               GIT_CONFIG_KEY_1='core.attributesFile', GIT_CONFIG_VALUE_1='/dev/null',
               GIT_CONFIG_KEY_2='init.templateDir', GIT_CONFIG_VALUE_2='')
    return env


def _git(repo: Path, *args: str, input: str | None = None) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args],
        input=input, check=True, capture_output=True, text=True, errors="replace", env=_git_environment(),
    ).stdout


#: What a harness's identity excludes: **the instrument's own state, never the harness**.
#:
#: A harness is code, and `content_sha` is a git tree hash, so whatever is committed into
#: the tree is part of what the harness *is*. Every file that is not harness code is
#: therefore a way for a round that changed nothing to mint a new `harness_sha` -- and the
#: cache key is `(harness_sha, task_id)`, so that round is re-measured and the curve shows
#: movement no method made. The list is the class, not the two instances the platform was
#: first bitten by:
#:
#: * `_harnessgrad/` -- the platform<->method channel;
#: * `__pycache__/`, `*.pyc` -- bytecode from the process-call entrypoints;
#: * `.state/` -- the one writable place inside an otherwise read-only tree
#:   (`eval/containers/sandbox.py`), so its contents are by definition not harness state;
#: * `*.bak`, `*.orig`, `*.rej`, `*~` -- **the improver's own bookkeeping**, which is what
#:   the previous four-rule list was missing. Measured (`v10-dgm`, 2026-10-05): an improver
#:   wrote `agent.py.bak` (635 lines) beside its 3-line edit to `agent.py`, the backup was
#:   committed, and the round's diff and sha both reported it
#:   (`runs/v10-dgm/state_after_round3/agent.py.bak`).
#:
#: Excluding a *real* file that happens to carry one of these names is the accepted cost:
#: it is a narrower loss than a curve that moves when nothing did, and a method that means
#: to ship a file can decline to name it like a backup. A rule that *rejects* such a file
#: instead of ignoring it is a different change -- it needs a pre-execution check, and it
#: belongs with the candidate preflight rather than here.
IGNORED_HARNESS_STATE = ("_harnessgrad/", "__pycache__/", "*.pyc", ".state/",
                         "*.bak", "*.orig", "*.rej", "*~")


def _generated_checkpoint_path(path: PurePosixPath) -> bool:
    return (any(part in PYTHON_GENERATED for part in path.parts)
            or path.name.endswith((*PYTHON_BYTECODE, ".bak", ".orig", ".rej", "~")))


def checkpoint_file(relative: str) -> bool:
    """Can a release file enter a portable candidate's tracked source?"""
    if not isinstance(relative, str) or any(char in relative for char in ("\\", "\0", "\r", "\n")):
        return False
    try:
        relative.encode("utf-8")
    except UnicodeEncodeError:
        return False
    path = PurePosixPath(relative)
    return (bool(path.parts) and not path.is_absolute() and path.as_posix() == relative
            and ".." not in path.parts and not _generated_checkpoint_path(path))


def _checkpoint_files(root: Path) -> set[str]:
    path = root / "harness.json"
    if not path.is_file():
        return set()
    declaration = manifest(root)
    if not isinstance(declaration, dict):
        raise ValueError("harness.json must be an object")
    files = declaration.get(CHECKPOINT_FILES, [])
    if not isinstance(files, list) or any(not checkpoint_file(name) for name in files):
        raise ValueError("checkpoint_files must list owned source paths outside generated state")
    return set(files)


def _stage_checkpoint_files(root: Path, files: set[str], *, check_source=False) -> None:
    """Stage declared ignored source and, for measurement, check for omissions."""
    if not files and not check_source:
        return
    names = _git(root, "ls-files", "--others", "--ignored", "--exclude-standard", "-z")
    ignored = set(names.split("\0")) - {""}
    if check_source:
        omitted = sorted(name for name in ignored - files
                         if not _generated_checkpoint_path(PurePosixPath(name)))
        if omitted:
            paths = ", ".join(repr(name) for name in omitted[:10])
            if len(omitted) > 10:
                paths += f" and {len(omitted) - 10} more"
            raise ValueError(f"Git would omit candidate source: {paths}. "
                             "Rename these files or add exact exceptions to .gitignore.")
    selected = sorted(files & ignored)
    canonical = root.resolve()
    for name in selected:
        path = canonical / name
        if path.is_symlink() or path.resolve() != path or not path.is_file():
            raise ValueError(f"Checkpoint source must be an owned regular file: {name}")
    if selected:
        _git(root, "--literal-pathspecs", "add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul",
             input="\0".join(selected) + "\0")


def _check_managed_source(root: Path) -> None:
    # Git initialisation writes .gitignore before runtime preparation. Reject
    # aliases now, while generated local environments remain outside source.
    if has_python_runtime(root):
        from harnessgrad.execution.python_runtime.python_harness_runtime import source_fingerprint
        source_fingerprint(root)


def init_repo(root: Path) -> None:
    """Turn `root` into a git repo with one commit holding its current contents."""
    _check_managed_source(root)
    if (root / ".git").exists():
        return
    checkpoint_files = _checkpoint_files(root)
    _git(root, "init", "-q")
    # `_harnessgrad/` is the framework<->Trainer channel, not part of the
    # harness. If it were committed, a no-op Trainer would still mint a new
    # sha every round and the control curve would look like movement.
    gi = root / ".gitignore"
    existing = gi.read_text() if gi.exists() else ""
    # `IGNORED_HARNESS_STATE` states the principle and the measured instances behind it.
    spec = runtime_spec(root)
    rules = IGNORED_HARNESS_STATE + (("node_modules/", ".opencode-state/")
                                     if spec and spec["kind"] in ("bun", "npm") else ())
    if has_python_runtime(root):
        rules += (".venv/", "venv/", "node_modules/", "*.pyo")
    for rule in rules:
        if rule not in existing:
            existing = existing.rstrip("\n") + f"\n{rule}\n"
    gi.write_text(existing)
    # Created here, once per run, rather than on demand: the sandbox mounts a
    # writable tmpfs over this path, and a mount target has to exist. Creating it
    # at staging time also means every harness in every run has it, so its presence
    # never becomes a difference between two candidates' sha.
    (root / STATE_DIRNAME).mkdir(exist_ok=True)
    _git(root, "config", "user.email", "harnessgrad@local")
    _git(root, "config", "user.name", "HarnessGrad")
    _git(root, "add", "-A")
    _stage_checkpoint_files(root, checkpoint_files)
    _git(root, "commit", "-q", "-m", "H0: base harness")
    # If the repo already had the ignore rule before this commit, git would have
    # tracked the staged files; drop them from the index so the rule takes hold.
    _git(root, "rm", "-r", "--cached", "-q", "--ignore-unmatch", "_harnessgrad")


def commit_state(repo: Path, message: str, *, check_source=False, rejected_candidate=False) -> str:
    """Commit whatever moved, and return the harness's **content address**.

    A harness is code, so its identity has to be the identity of code: equal content is
    the same harness. This used to return `HEAD` -- the commit sha -- and that is not a
    content address, because a commit also carries an author timestamp and a parent. It
    was wrong in a way that was invisible from the curve, and it cost real measurement.

    Measured on `loop-terminal_bench-26452c` (6 rounds x 5 tasks): rounds 2-5 reported
    four different `identity.harness_sha` values (`fd5a0e59`, `ff7beb56`, `6284989c`,
    `807eeac7`) for **one** tree. `git rev-parse <sha>^{tree}` is byte-identical
    (`88046acf`) for all of them, and every `diffs/round-N.patch` after round 1 is empty.
    So the curve reported four movements and the platform re-measured four times a
    harness that had not changed -- the cache key is `(harness_sha, task_id)`, so it
    could never hit. Nothing about the *behaviour* was wrong (the swap really does
    rebuild the tree from the candidate); the *name* of the state was.

    The tree hash is the right answer rather than a hash of the files we choose to count:
    git already computes it over the working tree's content, with `.gitignore` applied by
    construction, so the harness's own scratch (`.state/`) cannot enter it, and the
    object it names is in the object store -- `materialize` can `git archive` it, which
    it cannot do with a hash we computed ourselves. Two rounds whose trees match now
    genuinely report the same identity, and the cache starts working.

    Measurement callers enable `check_source` to reject ignored source that would
    be absent on restore. A rejected candidate can still be committed for evidence
    without applying the exceptions in its manifest.
    """
    files = set() if rejected_candidate else _checkpoint_files(repo)
    # Saved states retain mtimes. Equal-size replacements can therefore look
    # unchanged to Git's stat cache (for example with core.trustctime=false).
    # Stage additions/deletions first, then re-read all remaining tracked bytes.
    # Keep Git's clean filters, tracked/ignored distinction and tree addresses.
    _git(repo, "add", "-A")
    _stage_checkpoint_files(repo, files, check_source=check_source)
    _git(repo, "add", "--renormalize", "--update")
    dirty = _git(repo, "status", "--porcelain").strip()
    if dirty:
        _git(repo, "commit", "-q", "-m", message)
    return content_sha(repo)


def content_sha(repo: Path) -> str:
    """The tree hash of the current HEAD: equal content, equal name.

    A clean tree reuses the parent's tree, so this is stable for an unchanged harness
    without any extra bookkeeping -- the property `commit_state`'s docstring used to
    claim for the commit sha and did not have.
    """
    return _git(repo, "rev-parse", "HEAD^{tree}").strip()


def manifest(repo: Path) -> dict:
    return json.loads((repo / "harness.json").read_text())


def stage_workspace(harness_src: Path, work: Path) -> None:
    """Copy a harness repo into an isolated workspace and initialise its git.

    **`symlinks=True`, because a harness is a repo and git stores a symlink as a symlink.**
    The default follows them instead, which fails in both directions and was measured in one
    of them. A harness that ships a link into a large tree gets that tree *copied*: the
    `deepseek-harness` harness carries 277 links into a 2 GB DSH checkout, and staging recurred
    through the dependency graph for over 800 s per attempt while the driver sat in
    `shutil.copytree` and produced nothing (`runs/dsh-probe`, 2026-10-06). The other direction
    is worse: following a link out of the harness copies whatever it names into the workspace
    the harness is about to run in, so a link to a host file is a read of that file. Preserving
    the link keeps both the size and the boundary where the harness author put them.
    """
    _check_managed_source(harness_src)
    if work.exists():
        shutil.rmtree(work)
    copy_harness(harness_src, work, symlinks=True)
    init_repo(work)


def restore_index(repo: Path, sha: str) -> None:
    """Use the recorded tree as the index without overwriting working files."""
    _git(repo, "read-tree", sha)


def reset_hard(repo: Path, sha: str) -> None:
    """Put the working tree **and the index** back to the content named by `sha`.

    Needed because a method-driven run advances HEAD while it works. Without this,
    naming an earlier state is not enough to measure it: the evaluator reads the working
    tree, not the commit.

    `sha` is what `commit_state` returns -- a **tree** hash -- and a tree is not a commit,
    so both of the obvious spellings fail on it, each in its own way (measured):

        git checkout --force <tree>     error: pathspec ... did not match any file(s)
        git reset --hard <tree>         fatal: ... is a tree, not a commit

    `read-tree` writes the tree into the index, `checkout-index -af` writes the index to
    the worktree, and `clean -fd` removes what the tree does not have. The three together
    are what `reset --hard` would have done, and they are idempotent.

    HEAD is deliberately left where it was when `sha` is a tree: a tree cannot be a HEAD,
    and nothing downstream needs one. Everything that reads a state names it explicitly
    (`materialize`, `diff`, `_touched_paths`), and `commit_state` re-reads the worktree
    through `git add -A`. The one visible symptom is that `git status` reports the
    difference between the stale HEAD and the restored index; that is a property of this
    function's contract, not a leak, and it is written here because the next reader will
    see it.

    A **commit** is accepted too, and reset the ordinary way. `commit_state` stopped
    returning commits, but a caller holding one from an older record (or from `HEAD`
    directly, as `test_materialize_reads_dangling_commits` does) must not break: the
    distinction is one `git cat-file -t` away, and guessing wrong is a hard failure in
    the middle of a paid run.
    """
    kind = _git(repo, "cat-file", "-t", sha).strip()
    if kind == "commit":
        _git(repo, "reset", "-q", "--hard", sha)
        _git(repo, "clean", "-qfd")
        return
    restore_index(repo, sha)
    _git(repo, "checkout-index", "-af")
    _git(repo, "clean", "-qfd")


def base_commit(repo: Path) -> str:
    """The first commit, i.e. the state every trajectory starts from."""
    return _git(repo, "rev-list", "--max-parents=0", "HEAD").strip().splitlines()[-1]


def check_checkpoint_runtime(root: Path) -> None:
    """Detect old Hermes exports that Git restored without the installed version stamp."""
    from eval.containers.external_runtime import adapter_name

    if not (root / "harness.json").is_file():
        return
    try:
        data = manifest(root)
    except (UnicodeError, json.JSONDecodeError):
        return
    runtime = data.get("runtime") if isinstance(data, dict) else None
    if (isinstance(runtime, dict) and runtime.get("kind") == "python"
            and adapter_name(data, root) == "hermes-agent"):
        stamp = root.resolve() / "hermes/install-stamp.json"
        if stamp.resolve() != stamp or not stamp.is_file():
            raise ValueError("Hermes checkpoint is missing its installed version stamp")


def materialize(repo: Path, sha: str, dest: Path) -> int:
    """Write the complete tree at `sha` into `dest`. Returns the file count.

    Why this exists: a method that can only be handed the *current* harness cannot
    implement any rule whose contribution is *which previous state to build on*.
    That is not a small family -- SICA picks the newest iteration clearing a
    confidence bound, DGM samples a parent from an archive of every variant,
    HyperAgents penalises parents by child count, RRSI carries a frontier. With
    only the incumbent on disk, every one of those rules reduces to "hill-climb",
    and the method looks identical to the plain loop while claiming to be itself.

    `git archive` rather than a checkout: it reads the object store directly, so it
    works on the dangling commits mode A leaves behind after `reset_hard`, and it
    cannot disturb the working tree it is reading from. `.gitignore`d paths
    (`_harnessgrad/`, `.state/`) are excluded by construction, so a staged state is
    the harness alone.
    """
    import io
    import tarfile

    blob = subprocess.run(
        ["git", "-C", str(repo), "archive", "--format=tar", sha],
        check=True, capture_output=True,
    ).stdout
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)
    with tarfile.open(fileobj=io.BytesIO(blob)) as tar:
        # `filter="data"` refuses absolute paths, `..` and special files. These
        # archives are our own commits, but a harness is arbitrary code and the
        # extraction happens with the platform on disk.
        try:
            tar.extractall(dest, filter="data")
        except TypeError:                                       # Python < 3.12
            tar.extractall(dest)
    check_checkpoint_runtime(dest)
    return sum(1 for p in dest.rglob("*") if p.is_file())
