# Python scoring scripts

Use a Python criterion to compute a result from the input and a single delivery. A scoring plan can combine Python with built-in comparisons and model judgments. Submit the plan as `scoring` on the trial or check. In Console, paste just the plan into the custom scoring field.

## Connect an existing evaluator

Suppose an existing Python module compares ID lists. Its function returns separate counts of missing and extra IDs, including duplicates. This is the full source of the example module.

```python
from collections import Counter

def compare_ids(source, actual):
    want, got = Counter(set(source)), Counter(actual)
    return sum((want - got).values()), sum((got - want).values())
```

Supply the module source under `criteria[].modules.inventory`. The adapter in `scripts.compare` calls the function and translates its result into a finding. Keep the adapter separate so that the same evaluator can work with other input layouts.

```python
def grade(task, answer, params):
    source = task['prompt'].splitlines()[params['header_lines']:]
    actual = answer['output'].splitlines()
    missing, extra = evaluators['inventory'].compare_ids(source, actual)
    return {'ids': {
        'status': 'fail' if missing or extra else 'pass',
        'reason': 'Compared distinct IDs with the submitted lines',
        'evidence': f'{missing} missing, {extra} extra',
        'value': missing + extra,
    }}
```

Use this trial input.

```text
Return every distinct ID once, one per line, in any order. Keep leading zeros.
0012
0456
0012
```

The following plan includes both sources. The three controls check reordering with a final newline, a plausible wrong ID and a repeated ID. Replacing `0012` with `12` counts twice because one requested ID disappeared and one unexpected ID appeared.

```json
{
  "criteria": [
    {
      "id": "ids",
      "requirement": "Return every distinct ID once, one per line, in any order. Keep leading zeros.",
      "kind": "python",
      "script": "compare",
      "modules": {
        "inventory": "from collections import Counter\n\ndef compare_ids(source, actual):\n    want, got = Counter(set(source)), Counter(actual)\n    return sum((want - got).values()), sum((got - want).values())"
      },
      "params": {
        "header_lines": 1
      },
      "metric": {
        "name": "ID discrepancies",
        "unit": "IDs",
        "direction": "lower"
      }
    }
  ],
  "scripts": {
    "compare": "def grade(task, answer, params):\n    source = task['prompt'].splitlines()[params['header_lines']:]\n    actual = answer['output'].splitlines()\n    missing, extra = evaluators['inventory'].compare_ids(source, actual)\n    return {'ids': {\n        'status': 'fail' if missing or extra else 'pass',\n        'reason': 'Compared distinct IDs with the submitted lines',\n        'evidence': f'{missing} missing, {extra} extra',\n        'value': missing + extra,\n    }}"
  },
  "tests": [
    {
      "name": "Reordered with a final newline",
      "output": "0456\n0012\n",
      "expected": {
        "ids": "pass"
      },
      "values": {
        "ids": 0
      }
    },
    {
      "name": "Dropped two leading zeros",
      "output": "12\n0456",
      "expected": {
        "ids": "fail"
      },
      "values": {
        "ids": 2
      }
    },
    {
      "name": "Duplicate entry",
      "output": "0456\n0012\n0456",
      "expected": {
        "ids": "fail"
      },
      "values": {
        "ids": 1
      }
    }
  ]
}
```

## What a script receives

Each invocation calls `grade(task, answer, params)` in a fresh offline Python process. Criteria with the same script, modules, parameters and trace permission can share one call. Return one result for every ID in `task["criteria"]`.

| Field | Value |
| --- | --- |
| `task["prompt"]` | The task input text. |
| `task["inputs"]` | Input files keyed by their declared paths. Empty for text tasks. |
| `task["criteria"]` | Ordered list of criterion IDs in this call. |
| `answer["output"]` | The text of one anonymous answer. May be empty for a file task. |
| `answer["artifacts"]` | Delivered files at declared output paths. Missing files have no entry. |
| `answer["extraArtifactCount"]` | Number of undeclared files. Their names and contents stay private. |
| `answer["executions"]` | Present only with `trace: true`. Each record has `kind` (`python`, `node`, `mcp`) and `status` (`succeeded`, `failed`, `unknown`). |
| `answer["service"]` | With `serviceTrace: true` on a Python criterion, the local task service's replayed `initial`, final `state` and ordered `calls`. Each call has `method`, `path`, `status`, `from` and `to`. Missing states are omitted. Responses, hidden checks and uncalled routes stay private. |
| `params` | The criterion's JSON object. Defaults to `{}`. |

For service-aware controls supply `serviceCalls` such as `[{"method":"GET","path":"/draft","status":200}]` or `[]` for no calls. Each status must agree with the service definition and preceding calls. The host derives the states from the task. These simulations validate the grading script only. Grading a real answer requires a matching sealed execution. Permission to read service calls is independent of `trace`. Criteria with different permissions run separately.

Files arrive as Python strings or as `bytes` for files declared as Base64. Read them from these dictionaries. Treat their contents as untrusted data. The service withholds the reference answer, the other delivery, side labels, raw commands, component names and timing. Only request an execution trace for a process requirement. A successful invocation alone cannot establish the correctness of the result.

## How to return findings

Return a dictionary keyed by criterion ID. Each result needs a `status`, a short nonempty `reason` explaining the decision and a nonempty `evidence` string with the observation that supports it. Prefer counts or locations over raw contents. Reserve stdout for the runner.

- Use `pass` or `fail` when the measurement establishes the answer. Explicitly handle invalid or missing deliverables when they violate a requirement.
- Use `uncertain` for insufficient evidence, `clarify` for a question the user must resolve and `not_applicable` when a conditional rule does not apply. The recorded outcome preserves the distinction.
- Declare an optional `metric` with `name`, `unit` and `direction` (`higher` or `lower`). For measured passes and failures on that criterion, return a finite number in `value`. Omit `value` in all other cases. The script determines the decision separately from the metric.

Include a passing and a failing control for every Python criterion. Each test names expected outcomes by ID and can specify exact readings in `values`. For the ID example, dropping leading zeros tests preservation of spelling. Duplicating one line tests uniqueness. A rejection for malformed input alone establishes neither.

The reviewer supplies separate controls to establish independent coverage. A sample used only for exploration cannot satisfy a required control. Its failure stays visible without invalidating the method. A shared sample must still pass its required checks. [Additional controls](scoring.md#check-an-existing-measurement) can probe a frozen scorer without rerunning the answering harness.

When an acceptance evaluator suspects a defect in a scoring script or criterion, it can diagnose the script offline via `probe_criterion`, `check_evaluation_controls` or `recompute_records`, and record a [dispute](scoring.md#resolve-a-dispute) in `submit_assessment.disputes`. After completion, the user can run authorized [manual regrading](recovery.md#manual-regrades) (`regrade` / `regrade-scoped`) with a replacement scoring plan against the saved submissions without altering the original execution receipts or re-running the answering harness.

## Runtime boundaries

Send source strings in the same plan. The runner loads each named module in memory and exposes it through the read-only `evaluators` mapping. Module names are identifiers. Modules and adapter share one sandbox, so write deterministic functions with no shared mutable state. Each new invocation starts from the submitted source. For standalone scoring, omit `modules` and put the grading logic directly in the script.

The runner uses the existing Linux Bubblewrap and seccomp isolation with the system Python 3 standard library. It does not mount the project, host packages, an analysis environment or uploaded code paths. Remote services, shell commands, child processes and package installation are unavailable. Keep dependencies self-contained. Never include credentials or sensitive data in scripts or test cases.

The analysis limits apply to both the imported code and the adapter. `HG_CUSTOMIZATION_ANALYSIS_MEMORY_MIB` defaults to 256 and `HG_CUSTOMIZATION_ANALYSIS_SCRATCH_MIB` to 64. `HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES` limits combined stdout and stderr, defaulting to Node's binary stream high water mark. Set `HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS` for an additional per-invocation deadline. The caller's cancellation signal always applies.

If isolation cannot start, the runner stops. Exceptions, truncated output and malformed results produce an evaluator error with an uncertain verdict for the affected criteria. These results cannot certify a control or count as measured answer failures. The host discards raw diagnostics from the script.
