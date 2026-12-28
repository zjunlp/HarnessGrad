#!/bin/bash
# The answering CLI's terminal has its own PID and network namespaces. It shares /work and /tmp but
# cannot reach the CLI, the model bridge, its socket, or the outer home directory.
workdir=$(pwd -P) || exit 1
case "$workdir" in
  /work|/work/*|/tmp|/tmp/*|/repo|/repo/*) ;;
  *) exit 1 ;;
esac
# Keep only the project interpreter path inherited from an installed launcher.
terminal_path=/bin
if [[ :$PATH: =~ :(/work/\.agents/\.hgpy-[a-f0-9]{64}/bin): ]]; then terminal_path="${BASH_REMATCH[1]}:/bin"; fi
flags=()
if [[ "$HG_DISABLE_USERNS" == 1 ]]; then flags+=(--disable-userns); fi
if [[ -d /repo ]]; then
  if [[ -w /repo ]]; then flags+=(--bind /repo /repo); else flags+=(--ro-bind /repo /repo); fi
fi
if [[ -d /tools ]]; then flags+=(--ro-bind /tools /tools); fi
if [[ -f /run/task-client.mjs ]]; then flags+=(--ro-bind /run/task-client.mjs /run/task-client.mjs); fi
if [[ -S /run/task.sock ]]; then
  flags+=(--ro-bind /run/task.sock /run/task.sock --ro-bind /run/task-operations.json /run/task-operations.json)
fi
if [[ -S /run/component.sock ]]; then
  flags+=(--ro-bind /run/component.sock /run/component.sock --ro-bind /run/task-tools.json /run/task-tools.json)
fi
exec /run/bwrap --unshare-user "${flags[@]}" --unshare-pid --unshare-net --unshare-ipc --unshare-uts \
  --cap-drop ALL --clearenv --die-with-parent --new-session --proc /proc --dev /dev \
  --ro-bind /usr/lib /usr/lib --ro-bind /usr/lib64 /usr/lib64 \
  --ro-bind-try /opt/skill-packages /opt/skill-packages \
  --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink ../bin /usr/bin \
  --ro-bind /bin /bin --bind /scratch/home /home/actor --bind /tmp /tmp \
  --bind /work /work --ro-bind /work/.agents /work/.agents --remount-ro / --chdir "$workdir" \
  --setenv HOME /home/actor --setenv PATH "$terminal_path" --setenv LANG C.UTF-8 --setenv SHELL /bin/bash \
  --setenv PYTHONDONTWRITEBYTECODE 1 --setenv PYTHONNOUSERSITE 1 -- /bin/bash "$@"
