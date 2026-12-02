"""Read-only, workspace-scoped file and Git views for the local Codex client."""
from contextlib import contextmanager
import codecs
import difflib
import errno
import os
from pathlib import Path
import selectors
import stat
import subprocess
import time
from urllib.parse import parse_qs

MAX_ENTRIES = 250
MAX_SCAN = 4096
MAX_TEXT = 64 * 1024
MAX_STATUS = 1024 * 1024
GIT_TIMEOUT = 8
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
REGULAR = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK

# Hidden application stores can contain credentials, history or evaluator state.
# The named exceptions are public repository conventions used by the project view.
PUBLIC_DOTFILES = {".github", ".gitignore", ".gitattributes", ".editorconfig"}
PRIVATE_NAMES = {"credentials", "credential", "secrets", "secret", "tokens", "auth", "token",
                 "private_key", "api_key", "service-account", "application_default_credentials"}
PRIVATE_SUFFIXES = {".key", ".pem", ".p12", ".pfx", ".kdbx", ".jks", ".keystore"}


class ViewError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def allowed_name(name):
    folded = name.casefold()
    stem = folded.split(".", 1)[0]
    if (not name or folded in {".", "..", "__pycache__"} or any(ord(c) < 32 or ord(c) == 127 for c in name)
            or "\\" in name or (name.startswith(".") and name not in PUBLIC_DOTFILES)
            or stem in PRIVATE_NAMES or folded.startswith(("id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"))
            or folded.startswith("sessions.sqlite3") or Path(folded).suffix in PRIVATE_SUFFIXES):
        return False
    try:
        name.encode("utf-8")
    except UnicodeError:
        return False
    return True


def parts_of(path, allow_root=False):
    if not isinstance(path, str) or len(path) > 4096:
        raise ViewError(400, "文件路径无效。")
    if allow_root and path in {"", "."}:
        return ()
    parts = path.split("/")
    if any(not part or part == "." or part == ".." for part in parts):
        raise ViewError(400, "请输入工作区内的相对文件路径。")
    if not all(allowed_name(part) for part in parts):
        raise ViewError(403, "此路径不在可浏览的工作区文件中。")
    return tuple(parts)


@contextmanager
def opened(workspace, parts, flags):
    # Opening each component relative to its already-open parent prevents a symlink
    # swap between containment checking and reading the file.
    fd = os.open(workspace, DIRECTORY)
    try:
        for index, part in enumerate(parts):
            next_fd = os.open(part, flags if index == len(parts) - 1 else DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        yield fd
    finally:
        os.close(fd)


def safe_type(workspace, parts):
    """Return the current type, including a missing file in a deleted directory."""
    try:
        with opened(workspace, parts[:-1], DIRECTORY) as parent:
            mode = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False).st_mode
    except FileNotFoundError:
        return "missing"
    except (NotADirectoryError, PermissionError):
        return "unavailable"
    if stat.S_ISREG(mode):
        return "file"
    if stat.S_ISDIR(mode):
        return "directory"
    return "unavailable"


def tree(workspace, parts):
    entries = []
    truncated = False
    with opened(workspace, parts, DIRECTORY) as directory, os.scandir(directory) as children:
        for count, child in enumerate(children):
            if count >= MAX_SCAN:
                truncated = True
                break
            if not allowed_name(child.name):
                continue
            if child.is_dir(follow_symlinks=False):
                kind = "directory"
            elif child.is_file(follow_symlinks=False):
                kind = "file"
            else:
                continue
            path = "/".join((*parts, child.name))
            entries.append({"name": child.name, "path": path, "type": kind})
    entries.sort(key=lambda entry: (entry["type"] != "directory", entry["name"].casefold(), entry["name"]))
    return {"path": "/".join(parts), "entries": entries[:MAX_ENTRIES], "truncated": truncated or len(entries) > MAX_ENTRIES}


def utf8(data, truncated=False):
    # ASCII control bytes other than common text whitespace also identify binary data.
    if any(byte < 32 and byte not in (9, 10, 13) for byte in data):
        raise ViewError(415, "此文件为二进制，无法作为文本预览。")
    try:
        return codecs.getincrementaldecoder("utf-8-sig")().decode(data, final=not truncated)
    except UnicodeDecodeError as exc:
        raise ViewError(415, "仅支持 UTF-8 文本预览。") from exc


def read_text(workspace, parts):
    with opened(workspace, parts, REGULAR) as fd:
        mode = os.fstat(fd).st_mode
        if not stat.S_ISREG(mode):
            raise ViewError(415, "请选择普通文本文件。")
        with os.fdopen(os.dup(fd), "rb") as stream:
            data = stream.read(MAX_TEXT + 1)
    truncated = len(data) > MAX_TEXT
    return mode, utf8(data[:MAX_TEXT], truncated), truncated


def file_text(workspace, parts):
    _, content, truncated = read_text(workspace, parts)
    return {"path": "/".join(parts), "text": content, "truncated": truncated}


def git(workspace, *args, limit=MAX_TEXT):
    """Bound both pipe bytes and wall time, even for a very large change set."""
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0", GIT_LITERAL_PATHSPECS="1",
               GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_NO_REPLACE_OBJECTS="1",
               GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="", LC_ALL="C")
    command = ["git", "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
               "-c", "core.quotepath=false", *args]
    try:
        process = subprocess.Popen(command, cwd=workspace, env=env, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except FileNotFoundError as exc:
        raise ViewError(503, "本机未安装 Git。") from exc
    data = bytearray()
    deadline = time.monotonic() + GIT_TIMEOUT
    with process, process.stdout, selectors.DefaultSelector() as selector:
        try:
            selector.register(process.stdout, selectors.EVENT_READ)
            while len(data) <= limit:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not selector.select(remaining):
                    raise ViewError(503, "Git 操作超时。")
                chunk = os.read(process.stdout.fileno(), min(65536, limit + 1 - len(data)))
                if not chunk:
                    break
                data.extend(chunk)
            truncated = len(data) > limit
            if truncated:
                process.kill()
            code = process.wait(timeout=max(.05, deadline - time.monotonic()))
        except subprocess.TimeoutExpired as exc:
            raise ViewError(503, "Git 操作超时。") from exc
        finally:
            if process.poll() is None:
                process.kill()
    return bytes(data[:limit]), code, truncated


def git_filters(workspace):
    # Git can invoke repository-configured clean/process filters while examining
    # a worktree. These views only read local data and never need executable filters.
    keys, code, cut = git(workspace, "config", "--name-only", "-z", "--get-regexp",
                          r"^filter\..*\.(clean|smudge|process|required)$")
    if cut or code not in (0, 1):
        raise ViewError(503, "无法读取当前 Git 配置。")
    args = []
    for raw in sorted(set(keys.rstrip(b"\0").split(b"\0")) - {b""}):
        key = os.fsdecode(raw)
        args.extend(["-c", key + ("=false" if key.endswith(".required") else "=")])
    return args


def git_info(workspace):
    """Porcelain -z paths are repo-relative, even when the project is a subdirectory."""
    top, code, _ = git(workspace, "rev-parse", "--show-toplevel")
    if code:
        return None
    root = Path(os.fsdecode(top.rstrip(b"\n"))).resolve()
    if not Path(workspace).resolve().is_relative_to(root):
        return None
    raw, code, _ = git(workspace, "rev-parse", "--show-prefix")
    if code:
        return None
    prefix = raw.rstrip(b"\n")
    branch, code, _ = git(workspace, "symbolic-ref", "--quiet", "--short", "HEAD")
    if code:
        branch, code, _ = git(workspace, "rev-parse", "--short", "HEAD")
    return prefix, branch.decode("utf-8", errors="replace").strip() if not code else None


def git_modes(workspace, path):
    modes = []
    for args in (("ls-files", "--stage", "-z", "--", path), ("ls-tree", "-z", "HEAD", "--", path)):
        data, _, truncated = git(workspace, *args)
        if truncated or data.count(b"\0") > 3:  # Multiple index stages can describe one conflicted file.
            raise ViewError(415, "请选择单个普通文件。")
        for record in data.split(b"\0"):
            if not record:
                continue
            header, separator, name = record.partition(b"\t")
            if not separator or name != path.encode():
                raise ViewError(415, "请选择单个普通文件。")
            modes.append(header.split(b" ", 1)[0])
    if any(mode not in {b"100644", b"100755"} for mode in modes):
        raise ViewError(403, "此路径不在可浏览的工作区文件中。")
    return modes


def changes(workspace):
    info = git_info(workspace)
    if info is None:
        return {"branch": None, "entries": [], "truncated": False}
    prefix, branch = info
    data, code, truncated = git(workspace, *git_filters(workspace), "status", "--porcelain=v1", "-z", "--no-renames",
                                "--ignore-submodules=all", "--untracked-files=all", "--", ".", limit=MAX_STATUS)
    if code and not truncated:
        raise ViewError(503, "无法读取当前 Git 状态。")
    result = []
    # The last partial NUL-delimited record is never a usable path.
    deadline = time.monotonic() + GIT_TIMEOUT
    for index, record in enumerate(data.split(b"\0")[:-1]):
        if index >= MAX_SCAN or time.monotonic() >= deadline:
            truncated = True
            break
        if len(record) < 4 or record[2:3] != b" " or not record[3:].startswith(prefix):
            continue
        try:
            path = record[3 + len(prefix):].decode("utf-8")
            parts = parts_of(path)
            kind = safe_type(workspace, parts)
            if kind not in {"file", "missing"}:
                continue
            if kind == "missing":
                git_modes(workspace, path)
        except (UnicodeError, ViewError, PermissionError, NotADirectoryError):
            continue
        if len(result) >= MAX_ENTRIES:
            truncated = True
            break
        result.append({"path": path, "status": record[:2].decode("ascii")})
    return {"branch": branch, "entries": result, "truncated": truncated}


def diff(workspace, parts):
    path = "/".join(parts)
    if git_info(workspace) is None:
        raise ViewError(409, "当前工作区没有 Git 仓库。")
    kind = safe_type(workspace, parts)
    if kind not in {"file", "missing"}:
        raise ViewError(403, "请选择工作区内的普通文件。")
    modes = git_modes(workspace, path)
    if not modes:
        if kind == "missing":
            raise ViewError(404, "找不到该文件。")
        # Ignored untracked paths are not a Git change.
        others, code, _ = git(workspace, "ls-files", "--others", "--exclude-standard", "-z", "--", path)
        if code:
            raise ViewError(503, "无法读取该文件的差异。")
        if path.encode() not in others.split(b"\0"):
            return {"path": path, "text": "", "truncated": False}
        mode, content, source_cut = read_text(workspace, parts)
        lines = content.splitlines()
        body = "\n".join(difflib.unified_diff([], lines, "/dev/null", "b/" + path, lineterm=""))
        git_mode = "100755" if mode & stat.S_IXUSR else "100644"
        header = f"diff --git a/{path} b/{path}\nnew file mode {git_mode}\n"
        if body:
            body += "\n"
        if lines and not source_cut and not content.endswith("\n"):
            body += "\\ No newline at end of file\n"
        data = (header + body).encode("utf-8")
        truncated = len(data) > MAX_TEXT or source_cut
        return {"path": path, "text": utf8(data[:MAX_TEXT], truncated), "truncated": truncated}

    # Show staged and unstaged patches separately. A worktree that reverses an
    # indexed change must still show both changes. --cached works on unborn HEAD.
    chunks = []
    remaining = MAX_TEXT
    truncated = False
    filters = git_filters(workspace)
    for title, flags in (("暂存区", ["--cached"]), ("工作区", [])):
        data, code, cut = git(workspace, *filters, "diff", *flags, "--relative", "--no-color", "--no-renames",
                              "--no-ext-diff", "--no-textconv", "--ignore-submodules=all",
                              "--src-prefix=a/", "--dst-prefix=b/", "--", path, limit=remaining)
        if code and not cut:
            raise ViewError(503, "无法读取该文件的差异。")
        if any(line.startswith((b"Binary files ", b"GIT binary patch")) for line in data.splitlines()):
            raise ViewError(415, "二进制差异不支持文本预览。")
        if data or cut:
            chunk = title.encode() + b"\n" + data
            chunks.append(chunk[:remaining])
            cut = cut or len(chunk) > remaining
            remaining -= len(chunks[-1])
        if cut:
            truncated = True
            break
    return {"path": path, "text": utf8(b"".join(chunks), truncated), "truncated": truncated}


def handle_project_get(handler, path, query, workspace):
    operations = {"/api/project/tree": tree, "/api/project/file": file_text,
                  "/api/project/changes": changes, "/api/project/diff": diff}
    operation = operations.get(path)
    if operation is None:
        return False
    try:
        try:
            params = parse_qs(query, keep_blank_values=True, errors="strict", max_num_fields=3)
        except (ValueError, UnicodeError) as exc:
            raise ViewError(400, "请求参数无效。") from exc
        if any(key != "path" or len(values) != 1 for key, values in params.items()) or (operation is changes and params):
            raise ViewError(400, "请求参数无效。")
        if operation is changes:
            result = changes(workspace)
        else:
            parts = parts_of(params.get("path", [""])[0], allow_root=operation is tree)
            result = operation(workspace, parts)
        handler.send_json(200, result)
    except ViewError as exc:
        handler.send_json(exc.status, {"error": str(exc)})
    except (FileNotFoundError, NotADirectoryError):
        handler.send_json(404, {"error": "找不到该工作区文件或目录。"})
    except OSError as exc:
        forbidden = exc.errno in {errno.EACCES, errno.EPERM, errno.ELOOP}
        handler.send_json(403 if forbidden else 400, {"error": "无法读取该工作区路径。"})
    return True
