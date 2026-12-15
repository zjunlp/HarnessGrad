#!/bin/bash
# Pi's terminal has its own PID and network namespaces. It shares /work and /tmp but
# cannot reach Pi, the model bridge, its socket, or the outer home directory.
flags=()
if [[ "$PI_DISABLE_USERNS" == 1 ]]; then flags+=(--disable-userns); fi
exec /run/bwrap --unshare-user "${flags[@]}" --unshare-pid --unshare-net --unshare-ipc --unshare-uts \
  --cap-drop ALL --clearenv --die-with-parent --new-session --proc /proc --dev /dev \
  --ro-bind /usr/lib /usr/lib --ro-bind /usr/lib64 /usr/lib64 \
  --ro-bind-try /opt/skill-packages /opt/skill-packages \
  --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink ../bin /usr/bin \
  --ro-bind /bin /bin --bind /scratch/home /home/actor --bind /tmp /tmp \
  --bind /work /work --ro-bind /work/.agents /work/.agents --remount-ro / --chdir /work \
  --setenv HOME /home/actor --setenv PATH /bin --setenv LANG C.UTF-8 --setenv SHELL /bin/bash \
  --setenv PYTHONDONTWRITEBYTECODE 1 --setenv PYTHONNOUSERSITE 1 -- /bin/bash "$@"
