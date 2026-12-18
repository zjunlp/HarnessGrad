# Choose and check the Pi customization model

The customization agent, independent reviews and model-based grading use the Pi 1.10.0 SDK. Configure the answering harness separately. Selecting Pi as the answering harness starts its CLI in an isolated environment. The SDK settings below apply to the customization side only.

## Select the model route

Set `HG_CUSTOMIZATION_PI_BIN` to the absolute path of the npm installation's `node_modules/.bin/pi`. Supply `HG_CUSTOMIZATION_MODEL`, `HG_CUSTOMIZATION_BASE_URL` and `HG_CUSTOMIZATION_API_KEY` in the service environment or configure them in Console. The host holds the upstream address and credential. A Pi worker receives a temporary loopback address, a per-session token and the model capabilities.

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

## Verify the configuration

Run `node customization/src/deployment-check.ts --headless` with the service environment. When both models are configured, the `models` row identifies the protocol, window, output ceiling, input types and whether the values come from Pi, explicit configuration or unverified local defaults. This [offline check](DEPLOYMENT.md) reads metadata and makes no model call.

The model test in Console may incur charges. With Pi configured, the host captures a request made by the installed SDK locally, then sends it over the tester's address-checked connection. The test asks for a harmless function call. It executes no tool and uses no project inputs. The [native search test](RESEARCH.md#model-native-search) sends a separate public query. Passing the function test does not demonstrate search support.

## Control hosted search

Every session starts without permission to use a provider's web search. The main customization session can request it explicitly when `HG_CUSTOMIZATION_SEARCH_PROVIDER=native`, the route has a search adapter and research is enabled. The provider can then decide when to search using the main session context. Queries made inside the provider cannot be screened by the local search filters.

Independent acceptance, text and file review, grading and single submissions receive no hosted search tool. A reviewer can reopen an authorized passage from a saved source. Pi's `tool_search` discovers tools available to the current role and makes no web query. Set `HG_CUSTOMIZATION_RESEARCH=off` to disable online research, including hosted search. Configured model calls still use the selected model service.

## Understand a retry

The host makes at most one automatic retry after 250 ms when a transient DNS or connection failure establishes that the request could not reach the provider. Cancellation or completion stops the retry. Pi's agent and provider retries and background cache warming are disabled.

HTTP errors, redirects, socket resets and broken response streams do not trigger automatic resubmission. The host reports a safe failure category, HTTP status and any usable retry delay. It keeps raw error bodies, headers and credentials out of the activity log. If a stream stopped partway through, check the run's receipts and provider usage before repeating work. A schema correction is a separate model request and may incur charges.

## Correcting a private review

Pi keeps the text or file reviewer in the same session while the host checks a submission. A field error can include its path, allowed values and a revision number. The reviewer can resubmit only the changed fields with `baseRevision`. For example, `replaceAt: { "origins": 0 }` with a one-element `origins` array replaces the first entry. The host validates the entire result again. Each correction can incur a separate model request.

If the same submission produces the same error again, the service stops that loop. It can set aside an invalid supplemental contrast only if the rest of the review passes all mandatory checks. A missing required contrast still blocks approval. An unfinished user-supplied case remains in the private acceptance workspace while other cases proceed. The acceptance agent can use `review_reserved` to revisit that slot. An unchanged review that already stopped for repetition makes no further model request.

After an interruption, the service can restore proposed fields and the last issue to the same private review when the case, comparison inputs, permissions and model settings still match. The main agent and answering harness receive no private correction details.

## Continuing a session

A live session runs in a disposable worker. The host exposes a short list of actions and a directory of other operations for that role. Pi can load a definition with `tool_search` or combine permitted reads with `codemode`. Scripts cannot start a trial, author a plugin, change a requirement or submit a decision. Independent reads can finish out of order. A numbered reply goes only to the originating call. State-changing operations run sequentially.

Pi steers the current session when a public supplement arrives. Background work can queue a follow-up with a job ID and status. Finishing discards queued work. On cancellation the host closes the worker and stops dispatching calls. See [message handling and revisions](RECOVERY.md#messages-and-revisions).

Pi decides when to compact history and which recent messages to keep. A local extension supplies the current task, approved checkpoint, delivered notices, operation counts, validated job IDs and statuses, and available candidate, plan and outcome markers. This takes no additional model request. A count does not certify success. The provider's opaque search events from a discarded conversation cannot be attached to a different turn.

After a restart, the host builds a new in-memory Pi session using the project's current requirements, permitted evidence, role, candidate and confirmed operations. It supplies references to large records. It never restores raw reasoning, credentials or executable state from the previous worker. The execution journal determines which measured work can be reused.

To find an earlier observation, call `read_session_history` with an optional tool name and literal substring, for example `{"tool":"diagnose_trial","find":"missing.csv"}`. Use `nextAfter` as `after` with the same filters for more matches. Pass only `sequence` to retrieve an entry. For a large result, pass its `resultRef` to `read_tool_result`. The optional `find` locates text in the model-visible JSON. Continue from `nextOffset` in UTF-8 bytes. A lookup never repeats the original action.

The host saves eligible public trial, candidate, diagnostic and analysis results in the [run database](RECOVERY.md#schema-upgrades). Their references survive a restart within the same author run, project, requirements revision, review round and model route. The host verifies integrity, current tool access, public execution scope and reserved content again on retrieval. A historical job status can be stale. Check `inspect_trial_job` for current public trial progress and `list_research_jobs` for research updates. Checkpoint snapshots, private evaluation and revocable knowledge results have session-local references. The next session obtains fresh permissions and references from the respective sources.

## Reading usage

Console shows request counts, request body bytes, retries, transport failures, schema corrections, compactions, missing usage reports and cache tokens under the usage details. A request includes each upstream attempt. A correction is a tool submission that failed parameter validation. Runs with missing usage reports show partial totals. These figures cover the customization model. Answer model calls are recorded separately.

A measured turn requires both input and output counts from the provider. Explicit zeros are valid. Repeated cumulative frames count once. A failure or partial reply can still carry billable usage. Missing counters leave the turn unmeasured.

Input totals already include cached tokens. Cache reads and writes are separate details within those totals. The provider may omit them. An aggregate of zero cache tokens cannot prove that caching was disabled. Output totals already include reasoning tokens where reported by these protocols.
