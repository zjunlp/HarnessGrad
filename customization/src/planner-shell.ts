import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import type { analysisLimits } from './resource-limits.ts'

export type WorkspaceConfig = ReturnType<typeof analysisLimits> & { launcher?: string }

export function localPath(path: unknown) {
  // Pi normalizes these spaces to ASCII. The shell and JSON do not. Linux
  // tmpfs limits each component to 255 bytes. Never accept a lossy spelling.
  if (typeof path !== 'string' || !path.isWellFormed() || /[\0\u00a0\u2000-\u200a\u202f\u205f\u3000]/.test(path)) return
  const name = path.replace(/^\/work\//, '').replace(/^(\.\/)+/, '')
  if (!name.split('/').some(segment => !segment || segment === '..' || segment === '.' || Buffer.byteLength(segment) > 255)) return name
}

// The shell sees a *copy* of this role's scratch space. Its only way to send
// changes back is a snapshot of ordinary UTF-8 files. In particular, no
// project, service home, credential, session socket or host scratch is mounted.
const bootstrap = String.raw`
import ctypes, errno, json, os, resource, stat, subprocess, sys, tempfile
from pathlib import Path
memory, output, scratch = map(int, sys.argv[1:])
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
lib = ctypes.CDLL("libseccomp.so.2")
lib.seccomp_init.restype = ctypes.c_void_p
policy = ctypes.c_void_p(lib.seccomp_init(0x7fff0000))
if not policy: raise RuntimeError()
for name in "socket keyctl request_key add_key io_uring_setup ptrace".split():
    nr = lib.seccomp_syscall_resolve_name(name.encode())
    if nr < 0 or lib.seccomp_rule_add(policy, 0x00050000 | errno.EPERM, nr, 0) != 0:
        raise RuntimeError()
if lib.seccomp_load(policy) != 0: raise RuntimeError()
lib.seccomp_release(policy)
data = json.load(sys.stdin)
for name, text in data["files"]:
    p = Path(name)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(text.encode())
with tempfile.TemporaryFile() as out:
    proc = subprocess.run(["/bin/bash", "--norc", "--noprofile", "-c", data["command"]],
                          stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT)
    out.seek(0)
    captured = out.read(output+1)
result = dict(output=captured[:output].decode(errors="replace"),
              truncated=len(captured)>output, exitCode=proc.returncode)
files = []
try:
    def fail(error): raise error
    for root, folders, names in os.walk(".", onerror=fail):
        if any(Path(root, d).is_symlink() for d in folders): raise ValueError()
        for filename in names:
            path = Path(root, filename)
            st = path.lstat()
            if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1: raise ValueError()
            scratch -= st.st_size + len(str(path).encode())
            if scratch < 0: raise ValueError()
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as f:
                if not os.path.samestat(st, os.fstat(fd)): raise ValueError()
                content = f.read(st.st_size+1)
            if len(content) != st.st_size or b"\x00" in content: raise ValueError()
            files.append([str(path), content.decode()])
    result["files"] = files
except (OSError, ValueError, MemoryError):
    result["snapshotError"] = True
json.dump(result, sys.stdout, ensure_ascii=False)
`

export type ShellResult = { exitCode?: number; output?: string; truncated?: boolean; error?: string }

export async function shell(
  files: Map<string, string>, settings: WorkspaceConfig, command: string, seconds?: number, signal?: AbortSignal,
): Promise<ShellResult> {
  const { launcher, memory, output, scratch, timeout } = settings
  if (!launcher) return { error: '未配置隔离终端，仍可用工作区文件和内联实验。' }
  if (seconds !== undefined && (!Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2 ** 31 - 1))
    return { error: 'timeout 请指定 Node 定时器可用的正秒数。' }
  const limit = seconds === undefined ? timeout : Math.min(timeout || Infinity, Math.ceil(seconds * 1000))
  const timer = limit ? AbortSignal.timeout(limit) : undefined
  const stop = timer && signal ? AbortSignal.any([timer, signal]) : timer ?? signal
  const sdk = fileURLToPath(new URL('./planner-experiment.py', import.meta.url))
  const failure = '工作区终端执行失败，请检查 Bubblewrap、Python、libseccomp 及分析资源配置。文件保持原状。'
  signal?.throwIfAborted()
  try {
    const child = spawn(launcher, [
      '--unshare-user', '--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--disable-userns', '--cap-drop', 'ALL', '--clearenv', '--new-session', '--die-with-parent',
      '--ro-bind', '/usr/bin', '/usr/bin', '--ro-bind', '/usr/lib', '/usr/lib',
      '--ro-bind-try', '/usr/lib64', '/usr/lib64', '--symlink', 'usr/bin', '/bin',
      '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--dev', '/dev', '--size', String(scratch), '--tmpfs', '/tmp',
      '--size', String(scratch), '--tmpfs', '/work', '--chdir', '/work',
      '--ro-bind', sdk, '/opt/hg_experiment.py', '--symlink', '/opt/hg_experiment.py', '/opt/hg-experiment',
      '--setenv', 'PATH', '/opt:/usr/bin', '--setenv', 'PYTHONPATH', '/opt',
      '--setenv', 'PYTHONNOUSERSITE', '1', '--setenv', 'PYTHONDONTWRITEBYTECODE', '1',
      '--setenv', 'HOME', '/tmp', '--setenv', 'LANG', 'C.UTF-8', '--remount-ro', '/',
      '--', '/usr/bin/python3', '-ISB', '-c', bootstrap, String(memory), String(output), String(scratch),
    ], { cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'ignore'], signal: stop, killSignal: 'SIGKILL' })
    const chunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stdin.on('error', () => { child.kill('SIGKILL') })
    child.stdin.end(JSON.stringify({ files: [...files], command }))
    const [code] = await once(child, 'close')
    if (code !== 0) throw new Error()
    const { files: next, output: text, exitCode, truncated } = JSON.parse(Buffer.concat(chunks).toString())
    const result = { output: text, exitCode, truncated }
    if (!Array.isArray(next) || next.some(([name, text]) => !localPath(name) || typeof text !== 'string'))
      return { ...result, error: '工作区仅保留普通 UTF-8 文件。含链接、二进制、不兼容文件名或超出容量，本次修改未保存。' }
    files.clear()
    for (const [k, v] of next) files.set(k, v)
    return result
  } catch {
    signal?.throwIfAborted()
    return { error: timer?.aborted ? '工作区终端达到时限。文件保持原状。' : failure }
  }
}
