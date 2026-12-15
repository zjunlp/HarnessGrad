#!/usr/bin/env bash
# Injected after the actor exits. Keep the Harbor parser and task tests verbatim.
set -eu
envdir=$(mktemp -d)
tar -xzf /hg-parser.tar.gz -C "$envdir"
parser_python="$envdir/python/bin/python3.12"
"$parser_python" -I -B -c 'from swebench.harness.grading import get_resolution_status'
export PIP_NO_INDEX=1
export PIP_NO_BUILD_ISOLATION=1
# The pinned Harbor scripts use uv only to install and launch this PEP 723 parser.
# Use the preinstalled copy of those dependencies without contacting a package index.
uv() {
  if [[ $# != 2 || $1 != run || $2 != parser.py ]]; then
    echo 'Unexpected uv invocation in the pinned Harbor verifier' >&2
    return 2
  fi
  "$parser_python" -I -B parser.py
}
set +e
source /tests/test.sh
