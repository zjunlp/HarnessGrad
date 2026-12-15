#!/usr/bin/env bash
# Shared external Codex deployment for the three evolution pools and six evaluations.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
root=$(cd .. && pwd -P)
export HG_DATA_ROOT="$root/datasets"
export HG_DATA_RRSI_OFFICE="$root/runtimes/rrsi-office"
export HG_DATA_RRSI_ENGINEERING="$root/runtimes/rrsi-engineering"
export HG_DATA_ARCHIPELAGO="$root/reference/archipelago"
export HG_JOBBENCH_COLLECTION=main
export ACL_CODEX_HARNESS="$root/codex-0.177.3-harness"
native="$root/runtimes/codex-native-0.177.3/package/vendor/x86_64-unknown-linux-musl/bin/codex"
export PATH="$root/.venv/bin:$(dirname "$native"):$PATH"
export HG_IMPROVER_CONFIG="$root/runtimes/codex-01773-improvers.json"
export CODEX_HOME="$root/runtimes/codex-editor-home"
export HG_CODEX_HOME_SOURCE="$CODEX_HOME"
export HG_DATA_TERMINAL_BENCH="$root/datasets/terminal-bench-2-1"
export HG_DATASET_RUNTIME_ROOT="$root/runtimes"
export HG_AGENT_BACKEND=openai
export HG_CODEX_CONTAINER_PYTHON=platform
export HG_CODEX_TASK_RELAY=1
if [[ ${1:-} == tb21 ]]; then export HG_TB_VERIFIER_TOOLS="$root/runtimes/tb-verifier"; fi
export PYTHONDONTWRITEBYTECODE=1
export HG_AGENT_MODEL="${HG_AGENT_MODEL:-Qwen3.5-9B}"
unset HG_TB_TASKS HG_TB_ORACLE HG_IMPROVER HG_IMPROVER_ARGS HG_AGENT_CODEX_COMMAND HG_AGENT_CODEX
unset CODEX_MANAGED_BY_NPM CODEX_MANAGED_PACKAGE_ROOT CODEX_VERSION
case "${1:-}" in
  tb21|harvey|engdesign) config=acl2027-dgm-$1-codex ;;
  eval-swe|eval-harvey|eval-jobbench|eval-gdpval|eval-apex|eval-frontier) config=acl2027-$1 ;;
  *) echo 'Choose tb21, harvey, engdesign, eval-swe, eval-harvey, eval-jobbench, eval-gdpval, eval-apex or eval-frontier.' >&2; exit 2 ;;
esac
if (( $# > 2 )); then exit 2; fi
case "${2:-check}" in
  check) args=(--check-only) ;;
  run) args=() ;;
  resume) args=(--resume) ;;
  *) echo 'Choose check, run or resume.' >&2; exit 2 ;;
esac
python - "$native" <<'PY'
from pathlib import Path
import json, os, sys
from harnessgrad.improvers.resolver import resolve
task=json.loads((Path(os.environ['ACL_CODEX_HARNESS'])/'harness.json').read_text())['_codex_runtime']
editor=resolve(requested='codex')
if (task['selection'] != [sys.argv[1]] or task['version'] != 'codex-cli 0.177.3'
    or not editor['ok'] or editor['path']!=sys.argv[1] or editor['version']!='0.177.3'
    or editor['sha256']!='09896056e5ecc23fa753f5bc300cdde6bf0226f5d09aa2fe9f3e7271bfc72d5e'):
    sys.exit('Codex 0.177.3 solver/editor binding mismatch')
print('Codex 0.177.3 solver and editor pinned to',editor['path'])
PY
if [[ $config == acl2027-eval-* ]]; then
  round=${ACL_EVAL_ROUND:-20}
  [[ $round =~ ^[0-9]+$ ]] || exit 2
  if [[ -n ${ACL_DIAGNOSTIC_TASKS:-} ]]; then
    [[ ${ACL_DIAGNOSTIC_ID:-} =~ ^[0-9a-f]{12}$ ]] || exit 2
    args+=(--tasks "$ACL_DIAGNOSTIC_TASKS" --from-round "$round" --run-id "$config-01773-r$round-subset-$ACL_DIAGNOSTIC_ID")
  else
    if [[ -n ${ACL_EVAL_ROUND:-} ]]; then args+=(--from-round "$round" --run-id "$config-01773-r$round"); fi
    if [[ $1 == eval-frontier || $1 == eval-gdpval || $1 == eval-swe ]]; then
      python - "$1" <<'CHECK'
import os, runpy, sys
runpy.run_path("experiments/splits/acl2027-rrsi/launch.py")["require_coverage"](sys.argv[1],os.environ,False)
CHECK
    fi
  fi
fi
missing=()
required=(HG_AGENT_BASE_URL HG_AGENT_API_KEY)
if [[ $config == acl2027-dgm-* ]]; then
  required+=(HG_IMPROVER_MODEL HG_METHOD_BASE_URL HG_METHOD_API_KEY)
  args+=(--improver-connection url)
fi
case "$1" in
  harvey|eval-harvey|eval-gdpval) required+=(HG_JUDGE_BASE_URL) ;;
  eval-apex) required+=(HG_APEX_IMAGE HG_JUDGE_BASE_URL HG_JUDGE_MODEL HG_JUDGE_API_KEY) ;;
  eval-jobbench) required+=(HG_NATIVE_HARBOR_ALLOW_PUBLIC HG_JUDGE_HARBOR_BASE_URL HG_JUDGE_HARBOR_MODEL) ;;
esac
if [[ $1 == eval-gdpval ]]; then export HG_JUDGE_REQUIRE_SERVED_MODEL=1; fi
for name in "${required[@]}"; do
  if [[ -z ${!name:-} ]]; then missing+=("$name"); fi
done
if (( ${#missing[@]} )); then echo "Missing: ${missing[*]}" >&2; exit 2; fi
exec harnessgrad run --config "experiments/$config.json" "${args[@]}"
