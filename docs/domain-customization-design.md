# Domain Harness customization design

The workflow takes a task brief, rules, realistic examples and optional reference material. It builds development cases and improves a selected Base Harness through plugin changes. Training cases provide feedback for improvement. Validation cases provide paired evidence for adoption. External testing takes place outside the workflow. For commands and server settings, see [Domain customization](domain-customization.md).

```mermaid
flowchart TD
    A["CLI or Console"] --> B["Run controller"]
    B --> M["Main Agent"]
    M --> C["Build and independently review cases"]
    C --> T["Run training cases"]
    T --> I["Improve plugins from training evidence"]
    I --> V["Compare the candidate and adopted Harness"]
    V --> M
    M --> F["Review when needed, freeze and deliver"]
```

The main Agent decides which work to request. For example, it can start trial runs for reviewed training cases while construction of other cases continues. It uses trial feedback to distinguish insufficient knowledge coverage from tasks that are already too easy for the Harness.

## Modules

| Module under `harnessgrad/customization/workflow/` | Responsibility |
| --- | --- |
| `runs/` | Registers explicit tool requests and keeps durable job IDs, versions, results and parent links. Supervises execution and coordinates pause, recovery and delivery. |
| `agents/pi.py` | Drives the configured Pi executable over its RPC interface. Saves per-role sessions, handles cancellation and reports execution events. |
| `agents/workspace.py` | Builds each role's Bubblewrap environment, mounts the authorized workspace and data and connects to the restricted host gateway. |
| `tools.py` | Serves a separate authenticated MCP and model gateway for each role. Exposes only the tools and model route for that role. |
| `research/` | Calls the configured search service, archives web content and projects authorized sources into role workspaces. |
| `cases/` | Validates individual drafts and reviews, executes independently supplied scorer controls through the evaluator, and prepares published case snapshots. |
| `candidates/` | Reads the plugin catalog, checks out or saves immutable plugin versions, and applies plugin-only changes to a copy of the adopted Harness. |
| `evaluation/` | Runs scoring and measurement in separate host processes. Binds assessments to the Harness, data, execution settings and scoring model. |

The control path is the same for Console and CLI. The controller starts the main Pi session. The main Agent calls MCP tools to request specialist jobs or measurements. A specialist can request tools granted to its role, such as a background download or independent solve. Business modules return facts and errors to the controller. They do not interpret the Agent's narrative as an instruction to start work.

## Roles and isolation

- **Main Agent** sets priorities and requests work. It receives case progress, training summaries, and validation aggregates.
- **Construction** plans coverage and difficulty, researches gaps and submits individual case files. A new writing session receives pending revisions, and `read_draft` retrieves the submitted question, review, and failed controls. `register_scorer` binds a reusable text or file scoring script to a name within this run.
- **Verification** uses an independent session and gets only its assigned drafts and sources. It can start a fresh independent solve with the public task and inputs. It supplies the positive and negative examples that the evaluator executes before publication.
- **Improvement** reads training evidence, explores plugin options and edits its own workspace. It submits a hypothesis and specific plugin versions to install or remove.
- **Finish review** is an independent session started when a numerical target is absent or unmet. It receives the goal, protocol, data request, acceptance rules, case counts, source summaries, comparison history and latest candidate feedback. It can inspect the adopted Harness read-only at `/candidate`. Per-case validation data and scoring credentials stay with the evaluator.

Processes run in separate filesystem and network namespaces. The role has a writable workspace and read-only inputs as appropriate. An in-sandbox loopback relay connects to a dedicated host Unix socket. Host routing adds the credential to the configured model request. The model provider credentials, the run state and private evaluation artifacts stay outside the role environment. Prompt instructions complement the filesystem and tool boundaries.

## Jobs, pause and resume

The controller resolves initial references before starting the main session. Adding or retrying a reference waits for that single outcome, including during a pause. Search and download tools wait up to 5 seconds by default. The Agent can override the wait with `wait_s` or set it to zero for an immediate response. Unfinished tasks continue in the background. A completed download includes a path visible in the requesting session.

The controller stores job results before reporting them to a role. Pause interrupts active sessions and cancels supervised work. On resume, Pi reopens the session and working directory. The controller sends a summary of pending jobs and results awaiting acknowledgment. A result counts as received when Pi finishes processing the turn. A new session gets the full assignment.

Matching construction or improvement requests share an in-flight job. Once it completes, the same task wording can start a new round. A caller can supply `idempotency_key` to retrieve the receipt for a specific dispatch after an interruption. Evaluations reuse complete measurements with matching inputs and resume previously recorded observations when appropriate.

## Scoring and adoption

Formal candidate comparison fixes the validation data, evaluator configuration and answer model on both sides. The program runs the paired acceptance test and checks configured score floors. Detailed validation results stay with the evaluator. Results available to the main Agent and improver are summaries. Rubric scoring and calibration use independent requests to the configured scoring model.

The main Agent requests finish with an explanation and any unresolved issues. The controller checks that candidate work is settled and the adopted Harness has complete, matching validation results under the active settings. A finish request without target attainment requires independent review. Final delivery is tied to the adopted version and contains a locked plugin installation plan and the corresponding ZIPs. A failed delivery can be repaired from the frozen run.

## Flow agent runtime

The Pi executable comes from `HG_CUSTOMIZATION_PI_BIN` or the server's `PATH`. The run records the Pi version and configured wire protocol independently of the Base Harness. If the prepared customization Python environment is present, role shells share it read-only. A role can install a downloaded wheel into its own workspace with `uv pip install --offline --no-index --target /workspace/.packages <wheel>` and set `PYTHONPATH=/workspace/.packages` for its analysis command.

The host gateway accepts fixed-length and chunked JSON requests. It derives the request budget from available process memory and returns bounded, redacted provider errors so Pi can act on context-length failures.

To exercise real Pi against a local model fixture, put `pi` on `PATH` or set `HG_CUSTOMIZATION_PI_BIN`, then run the following in a checkout with Bubblewrap and pytest available.

```sh
python -m pytest -q tests/quality/test_customization_pi_integration.py tests/quality/test_customization_pi_live_workflow.py
```

The tests cover cancellation, session recovery, MCP tool calls, scoring, plugin adoption and delivery. They skip with a reason when Pi or usable Bubblewrap namespaces are unavailable.

See [runtime settings and usage](domain-customization.md).
