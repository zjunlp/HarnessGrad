// Shared by isolated Python runtimes. The host installs this policy
// before loading component code. Any setup failure aborts the interpreter.
export const pythonIsolation = `
import ctypes, errno, resource
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
lib = ctypes.CDLL("libseccomp.so.2")
lib.seccomp_init.restype = ctypes.c_void_p
policy = ctypes.c_void_p(lib.seccomp_init(0x7fff0000))  # SCMP_ACT_ALLOW
if not policy:
    raise RuntimeError()
deny = 0x00050000 | errno.EPERM  # SCMP_ACT_ERRNO
for name in "socket socketpair clone clone3 fork vfork execve execveat io_uring_setup keyctl request_key add_key".split():
    nr = lib.seccomp_syscall_resolve_name(name.encode())
    if nr == -1 or lib.seccomp_rule_add(policy, deny, nr, 0) != 0:
        raise RuntimeError()
if lib.seccomp_load(policy) != 0:
    raise RuntimeError()
lib.seccomp_release(policy)
`
