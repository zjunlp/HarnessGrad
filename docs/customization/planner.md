# Choose and check the Pi customization model

The customization agent, independent reviews and model-based grading use the Pi 1.12.0 SDK. Configure the answering harness separately. Selecting Pi as the answering harness starts its CLI in an isolated environment. The SDK settings below apply to the customization side only.

## Select the model route

Set `HG_CUSTOMIZATION_PI_BIN` to the absolute path of the npm installation's `node_modules/.bin/pi`. Supply `HG_CUSTOMIZATION_MODEL`, `HG_CUSTOMIZATION_BASE_URL` and `HG_CUSTOMIZATION_API_KEY` in the service environment or configure them in Console. The host holds the upstream address and credential. The provider adapter receives a temporary loopback address, a per-session token and the model capabilities.

| Setting | Effect |
| --- | --- |
| `HG_CUSTOMIZATION_PI_WIRE_API` | Use `openai-completions` (default) for Chat Completions or `openai-responses` for Responses. A base URL ending in the other protocol's path is rejected. |
| `HG_CUSTOMIZATION_THINKING_LEVEL` | Leave unset for provider defaults. Console shows the supported levels for the selected model and protocol. |
| `HG_CUSTOMIZATION_PI_CONTEXT_WINDOW` | Optional positive integer. Overrides the token window Pi uses when budgeting output and deciding when to compact a conversation. |
| `HG_CUSTOMIZATION_PI_MAX_TOKENS` | Optional positive integer up to the context window. Sets an output ceiling for each request. Pi can reduce the ceiling when the input needs more space. |

The host looks up the API root, protocol and model ID together in the installed Pi model table. A match supplies the context window, maximum output, input types, reasoning levels and protocol settings. A relay with the same model name can have different limits. If the route is unknown, Pi uses its custom-model defaults of 128,000 context tokens and up to 16,384 output tokens for local planning. The assumed output ceiling is omitted from the upstream request. The fallback assumes text input and leaves provider pricing unverified.

For a relay with confirmed limits of 65,536 context tokens and 4,096 output tokens, set these before starting the service.

```sh
export HG_CUSTOMIZATION_PI_CONTEXT_WINDOW=65536
export HG_CUSTOMIZATION_PI_MAX_TOKENS=4096
```

These environment overrides remain in effect when the model changes in Console. Update or unset them when changing routes. They do not raise the service's actual limits.

## Sessions and public review

Pi Durable 1.12.0 runs the main customization agent, peer acceptance reviewer, delivery-version independent evaluator, optional delegated case writers, and connection probes. The host selects tools and storage for each role. Ordinary development runs keep the main agent and peer acceptance reviewer in separate conversations in a private SQLite store (`cooperation/<hash>.sqlite`, keyed by run, requirement revision, round, `revocationGeneration`, revoked group IDs, hosted-search permission, and model route so revoking a directly read material never replays revoked context). Delivery-version independent evaluators (`deliveryReview: true`) use fresh isolated in-memory conversations and save decisions and evidence in the acceptance record. Single submissions and probes use fresh in-memory sessions. No session loads local project instructions or user extensions.

The main agent can ask the peer acceptance agent about any candidate or the starting version (0) at any time with `request_review` (with optional `focus`, `files`, and `examples` for targeted implementation or trial review). Multi-question acceptance review sessions process queued questions one at a time (`followUpMode: 'one-at-a-time'`), bind peer tools strictly to the active submission's `requestId` (never guessing the queue tail and pausing affected operations on ambiguity), inject live permission/summary refreshes before provider requests, and meter consultation usage under `usageByWork.review`. The acceptance agent can page through the implementation, inputs, submissions and measurements with `digest`-checked `read_review_material`, record locatable file/trial risks via `record_review_finding`, recompute authorized execution records offline via `recompute_records`, run authorized public research/discovery (or `run_public_research` in mixed-permission runs), and execute real trials/comparisons via `run_review_trial`. Pi suspends the waiting call and wakes it when the reviewer completes its reply. The main agent can follow up, test an alternative, revise the candidate, or keep a disagreement. Isolated `user_only` verification stays outside both sessions and runs separately on the locked version.

The main agent can reopen shared development evidence with `read_public_evidence` even if an earlier tool returned only a summary (and can read explicitly shared user-verification originals via `shareId` on `read_public_evidence` or `read_shared_material`). Pass candidate 0 for the starting version. To continue reading a page, supply its digest and use its next position as the offset. A changed digest means the planner must restart at the first page. Only submissions linked to a matching public execution and answer digest are shown.

For version 0, `components` shows the starting installation. When reviewing another version, use `baselineComponents` to compare its implementation with the selected starting bundle. If the snapshot is missing or conflicts with the public execution record, `baselineUnavailable` marks that gap.

When a trial returns a partial summary, follow its `evidence` entry with `read_public_evidence(candidate, execution)` to inspect that particular submission. For an isolated component run, compare `component`, `path`, `dependencySha256`, input digests, time limits, exit states and timings under `scriptProbes`. A true `truncated` flag means the sandbox stopped collecting output at its limit. A missing file in a truncated result does not establish that the script failed to create it. A timeout records the observed wait. Actual completion time is unknown. Matching input digests cover the arguments, standard input, file inputs, encodings and requested output names. Two scripts in one component can have the same component and input digests. Check the files actually returned separately. Isolated timing alone cannot demonstrate faster end-to-end performance.

Use `read_review_material(probeRef)` as the peer reviewer or `read_public_evidence(candidate, probeRef)` as the main agent to open the recorded public inputs, requested files, artifacts and diagnostics. The result includes `stdout`, `stderr` and `error` when recorded. An empty string means the stream produced no text. An absent field means there is no recorded value. Check `probe.truncated` before interpreting partial output. Each page requires current permission and reads the same observation without running the script again. Do not combine `execution` with `probeRef`. A restricted, stale or unverifiable probe may have timing information without a readable attachment. Binary data appears as metadata. Missing output or a successful exit alone cannot establish correctness.

Open the run process in Console to inspect questions, replies, locatable findings, and trial executions from peer collaboration. Long replies include a continuation offset for `read_review`. After the main agent locks a target with `finish`, the service freezes `closingCutoffSequence`, runs remaining comparisons, optional delivery-version independent review (`deliveryReview: true`), packaging/reinstall checks, and isolated `user_only` verification, and closes directly with the verified delivery records and reports.

Resume the same run against the same private state directory. Retain `cooperation/` with the run database and [back it up offline](backup.md). Each session is scoped to a run, requirement revision, round, active revocation generation, and model route. A stopped in-flight model call may have to be repeated. Treat the private SQLite files as sensitive. Share only reviewed public material.

On reopening, Pi retains task ownership and the private audit trail. The service rebuilds the active author and reviewer contexts from current authorized material and shareable exchanges. Checkpoint pages get fresh references. Earlier tool results and conversation summaries stay out of the new model request. A review exchange retains the permission fingerprints for knowledge available when it was written. The service excludes exchanges with missing or expired fingerprints from both sessions, even if access was later granted again. The private Pi store also records the access grants for the latest batch of tool calls. If a run stops between calls, the remaining calls must still have access when they resume.

The main agent can discover workflow tools with Pi tool search, call permitted read-only tools from Code Mode, prepare scripts in an isolated workspace, run direct single or batch trials (`add_probe`) and offline recomputations (`recompute_records`), invoke `run_public_research` for clean outbound research over only outbound-authorized materials when mixed permissions are active, answer ordinary user messages directly via `reply_to_user` (or open a linked revision via `request_revision` only for formal harness/baseline/comparison/criteria changes), and collaborate directly with the acceptance agent via `request_review`. The peer acceptance agent has a separate model connection with `read_review_material`, `record_review_finding`, `run_review_trial`, `recompute_records`, and authorized research/discovery (or `run_public_research`) tools.

For a version, the shared material includes the user's authorized everyday request and reference. The goal defines which parts apply. A verified submission may have `checks` listing the category and status of each recorded check. Numbers are local to the answer. Missing details do not establish a pass. The peer reviewer can use `read_review_material` with `{"listReviews":true}` to find earlier replies in the same round. To continue reading a reply or material page, pass the returned `digest` together with `next` as `offset` (restarting from page 1 if the underlying evidence changes). Every page requires current permission.

## Verify the configuration

Run `node customization/src/deployment-check.ts --headless` with the service environment. When both models are configured, the `models` row identifies the protocol, window, output ceiling, input types and whether the values come from Pi, explicit configuration or unverified local defaults. This [offline check](deployment.md) reads metadata and makes no model call.

The model test in Console may incur charges. With Pi configured, the host captures a request made by the installed SDK locally, then sends it over the tester's address-checked connection. The test asks for a harmless function call. It executes no tool and uses no project inputs. The [native search test](research.md#model-native-search) sends a separate public query. Passing the function test does not demonstrate search support.

## Control hosted search

Every session starts without permission to use a provider's web search unless `HG_CUSTOMIZATION_SEARCH_PROVIDER=native`, the route has a search adapter, live `outboundPolicy.toolNetwork` and `outboundPolicy.hostedSearch` are enabled, and the session has not ingested restricted materials (`sessionOutboundTainted` is false). Once a session reads any material with `allowOutboundSearch: false` (or shared `user_only` material), monotonic session taint closes direct web search, downloads, and hosted search for that session; clean public research (`run_public_research`) can still run in a separate untainted session seeded exclusively from `goalAllowOutboundSearch` and explicitly outbound-authorized materials/messages.

Peer review, delivery-version independent acceptance, grading, and single submissions receive no hosted search tool. Live outbound policy checks (`remoteModel`, `toolNetwork`, `hostedSearch`) run before every provider request (`beforeSend`). Pi's `tool_search` discovers tools available to the current role and makes no web query. Set `HG_CUSTOMIZATION_RESEARCH=off` (or tighten `toolNetwork: false` via direct controls) to disable online research, including hosted search. Configured model calls still use the selected model service while `remoteModel` is enabled.

## Understand a retry

The host makes at most one automatic retry after 250 ms when a transient DNS or connection failure establishes that the request could not reach the provider. Cancellation or completion stops the retry. Pi's agent and provider retries and background cache warming are disabled.

HTTP errors, redirects, socket resets and broken response streams do not trigger automatic resubmission. The host reports a safe failure category, HTTP status and any usable retry delay. It keeps raw error bodies, headers and credentials out of the activity log. If a stream stopped partway through, check the run's receipts and provider usage before repeating work. A schema correction is a separate model request and may incur charges.

## When a supplemental public trial does not reach the harness

If the reviewer disputes a generated example, `add_probe` reports `probeReview` with the stage, execution and scoring status, affected fields and cited line ranges. A rejected example consumes no trial slot. `inputRetained` distinguishes a dispute about the reference or its format from an input that needs to be redesigned.

After a restart, `wait_trial_job` can recover that public correction for a rejected background probe even when it has no execution receipt. For measured examples, check `scopeLimits` on each outcome. The same limitations accompany the measurement in public review, job recovery and execution inspection. An unchanged public execution can remain readable after a review round is archived. Private notes, controls and unrelated submissions stay restricted.

When the goal, evidence, purpose and input are unchanged, the next reference author can see which input lines and which parts of the proposed delivery to check. The service withholds the prior answer and the reviewer's free text. The input writer gets no such locations. Independent acceptance tasks stay outside this feedback path.

## Correcting a delegated case review

When an optional delegated case review runs in Pi, the host keeps the text or file reviewer in the same session while checking a submission. A field error can include its path, allowed values and a revision number. The reviewer can resubmit only the changed fields with `baseRevision`. For example, `replaceAt: { "origins": 0 }` with a one-element `origins` array replaces the first entry. The host validates the entire result again. Each correction can incur a separate model request.

If the same submission produces the same error again, the service stops that loop. It can set aside an invalid supplemental contrast only if the rest of the review passes all mandatory checks. A missing required contrast still blocks approval. An unchanged review that already stopped for repetition makes no further model request.

After an interruption, the service can restore proposed fields and the last issue to the same review when the case, comparison inputs, permissions and model settings still match. The answering harness receives no private review details.

## Work on an experiment

Each development or independent assessment session has its own temporary `/work`. Use `work_write`, `work_edit` and `work_read` for text and `work_shell` for offline Bash and system Python. Pi's file operations use an in-memory snapshot. Each command gets a fresh Bubblewrap sandbox with a copy of that snapshot, the system tools and the experiment helper. It has no network, project mounts, session credentials or access to another role's files. Output combines stdout and stderr. Check `exitCode`, `truncated` and `error` separately. A normal process exit, including a nonzero exit code, updates the snapshot if all files are ordinary UTF-8 text. A link, binary file, timeout or cancellation discards the command's changes. Shell variables, background processes and empty directories do not persist. All file tools and the shell snapshot reject path components over the Linux tmpfs limit of 255 bytes and spaces that Pi would rewrite, including the full-width space. Use ordinary ASCII spaces. Use `work_reset` to discard scratch files without changing submitted work.

Use a single business tool for a simple action. For a batch, the model can submit one of these forms to `run_experiment`.

* Pass `steps` inline. Each step has a `tool`, optional `args` and an optional unused result filename in `saveAs`.
* Pass `path` to load a JSON file containing only a `steps` array.
* Pass `command` to run an offline generator that prints exactly one plan. For example, `hg-experiment list_candidates '{}' list_candidates @compare.json` uses a JSON argument file written earlier in the same session.

For example, the author can prepare a comparison after the first candidate exists. Run the following Python in `work_shell` and then submit `{"path":"plan.json"}` to `run_experiment`.

```python
from hg_experiment import Plan

plan = Plan().add("list_candidates", save_as="versions.json")
plan.add("list_candidates", {"candidate": 1, "control": 0}, save_as="comparison.json")
plan.write("plan.json")
```

Use `plan.emit()` to print the plan when using `command`. Running the helper in `work_shell` only produces data. The model must explicitly submit the batch. In arguments, `{"$text":"check.py"}` loads a string and `{"$json":"cases.json"}` loads a JSON value. The host resolves every file and validates all steps before dispatch. To use a result as input, submit a new batch after inspecting the first result.

Only the experiment tools listed for that role are available. Final decisions and permissions cannot be submitted in a plan. Each step runs through the same service checks, budget, execution records and history as a direct call. A `saveAs` file contains the model-visible response, including `resultRef` for paged data. Large combined responses have a `resultsPath` for `work_read`. If storage is full, recover the underlying tool results with `read_session_history`. The service rechecks access to saved results before and after workspace actions and before each dispatch. Revoking an observation clears the snapshot, including derived files.

For an author testing a script, put the optional `timeout` in that step's `args` in seconds. The shell's own timeout applies only to the shell command. See [script probe timing](scripts.md#trying-different-inputs-and-time-limits) for the observed limits and how to compare inputs. To measure the same input again, call `probe_candidate_script` directly since a completed plan can be reused.

### Read a public trial

Use `wait_trial_job` with just the job ID to wait for completion. A running job returns the suggested call in `wait`. Pass `after` with the last cursor to wake on progress. An immediate inspection does not wait.

The `outcomes` rows identify the public example, its source, the measured version (0 is the starting version), the execution ID and duration. Read `grade` and `reason` for the actual judgment. An execution can complete and a component can succeed while the answer remains ungraded, uncertain or incorrect. The first answer's verdict applies only to that example. Use `list_candidates` for a version comparison and `inspect_trial_execution` for its supporting evidence. An absent row is not a score.

Completed jobs can reconstruct these rows from public receipts after restart. Large replies retain a summary. If `outcomesTruncated` is set, use `resultRef` for the remaining rows. Reusing public instructions or the same file layout on different data does not grant access to `user_only` verification data. Private review notes and files remain excluded.

For public trials, set `repeats` on the trial plan item and pass its `planId` when adding a case. These extra answers run on the selected version after it is fixed. For `run_review_trial` and `run_probe`, `repeats` is the cumulative number of additional answers per requested side, excluding the first. Asking again for two repeats fills missing attempts up to two. Each answer has its own execution ID. Multiple answers to one input still cover one input.

Repeated submissions with the same input and a different criterion, source, condition or doubt report the conflicting fields. The original record stays intact. Use `attach_criterion` to evaluate a previously ungraded observation in an independent review. Record disagreements about an existing grade and use the regrading controls on the completed run when appropriate.

A graded `add_probe` reports the new example for the starting version and the selected candidate when measured. If a reply includes restricted text, the service can return independently verified public measurements with `detailsWithheld: true`. It keeps only the authorized summary in history. Use its execution IDs to inspect further evidence. A missing explanation or call list is not evidence that the component was unused.

If the entire result is withheld, the batch reports the dispatch state and stops before its next step. No result file is written. Check `inspect_experiment` before continuing. A refused result does not invalidate unrelated drafts. Revoking a previously accessible source still clears the workspace and its derived files.

### Resume an experiment

Call `inspect_experiment` to list batches and then pass a `batchId` to inspect individual steps. The private journal stores the tool, step order, argument digest, dispatch time, returned status and any associated job identity. It omits the arguments and file contents. Only a currently readable observation has a `sequence` for `read_session_history`. A batch belongs to one role, run, requirement revision, round and model route.

| State | Meaning and next action |
| --- | --- |
| `planned` | This is the next unissued step. Supply `resume` with the batch ID and the original complete plan in `run_experiment`. The host compares the tool order and argument digests and skips confirmed steps. Recreate referenced files after a restart. |
| `waiting` | A background job has not ended. Later steps are withheld. Use `wait_trial_job` or `wait_research_job` directly, then check the batch again. |
| `unconfirmed` | Dispatch was recorded but no result was confirmed. A write may already have taken effect. Inspect execution records before making any new request. The batch cannot automatically replay this step. |
| `failed` | A tool error, a blocked dispatch or an unsuccessful job stopped the batch. `dispatched: false` means the host refused the step before calling the tool. Earlier calls remain effective. Inspect the error and decide which corrected work to submit. |
| `completed` | Every step returned successfully. A measured zero or a failed business criterion is still a completed measurement. |

For a stopped batch, `stoppedAt` identifies the last issued step. Batch receipts can survive a restart even when an observation is no longer available to this role. A receipt alone cannot prove a business result. Resubmitting a completed plan that can have side effects returns the prior batch ID with `reused` set to true. It does not run the tools or recreate scratch files. Request an intentional repeat directly with the relevant tool. A fresh read-only plan can query the latest state.

The workspace disappears when the session ends. Use the role's regular submission tools for durable work. Console records operation names, status and duration without shell output or file contents. The terminal requires Bubblewrap, system Python and libseccomp. It uses the [analysis budgets](research.md) for memory, scratch, output and timeout. The optional shell `timeout` in seconds can shorten the configured deadline. A missing sandbox disables command execution. Inline and file-based submissions remain available.

## Continuing a session

Sessions check the grants behind their context before forwarding a request, including compaction and connection retries. The host also checks access before executing tools. An expired grant ends use of the affected conversation. The author continues from the current public checkpoint. Confirmed operations and measurements remain recorded. A reviewer whose access expires during a check can resume from the private assessment.

For authoring and evaluation, the host exposes a short list of actions and a directory of other operations for that role. Pi can load a definition with `tool_search` or combine permitted reads with `codemode`. A codemode script cannot start a trial, author a plugin, change a requirement or submit a decision. Independent reads can finish out of order. A numbered reply goes only to the originating call. State-changing operations run sequentially.

Scripts may call `inspect_records` with the default view or request `input`, `answer` and `actions`. Requesting `check` or `reference` requires a direct model call.

Pi steers the current main-agent session directly when an ordinary user message arrives (`steer`), with no separate classification session; the main agent responds with `reply_to_user` or invokes `request_revision` for formal requirement changes. Background trial and research jobs queue a `followUp` notice with their job ID and status. Finishing discards queued work. On cancellation the host closes the session and stops dispatching calls. See [message handling and revisions](recovery.md#messages-and-revisions).

Pi decides when to compact history and which recent messages to keep. A local extension supplies the current task, approved checkpoint, pending user messages dynamically rebuilt from committed live messages (tracking delivery, reply, and closing cutoff separately, keeping one copy of each message body per recipient's active context, and excluding answered or post-cutoff messages), operation counts, validated job IDs and statuses, and available candidate, plan and outcome markers. This takes no additional model request. A count does not certify success. The provider's opaque search events from a discarded conversation cannot be attached to a different turn.

After a restart the host builds a new Pi session using the project's current requirements, permitted evidence, role, candidate and confirmed operations. It supplies references to large records. It never restores raw reasoning, credentials or executable state from an earlier session. The execution journal determines which measured work can be reused.

Before a state-changing call the host records the operation and its target. A returned result, a withheld receipt, a rejected submission and an unresolved dispatch have different recovery paths. A missing receipt calls for looking up the original operation. An unresolved write stays blocked unless its tool can verify a safe retry. A rejected request can be corrected or reconsidered when its prerequisites change. Rewording a description or changing the call ID alone cannot establish that an earlier write did not happen.

Direct calls and batch steps share the same refusal record. On the first blocked retry Pi receives a diagnostic. If the same blocker recurs in the session, the host pauses the run and retains its progress. Reading unrelated records or changing the call ID leaves that blocker in place. Correcting a missing field or changing the relevant evidence permits a fresh check. Resuming starts a new session while preserving the dispatch journal.

To find an earlier observation, call `read_session_history` with an optional tool name and literal substring, for example `{"tool":"diagnose_trial","find":"missing.csv"}`. Use `nextAfter` as `after` with the same filters for more matches. Pass only `sequence` to retrieve an entry. For a large result, pass its `resultRef` to `read_tool_result`. The optional `find` locates text in the model-visible JSON. Continue from `nextOffset` in UTF-8 bytes. A lookup never repeats the original action.

The host saves eligible public trial, candidate, diagnostic and analysis results in the [run database](recovery.md#database-formats). Their references survive a restart within the same author run, project, requirements revision, review round and model route. The host verifies integrity, current tool access, public execution scope and `user_only` isolation again on retrieval. A historical job status can be stale. Check `inspect_trial_job` for current public trial progress and `list_research_jobs` for research updates. Checkpoint snapshots, private evaluation and revocable knowledge results have session-local references. The next session obtains fresh permissions and references from the respective sources.

## Reading usage

Console shows request counts, request body bytes, retries, transport failures, schema corrections, compactions, missing usage reports and cache tokens under the usage details. A request includes each upstream attempt. A correction is a tool submission that failed parameter validation. Runs with missing usage reports show partial totals. These figures cover the customization model. Answer model calls are recorded separately.

A measured turn requires both input and output counts from the provider. Explicit zeros are valid. Repeated cumulative frames count once. A failure or partial reply can still carry billable usage. Missing counters leave the turn unmeasured.

Input totals already include cached tokens. Cache reads and writes are separate details within those totals. The provider may omit them. An aggregate of zero cache tokens cannot prove that caching was disabled. Output totals already include reasoning tokens where reported by these protocols.
