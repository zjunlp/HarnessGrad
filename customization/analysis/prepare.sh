#!/usr/bin/env bash
set -euo pipefail
umask 077

# The installer owns only a new destination. It never updates an active profile.
if [[ $# != 1 || $1 != /* ]]; then
  echo 'Usage: bash customization/analysis/prepare.sh /absolute/path/to/new/profile' >&2
  exit 2
fi
here="$(cd "$(dirname "$0")" && pwd -P)"
dest="$1"
version=3.14.11
command -v uv >/dev/null
command -v node >/dev/null
mkdir -p -- "$(dirname "$dest")"
mkdir -- "$dest"
uv python install "$version" --install-dir "$dest/python" --no-bin
runtime=( "$dest"/python/cpython-"$version"-*/bin/python3.14 )
if [[ ${#runtime[@]} != 1 || ! -x ${runtime[0]} ]]; then
  echo 'Cannot locate the requested CPython installation.' >&2
  exit 1
fi
export HG_CUSTOMIZATION_ANALYSIS_PYTHON="${runtime[0]}"
export HG_CUSTOMIZATION_ANALYSIS_PACKAGES="$dest/packages"
uv pip install --python "$HG_CUSTOMIZATION_ANALYSIS_PYTHON" --only-binary=:all: --require-hashes \
  --target "$HG_CUSTOMIZATION_ANALYSIS_PACKAGES" --requirement "$here/requirements.lock"
node "$here/check.ts"
printf 'export HG_CUSTOMIZATION_ANALYSIS_PYTHON=%q\nexport HG_CUSTOMIZATION_ANALYSIS_PACKAGES=%q\n' \
  "$HG_CUSTOMIZATION_ANALYSIS_PYTHON" "$HG_CUSTOMIZATION_ANALYSIS_PACKAGES"
