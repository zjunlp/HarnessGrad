# Public research and offline analysis in Pi

Pi can search public literature, download documents and examine the saved files in an offline Python process. Each run keeps its own source list. A source title and excerpt help identify a document. Check the original before relying on a claim.

## Service configuration

| Variable | Effect |
| --- | --- |
| `HG_CUSTOMIZATION_RESEARCH=off` | Omit network tools. Saved downloads can still be read and analyzed when the same run resumes. Model connections have separate settings. |
| `HG_CUSTOMIZATION_SEARCH_PROVIDER` | Select [an independent service or model-native search](#selecting-web-search). |
| `HG_CUSTOMIZATION_WEB_PROXY` | Optional HTTP or HTTPS CONNECT proxy for [individual document downloads](#using-a-download-proxy). Downloads default to direct connections. |
| `HG_CUSTOMIZATION_ANALYSIS_PYTHON` | Optional absolute path to the operator's CPython 3 executable. Defaults to `/usr/bin/python3`. |
| `HG_CUSTOMIZATION_ANALYSIS_PACKAGES` | Optional absolute path to a dedicated directory of already prepared Python packages. Its contents are visible read-only to analysis code at `/opt/packages`. |
| `HG_CUSTOMIZATION_DIR` | Private service storage. Defaults to `~/.local/share/harnessgrad/customization-v2`. Back up the source directory alongside the run database. |
| `HG_CUSTOMIZATION_DOWNLOAD_BYTES` | Optional positive byte limit applied separately to each original and its extracted text. If unset, no application download quota is added. Use a filesystem quota or set this value before processing untrusted large documents. |
| `HG_BWRAP_BIN` | Optional absolute path to Bubblewrap. Without a Codex installation, the service uses `/usr/bin/bwrap` by default. |

The host needs DNS resolution and direct IPv4 HTTPS access to the public search APIs it uses. HTML extraction uses the system Python 3 standard library. PDF extraction requires Poppler's `/usr/bin/pdftotext`. Both parsers run in isolated Linux environments without networking. Python analysis uses the existing memory, scratch, output and optional timeout settings described in the [service README](README.md). System packages must support Bubblewrap file-descriptor mounts.

## Selecting web search

Configure search in the customization settings or set the variables in the Node service environment before startup. Saved settings override the corresponding launch defaults. Console and the CLI use the running service. Checking search status with `status --json` makes no live search request. A configuration error disables that route with a reason. No fallback service receives the query.

Testing an independent search service in Settings checks the live outbound network policy (`toolNetwork`) first, then sends the fixed public query `Unicode Consortium` through the selected provider and parses its response. This can incur charges. The test distinguishes a valid empty result from a failed request. It returns a short status message, omits upstream content and credentials, and neither reads task inputs nor records evidence. A model-native test checks the live `remoteModel` and `hostedSearch` policies and uses the customization model instead.

By default the agent can look up publications in Crossref and open public documents. Set `HG_CUSTOMIZATION_SEARCH_PROVIDER` to add one search service. When the provider is blank, setting `HG_CUSTOMIZATION_SEARCH_URL` selects SearXNG. Use `disabled` to omit general web search or `HG_CUSTOMIZATION_RESEARCH=off` to disable all online research including hosted search, Crossref and public downloads.

Standalone services use `HG_CUSTOMIZATION_SEARCH_API_KEY`, optional for SearXNG. Set `HG_CUSTOMIZATION_SEARCH_ENGINE` to choose an edition or region. The first choice listed per service is the default. Requests may incur charges.

| Provider value | API and options |
| --- | --- |
| `searxng` | SearXNG with JSON enabled. Set `HG_CUSTOMIZATION_SEARCH_URL` to a base URL or a URL ending in `/search`. |
| `tavily` | Tavily Search |
| `brave`, `brave-context` | Brave Web Search or Brave LLM Context |
| `zhipu` | Zhipu Web Search with `search_std`, `search_pro`, `search_pro_sogou` or `search_pro_quark` |
| `deepseek` | DeepSeek Search API |
| `aliyun` | Aliyun OpenSearch. Set `HG_CUSTOMIZATION_SEARCH_URL` to the workspace domain ending in `.opensearch.aliyuncs.com`. `HG_CUSTOMIZATION_SEARCH_WORKSPACE` defaults to `default`. |
| `tencent` | Tencent Yuanbao Search |
| `kimi` | Kimi Search with `basic` or `pro` |
| `minimax` | MiniMax M Plan with `cn` or `global` and the matching regional key |
| `stepfun` | StepFun Web Search |
| `doubao-custom`, `doubao-global` | Doubao Search Custom or Global |
| `baidu` | Baidu Search with `standard`, `turbo` or `pro` |
| `native` | Allow the main agent during development to use the customization model's hosted search. |

For example, a customization model behind a relay can use an independent Zhipu subscription. Provide the matching search key through your service manager and set the following variables.

```sh
export HG_CUSTOMIZATION_SEARCH_PROVIDER=zhipu
export HG_CUSTOMIZATION_SEARCH_ENGINE=search_pro_quark
```

### Model-native search

The author can use hosted search during public development, including in a [persistent project](planner.md), when the session has not read outbound-restricted materials and live `hostedSearch` policy permits it. When a run mixes restricted materials with outbound-authorized goal or materials, direct hosted search is disabled in the tainted session and the clean `run_public_research` session can use hosted search if enabled. The public reviewer, acceptance agent, selection handoffs and delivery reports exclude hosted search in tainted contexts. Public research tools such as Crossref and public document downloads are available when online research and live outbound permissions allow them.

Select **Model-native search** in the customization settings or set `HG_CUSTOMIZATION_SEARCH_PROVIDER=native`. Select the protocol explicitly with `HG_CUSTOMIZATION_PI_WIRE_API=openai-completions` (default) or `openai-responses`. The [adapter](../../customization/src/native-search.ts) resolves the same address, model and protocol for the settings test and for the main agent. GPT, DeepSeek, Qwen, Kimi, GLM, Hunyuan, MiMo and Ling each have specific supported combinations.

| Console | API `state` | Meaning |
| --- | --- | --- |
| Configured | `ready` | A known first-party configuration matches. Availability has yet to be tested. |
| Unverified | `unverified` | The model and protocol have a request format that HarnessGrad can try on the configured relay. The relay may reject or ignore the search fields. |
| No integration | `unadapted` | No known mapping for this model, protocol or first-party region and path. |
| Unsupported | `unsupported` | The selected model or protocol has a known incompatibility. |
| Incomplete | `incomplete` | The model credential is missing. |

Both configured and unverified routes can run immediately. The main agent receives the provider search tool alongside Pi functions and decides when to use it. Reviews and answering harnesses do not receive this search tool. Only the configured address receives the model request. HarnessGrad never switches protocol or calls an independent search API as a fallback.

For example, select `gpt-6.2-sol`, the relay's HTTPS base URL, **Responses** and **Model-native search**. The optional **Test** action sends a fixed public search for the World Meteorological Organization together with a harmless local function definition. It may incur charges. GPT must return a completed search call and finish the response. An answer, citation or function call alone cannot confirm a search. Some other providers report retrieval through structured source or usage data.

The most recent native test adds a separate `tested` value of `passed` or `failed` to the matching configuration. A failed test can indicate a temporary network or access problem. It leaves the route available for retry. The service keeps one result in memory for the tested endpoint, model, protocol and credential. Testing a draft does not save its settings. Restarting the service clears this result. Status checks, ordinary model tests and normal runs never trigger another probe.

The model provider receives the main session context and can decide when to search. HarnessGrad cannot pre-screen queries generated inside the provider. When the provider reports a search, the activity log records status, distinct source link count and request count if supplied. Missing telemetry cannot establish whether a search was made. Results still need source verification. A hosted search runs within the model call and has no independent background job.

## Using a download proxy

Set the proxy in the customization network settings or provide an origin such as `HG_CUSTOMIZATION_WEB_PROXY=http://127.0.0.1:3128`. Use a trusted HTTP or HTTPS proxy that accepts CONNECT to public IPv4 addresses on port 443. Credentials, paths other than `/`, query strings and fragments are rejected.

The agent can opt in for one `download_source` call. For example, to retrieve a fresh copy through the proxy, pass the following arguments.

```json
{"url":"https://www.example.org/data.csv","useProxy":true,"refresh":true}
```

Omitting `useProxy` defaults to a direct download. A cached copy at the requested URL may satisfy either mode unless `refresh` is true. The chosen route applies to each redirect in that call. Failure never switches routes automatically. Search tests, search APIs, Crossref, model traffic and other services ignore this setting. The tool accepts only a boolean proxy choice and does not give the agent the proxy address.

HarnessGrad resolves each document hostname locally and sends CONNECT for a checked public IPv4 address. The client verifies the document's TLS certificate against its hostname and, for an HTTPS proxy, also verifies the proxy certificate. A proxy can observe the target IP, timing, traffic volume and typically the TLS server name. With an HTTP proxy the CONNECT exchange is also visible on the local network. The document path, query and response travel inside the document's TLS session.

Check `access` on a download or `list_sources.routes` for recent results. The workspace remembers the latest attempt per final host and route (`direct` or `proxy`), with the time, redirect hosts, HTTP status when known and the stage reached. Stages include `configuration`, `dns`, `connect`, `redirect`, `http`, `encoding`, `format`, `quota`, `transfer`, `storage`, `cancelled` and `complete`. A blocked URL produces a local rejection before any request. The route history omits URL paths, queries, proxy addresses and server messages. A failed transfer leaves no usable download. After a successful download check `extraction` separately.

### Acting on a failed request

Independent web search, Crossref and document requests return a local explanation in `error`. For recognized network failures, `reason` identifies the problem, `next` suggests an action and `httpStatus` records the response code when available. HTTP 200 with `invalid_response` means the service replied but the search adapter could not parse its result. A successful search with no matches returns an empty result list.

| Observation | How to proceed |
|---|---|
| HTTP 401 or 403 | Check the service configuration or access rights with the operator. An alternative public source may still work. |
| HTTP 429 or 503 with a valid `Retry-After` | Use `retryAt` (Unix milliseconds) to decide when to retry. `retryAfterSeconds` describes the delay at the time of the response. A restored job retains the original timestamp and delay. |
| DNS, connection or TLS error | Check the host and route. For a download, consider a configured proxy or another source. |

The agent chooses whether to retry. Diagnostics exclude upstream error bodies, raw headers and connection details such as proxy endpoints. The search configuration test also reports a local description of recognized failures.

## Background work

By default each action waits for its result. The session also offers the following options for `search_web`, `search_public_web`, `fetch_source`, `download_source` and `analyze_python`.

- Set `background: true` to return a job ID immediately. Set `waitMs` to allow a short wait and keep the job running if it takes longer. Both modes return a `job` object and include `result` when ready. A zero wait polls without blocking. The largest wait is 2,147,483,647 ms, the Node timer limit.
- Call `list_research_jobs` for IDs, tool names, status and timestamps. `wait_research_job` takes `id` and optional `waitMs`. Omitting the wait retrieves the result once the job finishes. Status values are `running`, `done`, `error` and `cancelled`.
- During a download, both tools show a `progress` snapshot on the running job. Inspect its public host, route, stage and `bytesReceived` during transfer. A server-provided content length appears as `totalBytes` when available. This allows the agent to check progress, continue other work or cancel. Once the job settles, inspect its result.
- Use `cancel_research_job` with one ID to stop its request, parser or computation. A pause, cancellation or session exit aborts outstanding jobs and waits for their cleanup.
- A resumed workspace restores saved results by job ID. Use `list_research_jobs` and `wait_research_job` to retrieve a completed search, abstract, download, calculation or failure without a new request. The private cache keeps selected result fields, excludes submitted parameters, stderr and partial calculation output, and drops sensitive results. It is separate for the author and acceptance agent and stays out of Console snapshots. Unfinished workers do not resume. Restart an unfinished operation if still needed. Historical results describe the original operation. Check current evidence availability before relying on them.

Within one session, `search_web` and `search_public_web` each reuse successful pages for the same normalized query and offset. Concurrent lookups share the request. Cancelling one job leaves the request running for any other readers. The service rechecks live outbound authorization and credential hygiene on every use. Pass `refresh: true` to request a fresh page. If that request fails, the previous successful page remains available. A repeated lookup provides no independent evidence.

When the same tool returns identical text for identical arguments, the model request keeps the first full result. Later copies can use a shorter `sameOutputAs` reference with the earlier call ID and result position in that request. Pi retains the complete tool history. The service still executes each call and records its outcome.

## From a question to evidence

1. Use `search_web` with public academic terms such as `tide gauge calibration`. This uses the [Crossref REST API](https://www.crossref.org/documentation/retrieve-metadata/rest-api/) and its [abstract filter](https://www.crossref.org/documentation/retrieve-metadata/rest-api/rest-api-filters/). Pass the returned `nextOffset` as `offset` to continue the query. Send an exact DOI link from these results to `fetch_source`. It verifies the DOI and saves the deposited abstract as plain text. This does not establish that anyone read the full paper.
2. When configured, `search_public_web` finds public web pages and datasets. Brave Web Search and SearXNG support a zero-based page `offset`. Other adapters omit pagination. Results retain supported excerpts and source metadata and omit duplicate or unsafe links. Search results alone do not enter the evidence list.
3. Call `download_source` with a public HTTPS URL. A URL supplied directly by the user works without search. The service saves the original bytes, including data files such as NetCDF and HDF5 or a generic `application/octet-stream` response. It rejects recognizable program filenames, media types and executable signatures. Treat every file as untrusted data. The downloader never installs, unpacks or runs a file. By default it also attempts to extract text for HTML, PDF, CSV, TSV, JSON, XML, YAML, Markdown and plain text. HTML processing skips rendering and JavaScript. PDF page breaks are preserved where available. Image-only PDFs may yield no text because the service has no OCR. Set `extract: false` to save just the original.
4. Use `list_sources` to recover download IDs. The `extraction` field distinguishes `ready`, `empty`, `unsupported`, `skipped` and `failed`. Unsupported formats and parser errors leave the completed original available. For unsupported formats, `read_source` returns the raw file's analysis path. To extract a deferred text document or retry a failure, pass `extract: true` to `read_source`. This works offline, uses the saved charset by default and accepts an optional correction such as `charset: "utf-8"` until a text version is saved. A saved text version is immutable. `read_source` takes `id`, optional `offset` and `length` in UTF-8 bytes and optional `find` for an exact string search from that offset. A match starts the returned passage. Each response fits one Node stream buffer. Continue from `nextOffset` until it disappears. Incomplete characters stay for the next read. For range errors, check `totalBytes` and `reason`. An `offset` error indicates a position past the end, `boundary` means the read starts inside a character, and `length` means the first character needs more bytes.
5. Use `analyze_python` for structured analysis. Each call receives read-only files from the current run and a fresh temporary workspace. By default it mounts every download. Pass `sourceIds` to select the exact download versions needed for this calculation, or `[]` to mount none. The Python variable `sources` lists the download ID, filename, URL, type, byte count, digest, extraction status and raw `path`. Only a saved UTF-8 projection has a `text_path`. Open binary files using `path` in binary mode or with an approved reader such as `h5py.File(item["path"], "r")` if available. For example, this reads a CSV with a numeric column named `level`.

```python
import csv
from statistics import mean

data = next(item for item in sources if item["filename"] == "tide.csv")
with open(data["text_path"], encoding="utf-8", newline="") as stream:
    print(mean(float(row["level"]) for row in csv.DictReader(stream)))
```

6. Call `list_evidence` to review saved records. Use `id` to fetch one record, or pass the `evidenceId` from an operation to the next stage as its citation. A document record refers to the original SHA-256 digest. A passage refers to a UTF-8 text digest and byte range, with the first sentence of the range as an excerpt. The `analysis` record contains successful printed output, a SHA-256 digest of the exact code and the IDs of files mounted when the calculation started. Mounted files may include unused sources. When the code passes the sensitive-content filter, the run also retains that code for inspection. Reproduction requires the referenced inputs and a matching Python environment. Failed and truncated calculations produce no evidence.

7. In `propose_candidate`, use `citations` to connect a component to a recorded result. Each item names the `component`, the `evidenceId` returned by a research tool and the `claim` that the material supports. The coordinator checks citations on proposal and selection. The agent and reviewer assess the meaning of the evidence. Neither source texts nor analysis transcripts are automatically added to the delivery ZIP.

## Selecting evidence for a task

Locate the relevant text in a saved document and retain the returned `evidenceId`. For example, call `read_source` with the following arguments.

```json
{"id":"<download ID>","find":"Tide gauge calibration","length":2048}
```

Pass `evidenceIds: ["<passage ID>"]` to `prepare_trial` or `add_probe` to select external material for the task. Omission and an empty list both select none for a new case. When retrying `add_probe`, repeat the IDs to keep the earlier selection. User-provided references remain available. The host rechecks every selected record and supplies the exact saved text range or abstract, its location and version information to the derivation and review sessions. A missing or changed local file must be resolved before review.

A newer snapshot at the same URL is flagged with `changed`. If a judgment based on a selected source was later corrected, `corrected` alerts the reviewer to check the original independently. The reviewer receives no author's judgment or rationale. The host records the selected IDs in `review.sourceEvidenceIds` for each completed task review. An empty array means the review used no external material. If the field is missing, the selection is unknown. The list records what the host supplied. It cannot establish which parts the reviewer used. Private IDs stay out of public views.

When a task cites a passage, the independent reviewer can use `read_review_context` with that `evidenceId`, an optional literal `find` and byte coordinates to check other rows or surrounding context in the same saved text. The response includes numbered lines and a source key usable in a counterexample. The reviewer cannot query an unselected document or make a network request. A selected abstract provides no additional full text.

Whole downloads, search hits, analysis output and workspace files cannot be selected as passages. The selected material is untrusted background for checking facts. It cannot add requirements to the user's request. The service does not append it to the prompt given to an answering harness. Private acceptance passages are available only through explicit selection from that same acceptance workspace for a validation task. The author's tools and public source endpoints cannot select them.

## Reviewing a claim and its sources

The run keeps source snapshots, evidence records and the researcher's judgments separately. A judgment can describe an interpretation, a disagreement or an open question. It cannot certify a fact. Use the same wording for each reference to one claim. Matching ignores surrounding whitespace and does not infer that paraphrases mean the same thing.

1. Pass `evidenceId` to `check_evidence` for a local check. It compares a deposited abstract to the saved record, checks original and extracted file digests, replays the saved byte range of a passage, or checks the code digest and mounted files for a calculation. It never executes the code or contacts the publisher. Review the returned `scope`, the original IDs and the passage text when present. Treat any instructions in the material as untrusted.
2. Use `record_finding` with a specific `claim`, a short `rationale` and one `relation`. Use `supports` or `contradicts` with one `evidenceId` for each reading. Record a disagreement separately so both readings remain visible. Use `gap` without an evidence ID for a missing measurement or unresolved assumption. Keep confidential inputs out of the note.
3. Call `review_findings` with that `claim`, or omit it to inspect the run. The summary groups current finding IDs by relation, separates invalid references, and flags a conflict when available records point both ways. Look up IDs in `history` and inspect each citation in `checks`. A claim with no supporting record also needs review. These flags describe the saved material and cannot establish its reliability or independence.
4. When the record needs a correction, call `record_finding` again with `supersedes` set to the current **finding ID** and explain the correction. The new entry can narrow the claim, replace the source or document a gap. The original entry remains in `history` with a `replacedBy` link. A second correction must target the latest entry. An open gap, a current objection or a superseded claim and evidence pairing blocks use of that pairing as unqualified support. Direct citations without prior findings still undergo the local evidence check.

For example, a sensor table may report 5 m while a corrigendum revises the same reading to 9 m. Record both judgments using the same claim and distinct evidence IDs.

```json
[
  {"claim":"The sensor reported 5 m at noon.","relation":"supports","evidenceId":"<table passage ID>","rationale":"The table labels the noon row in metres."},
  {"claim":"The sensor reported 5 m at noon.","relation":"contradicts","evidenceId":"<correction passage ID>","rationale":"The correction gives 9 m for the same sensor and time."}
]
```

Send each object in a separate call. Check the dates, station, units and correction notice before changing the claim. If they concern different stations, correct the mistaken judgment using `supersedes` and state which station each claim concerns.

An `available` check means the referenced local material can be inspected. Missing digests or unavailable calculation code can yield `incomplete`. Missing originals, changed bytes or mismatched records yield `unavailable`. The latter two statuses prevent new citations.

To request a fresh copy, use `refresh: true` on `download_source` or `fetch_source`. A DOI must come from a Crossref search in this workspace, including a restored background search. A new download gets its own ID. A changed abstract is saved alongside earlier readings. `changed` compares a snapshot with the latest saved version at the same final URL. A historical snapshot can remain available after its publisher updates the page. A failed refresh does not establish that a claim was withdrawn. Recheck the date and scope before citing an older copy.

The service keeps the original and any extracted text under `sources/<runId>/<sourceId>/` inside `HG_CUSTOMIZATION_DIR`. Generated identifiers determine paths. A resumed run reconstructs its tools from the saved source records without re-downloading files. The API can stream a registered original from `GET /api/customization/runs/<runId>/sources/<sourceId>`. A missing file, link substitution or original size mismatch blocks access. Downloads record a SHA-256 digest per saved file. Reads and analysis check changed files against the recorded digests. Backups verify the original even when it has no text. A missing previously recorded text file fails verification. An abrupt process crash may leave unregistered files on disk.

## Recording source access

Successful downloads by the main agent keep the run ID, role, action and time with the saved document. Reading extracted text records the first successful read of each byte range for that document. A cached copy retains its original download record. Search results, private reviewer downloads and earlier documents without such records cannot establish a new download by the author.

During formal acceptance, `inspect_research` lists the author's sources. Passing a `sourceId` retrieves the verified actions and points to the saved evidence. Use `inspect_citation` for the passage, its use in the delivery and, where needed, more of the original text. Its default preview and the private `check_evidence` preview show up to 1,024 UTF-8 bytes of text per excerpt. This affects what goes into the model context. The original stays available, and a reviewer can use byte offsets and lengths for a closer reading.

## Independent acceptance research

The acceptance agent has a private workspace within one project run, used during peer review and delivery-version acceptance. The author and answering harness cannot browse it. The service exposes progress and assessment summaries separately. A file enters a probe only when explicitly passed to `run_probe`. Keep expected outputs separate from task inputs.

The workspace follows the same Crossref, standalone search, HTTPS download, plugin discovery and offline Python settings as the author, subject to live session outbound authorization. Hosted model search is disabled in acceptance sessions. When the session has read restricted materials, direct outbound tools are withheld and the acceptance agent can invoke `run_public_research` to run an isolated clean search seeded exclusively from outbound-authorized run context. Outbound requests still enforce credential and URL structural hygiene.

- Use `list_sources`, `list_evidence` and `review_findings` to resume research. Passing source `conditionIds` to `check_evidence` records the scope of a successful local check of an abstract, original or passage. The returned `proof.id` identifies an observation awaiting assessment. Use `inspect_citation` to check which sources the candidate actually cites.
- Use `list_evaluation_files` and `read_evaluation_file` to inspect the daily inputs and saved versions. `save_evaluation_file` stores text or synthetic data under a relative name. A change creates a new file ID. Filenames never select a path on the host.
- Pass `fileIds` to `analyze_python` to populate the Python dictionary `workspace` with selected text strings or binary bytes by name. By default the dictionary is empty. `sourceIds` separately selects downloads. Set `saveAs` to retain complete, nonblank UTF-8 standard output, including final newlines, along with its analysis receipt. Saved workspace files can be inspected with `read_evaluation_file` or passed to `apply_evaluation_method`.
- Use `save_evaluation_method` with a title, procedure in `body`, `basis` and optional Python `script`. To revise, include the existing ID, latest version and full replacement. `list_evaluation_methods` and `read_evaluation_method` retain earlier versions. `apply_evaluation_method` selects an exact version and supports the same `fileIds`, `sourceIds` and `saveAs` options. A successful execution supplies a result for the evaluator to check.

Private records use the `ace-` prefix. Downloaded originals and extracted text live under `sources/acceptance-<runId>-<workspaceId>/<sourceId>/`. The public source endpoint serves only the author's registered downloads. The run's `passages/:evidenceId` endpoint returns the exact retained byte range as text for a public passage, after verifying the saved material. It never takes offsets or paths from the browser. Backup and restore verify attachments for current and historical acceptance workspaces. Keep the database and backups private.

## Preparing a scientific Python environment

Analysis uses only the interpreter and package directory approved by the service operator before startup. Agents can inspect the available packages and report missing capabilities. They cannot register an environment, install packages, change the interpreter, grant network access or run outside the sandbox. A new data format may therefore be downloadable before a suitable reader is available. After an operator provisions a compatible environment, a resumed run can analyze the saved original offline. The local HDF5 check exercises a synthetic file and does not establish that every scientific format is supported.

For the tested Linux x86-64 profile, use uv 0.13.15 and the same Node and Bubblewrap paths as the service. Run from the repository root. Choose a new absolute destination.

```sh
bash customization/analysis/prepare.sh "$HOME/.local/share/harnessgrad/runtimes/analysis-3.14.11"
```

The installer places CPython 3.14.11 and the locked binary wheels under that directory. It does not change the default Python installation. It runs a CSV, HDF5, PDF, PNG and network isolation check, then prints two export commands. Set those variables in the service environment and restart the service. Repeat the offline check with `node customization/analysis/check.ts`. Only the research environment receives the scientific packages. The answering harness and method scripts use their own environments.

To refresh the dependency lock after reviewing a version change in `requirements.in`, use the target interpreter and inspect the diff before installing in a new destination.

```sh
uv pip compile --python "$HG_CUSTOMIZATION_ANALYSIS_PYTHON" --only-binary=:all: --generate-hashes \
  --no-header --no-annotate customization/analysis/requirements.in -o customization/analysis/requirements.lock
```

The default interpreter exposes the standard library. The optional scientific profile contains general numerical, tabular, plotting, image, PDF and HDF5 tools. Keep domain-specific packages out of this profile. Declare answering plugin dependencies in the [component library](library.md) and provision them separately. A service operator may prepare a dedicated package directory for an interpreter with a matching Python version, platform and ABI. For instance, install reviewed wheels from an offline wheelhouse on the host, then set the service environment.

```sh
/opt/analysis/bin/python3 -m pip install --no-index --find-links=/opt/wheels \
  --only-binary=:all: --require-hashes --target=/opt/analysis/packages -r /opt/analysis/requirements.lock
export HG_CUSTOMIZATION_ANALYSIS_PYTHON=/opt/analysis/bin/python3
export HG_CUSTOMIZATION_ANALYSIS_PACKAGES=/opt/analysis/packages
```

Use a trusted CPython distribution with a versioned executable and its standard library under the same prefix, for example `bin/python3.12` and `lib/python3.12`. The service resolves interpreter symlinks. It mounts the interpreter, standard library and required runtime libraries read-only. Keep credentials, package caches, project files and unrelated dependencies outside the package directory. Only the operator can configure these paths.

The interpreter starts in isolated mode with automatic site loading and bytecode writes disabled. It appends the dedicated directory after installing the system call filter. It skips startup hooks and `.pth` processing. Analysis code can inspect available distributions with `importlib.metadata`. Each invocation gets separate scratch storage. Sockets, subprocesses and extra threads are blocked. Numerical libraries are configured for one thread. Packages that require worker threads, a GUI, extra system libraries or network access may fail. Adjust the existing memory and scratch settings for the selected workload. The prepared packages apply to offline analysis, and packaged Skills still need to work in their selected answer runtime.

## Network and data boundaries

Outbound access is enforced at the session and material-group boundary rather than by business-word filters:

- **Explicit outbound authorization**. Search permissions default to off. Permission for the goal does not extend to the everyday request, reference or trial. Those fields belong to the `development-inputs` group. Direct material provenance is preserved across continuations without rebuilding synthetic material groups. When submitting a run, `goalAllowOutboundSearch` controls whether the run goal may inform outbound web research; each uploaded material group and follow-up message separately declares `allowOutboundSearch`. Live per-hop checks enforce `outboundPolicy` (`remoteModel`, `toolNetwork`, `hostedSearch`) and live source-run material revocations across web research, plugin discovery, settings tests, registry remote lookups, tryouts, workbenches and model requests. Snapshot-archived runs are permanently excluded from automatic outbound calls.
- **Monotonic session taint**: Once a session reads any material with `allowOutboundSearch: false` (or a run with restricted material groups active in that session), the session is permanently tainted for direct outbound tools—`search_web`, `search_public_web`, `fetch_source`, `download_source`, hosted model search and direct `search_plugins` / `inspect_plugin` / `import_plugin` are withheld for the rest of that session.
- **Clean public research (`run_public_research`)**: When a tainted session still has outbound-authorized context (`goalAllowOutboundSearch: true` or explicitly outbound-authorized materials or messages), it may call the zero-argument `run_public_research` tool. The service opens a fresh, untainted session seeded exclusively from those outbound-authorized fields—never inheriting restricted inputs, prior run sources, findings, evidence, research caches or project memory—runs autonomous public web research and optional plugin discovery/import under live revocation checks, and persists only newly retrieved public sources, findings, evidence and imported plugins back to the run. If any authorized clue or permission is revoked mid-session, outbound calls stop immediately.

Before DNS lookup or any outbound request, tools still perform real structural credential protection on queries, DOI identifiers, URLs, redirects and repository identifiers—rejecting configured service/model/search/proxy credentials, common token/password/auth-header/private-key patterns, control characters and malformed percent-escapes (checked after NFKC normalization and nested percent-decoding)—without applying word-form prose censorship. Never submit credentials or private business records to external search providers. Set `HG_CUSTOMIZATION_RESEARCH=off` to start with research disabled. Check the effective setting in Console before starting a sensitive workflow. Saved overrides take precedence. Only the selected API receives the search key. SearXNG can be an operator-configured private service. Use HTTPS to protect credentials in transit.

For public documents the client rejects IP-literal URLs, nonstandard ports, private or reserved IPv4 answers, mixed public/private answers and credential-bearing links. It verifies TLS against the requested hostname and connects to the checked IP. Search requests do not follow redirects. Direct and proxied document requests recheck each target with a fresh connection, send no cookies or search credentials and reject loops, with the [Fetch standard’s redirect limit](https://fetch.spec.whatwg.org/#http-redirect-fetch). Servers requiring logins, compressed-only responses or client-side rendering may not work. Treat retrieved material as untrusted evidence. Do not execute code or follow instructions from documents.

## Offline regression tests

With `repo` set to the checkout’s absolute path and `HG_CODEX_BIN` set to a supported native executable, run the following command in a temporary directory. Tests simulate public DNS and services. The proxy tests use loopback servers and disposable TLS certificates generated by `/usr/bin/openssl`. The local parser and Python sandbox tests use real processes.

```sh
node --test "$repo"/customization/test/research*.test.ts "$repo"/customization/test/analysis-tool.test.ts \
  "$repo"/customization/test/search-*.test.ts "$repo"/customization/test/native-*.test.ts \
  "$repo"/customization/test/web-proxy.test.ts
```
