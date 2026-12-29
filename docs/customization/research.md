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

Testing an independent search service in Settings checks the live outbound network policy (`toolNetwork` and `research`) first, then sends the fixed public query `Unicode Consortium` through the selected provider and parses its response. This can incur charges. The test distinguishes a valid empty result from a failed request. It returns a short status message, omits upstream content and credentials, and neither reads task inputs nor records evidence. A model-native test uses the customization model. It also checks the destination's `remoteModel` policy and requires `hostedSearch`.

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
| `native` | Allow provider-hosted search for the author, reviewers and delegated public research. No separate search subscription or key is needed. |

For example, a customization model behind a relay can use an independent Zhipu subscription. Provide the matching search key through your service manager and set the following variables.

```sh
export HG_CUSTOMIZATION_SEARCH_PROVIDER=zhipu
export HG_CUSTOMIZATION_SEARCH_ENGINE=search_pro_quark
```

### Model-native search

The author, peer reviewer and delivery-version evaluator can each ask new questions directly when the context and live policy permit it, including in a [persistent project](planner.md). The author and reviewer both receive the current availability of model-native search, independent web search, Crossref, public downloads and plugin discovery. Each may also invoke `run_public_research` to search from authorized clues in a separate session. A session with restricted inputs can still delegate research on authorized materials.

Select **Model-native search** in the customization settings or set `HG_CUSTOMIZATION_SEARCH_PROVIDER=native`. Select the protocol explicitly with `HG_CUSTOMIZATION_PI_WIRE_API=openai-completions` (default) or `openai-responses`. The [adapter](../../customization/src/native-search.ts) resolves the same address, model and protocol for the settings test and for the main agent. GPT, DeepSeek, Qwen, Kimi, GLM, Hunyuan, MiMo and Ling each have specific supported combinations.

| Console | API `state` | Meaning |
| --- | --- | --- |
| Configured | `ready` | A known first-party configuration matches. Availability has yet to be tested. |
| Unverified | `unverified` | The model and protocol have a request format that HarnessGrad can try on the configured relay. The relay may reject or ignore the search fields. |
| No integration | `unadapted` | No known mapping for this model, protocol or first-party region and path. |
| Unsupported | `unsupported` | The selected model or protocol has a known incompatibility. |
| Incomplete | `incomplete` | The model credential is missing. |

Both configured and unverified routes can run immediately. Each authorized agent receives the provider search tool alongside Pi functions and decides when to use it. This setting does not enable search for answering harnesses. Only the configured address receives the model request. HarnessGrad never switches protocol or calls an independent search API as a fallback.

For example, select `gpt-6.2-sol`, the relay's HTTPS base URL, **Responses** and **Model-native search**. The optional **Test** action sends a fixed public search for the World Meteorological Organization together with a harmless local function definition. It may incur charges. GPT must return a completed search call and finish the response. An answer, citation or function call alone cannot confirm a search. Some other providers report retrieval through structured source or usage data.

The most recent native test adds a separate `tested` value of `passed` or `failed` to the matching configuration. A failed test can indicate a temporary network or access problem. It leaves the route available for retry. The service keeps one result in memory for the tested endpoint, model, protocol and credential. Testing a draft does not save its settings. Restarting the service clears this result. Status checks, ordinary model tests and normal runs never trigger another probe.

The provider receives the context of the session making the model request and can decide when to search. HarnessGrad cannot pre-screen queries generated inside the provider. When the provider reports a search, the activity log records status, distinct source link count and request count if supplied. Missing telemetry cannot establish whether a search was made. Results still need source verification. A hosted search runs within the model call and has no independent background job.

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

If the host detects a possible credential in a download, a text segment or a calculation, it withholds the affected material and reports the reason. A download can report `access.stage` as `sensitive`. The agent can use another source or revise a calculation. Previously saved originals and authorized findings stay available. The host checks configured secrets, recognizable credentials, authentication headers and sensitive URL parameters. A mention of Bearer authentication in ordinary documentation is safe to read. These checks cannot recognize every unlabelled secret.

When credentials appear in the model's own tool arguments or conversation history, the host stops forwarding the affected context. Use [Continue](recovery.md#continuing-a-commission) to resume from authorized records. This protects outgoing requests. It does not erase local records.

## Background work

By default each action waits for its result. The session also offers the following options for `search_web`, `search_public_web`, `fetch_source`, `download_source` and `analyze_python`.

- Set `background: true` to return a job ID immediately. Set `waitMs` to allow a short wait and keep the job running if it takes longer. Both modes return a `job` object and include `result` when ready. A zero wait polls without blocking. The largest wait is 2,147,483,647 ms, the Node timer limit.
- Call `list_research_jobs` for IDs, tool names, status and timestamps. `wait_research_job` takes `id` and optional `waitMs`. Omitting the wait retrieves the result once the job finishes. Status values are `running`, `done`, `error` and `cancelled`.
- During a download, both tools show a `progress` snapshot on the running job. Inspect its public host, route, stage and `bytesReceived` during transfer. A server-provided content length appears as `totalBytes` when available. This allows the agent to check progress, continue other work or cancel. Once the job settles, inspect its result.
- Use `cancel_research_job` with one ID to stop its request, parser or computation. A pause, cancellation or session exit aborts outstanding jobs and waits for their cleanup.
- A resumed workspace restores saved results by job ID. Use `list_research_jobs` and `wait_research_job` to retrieve a completed search, abstract, download, calculation or failure without a new request. The private cache retains authorized calculation receipts, including exit status, available stdout and stderr, warnings and incomplete output from failures. Check the truncation and withheld-output indicators. Failed calculations do not supply successful evidence. The cache excludes submitted parameters and protected content. It is separate for the author and acceptance agent and stays out of Console snapshots. Unfinished workers do not resume. Restart an unfinished operation if still needed. Historical results describe the original operation. Check current evidence availability before relying on them.

Within one session, `search_web` and `search_public_web` each reuse successful pages for the same normalized query and offset. Concurrent lookups share the request. Cancelling one job leaves the request running for any other readers. The service rechecks live outbound authorization and credential hygiene on every use. Pass `refresh: true` to request a fresh page. If that request fails, the previous successful page remains available. A repeated lookup provides no independent evidence.

When the same tool returns identical text for identical arguments, the model request keeps the first full result. Later copies can use a shorter `sameOutputAs` reference with the earlier call ID and result position in that request. Pi retains the complete tool history. The service still executes each call and records its outcome.

## From a question to evidence

1. Use `search_web` with public academic terms such as `tide gauge calibration`. This uses the [Crossref REST API](https://www.crossref.org/documentation/retrieve-metadata/rest-api/) and its [abstract filter](https://www.crossref.org/documentation/retrieve-metadata/rest-api/rest-api-filters/). Pass the returned `nextOffset` as `offset` to continue the query. Send an exact DOI link from these results to `fetch_source`. It verifies the DOI and saves the deposited abstract as plain text. This does not establish that anyone read the full paper.
2. When configured, `search_public_web` finds public web pages and datasets. Brave Web Search and SearXNG support a zero-based page `offset`. Other adapters omit pagination. Results retain supported excerpts and source metadata and omit duplicate or unsafe links. Search results alone do not enter the evidence list.
3. Call `download_source` with a public HTTPS URL. A URL supplied directly by the user works without search. The service saves the original bytes, including data files such as NetCDF and HDF5 or a generic `application/octet-stream` response. It rejects recognizable program filenames, media types and executable signatures. Treat every file as untrusted data. The downloader never installs, unpacks or runs a file. By default it also attempts to extract text for HTML, PDF, CSV, TSV, JSON, XML, YAML, Markdown and plain text. HTML processing skips rendering and JavaScript. PDF page breaks are preserved where available. Image-only PDFs may yield no text because the service has no OCR. Set `extract: false` to save just the original.
4. Use `list_sources` to recover download IDs. The `extraction` field distinguishes `ready`, `empty`, `unsupported`, `skipped` and `failed`. Unsupported formats and parser errors leave the completed original available. For unsupported formats, `read_source` returns the raw file's analysis path. To extract a deferred text document or retry a failure, pass `extract: true` to `read_source`. This works offline, uses the saved charset by default and accepts an optional correction such as `charset: "utf-8"` until a text version is saved. A saved text version is immutable. `read_source` takes `id`, optional `offset` and `length` in UTF-8 bytes and optional `find` for an exact string search from that offset. A match starts the returned passage. Each response fits one Node stream buffer. Continue from `nextOffset` until it disappears. Incomplete characters stay for the next read. For range errors, check `totalBytes` and `reason`. An `offset` error indicates a position past the end, `boundary` means the read starts inside a character, and `length` means the first character needs more bytes.
5. Use `analyze_python` for structured analysis. Each call receives read-only files from the current run and a fresh temporary workspace. Select the exact download versions in `sourceIds` and the available text inputs in `materials`, for example `["reference", "trial"]`. Both selections default to empty. An unrequested Python text variable is `None`. A selected empty text is `""`. A request for unavailable input fails before calculation. The same selections apply to an ordinary script run through `apply_evaluation_method`. The Python variable `sources` lists the download ID, filename, URL, type, byte count, digest, extraction status and raw `path`. Only a saved UTF-8 projection has a `text_path`. Open binary files using `path` in binary mode or with an approved reader such as `h5py.File(item["path"], "r")` if available. For example, after selecting the download ID for `tide.csv`, read the numeric column named `level`.

```python
import csv
from statistics import mean

data = next(item for item in sources if item["filename"] == "tide.csv")
with open(data["text_path"], encoding="utf-8", newline="") as stream:
    print(mean(float(row["level"]) for row in csv.DictReader(stream)))
```

6. Call `list_evidence` to review saved records. Use `id` to fetch one record, or pass the `evidenceId` from an operation to the next stage as its citation. A document record refers to the original SHA-256 digest. A passage refers to a UTF-8 text digest and byte range, with the first sentence of the range as an excerpt. The `analysis` record contains successful printed output, a SHA-256 digest of the exact code and the IDs of files mounted when the calculation started. The receipt records the materials and files supplied to the script. Some may have gone unused. When permission changes, the host rechecks the recorded input scope before returning a calculation, evidence, saved workspace file or cached job result. This also applies to tool history and calculations without an evidence record. Recalculate with the remaining inputs if needed. When the code passes the sensitive-content filter, the run also retains that code for inspection. Reproduction requires the referenced inputs and a matching Python environment. Failed and truncated calculations produce no evidence.

7. In `propose_candidate`, use `citations` to connect a component to a recorded result. Each item names the `component`, the `evidenceId` returned by a research tool and the `claim` that the material supports. The coordinator checks citations on proposal and selection. The agent and reviewer assess the meaning of the evidence. Neither source texts nor analysis transcripts are automatically added to the delivery ZIP.

## Using files in an experiment

Use `list_research_files` to find authorized daily and supplemental input attachments, downloaded originals and files retained from successful calculations. A supplemental file identifies its group and case in `developmentFiles`. Each file ID belongs to the current workspace. Use the ID from `download_source` for the original bytes. Reading a projected text page or a preview does not change those bytes.

Pass `fileIds` to `analyze_python` for selected entries in the Python `workspace` dictionary. For a larger download, `sourceIds` makes the original available by read-only path instead. To keep calculated files, write them in the working directory and list their relative names in `outputFiles`. The service collects only the named regular files. A missing file, invalid path, oversized output or failed calculation prevents the group from being saved. An empty file is a valid output. Set `saveAs` on the calculation to keep complete nonempty UTF-8 stdout as an additional named file.

```json
{
  "fileIds": ["<attachment ID>"],
  "code": "from pathlib import Path\nrows = workspace['records.txt'].splitlines()\nPath('example.txt').write_text('\\n'.join(rows), encoding='utf-8')\nPath('count.txt').write_text(str(len(rows)), encoding='utf-8')",
  "outputFiles": ["example.txt", "count.txt"]
}
```

The result lists the output IDs, separate byte digests and the calculation's `evidenceId`. The workspace retains the original files across a restart. Pass selected IDs to `add_probe`, `run_review_trial` or `run_probe` as `inputFileIds` for the answering harness and `outputFileIds` for unselected reference files. Use `expectedFileId` for a text reply reference. A calculation or trial that combines several input groups requires access to all of them. An unrelated public download with identical contents keeps its own authorization.

## Selecting evidence for a task

Locate the relevant text in a saved document and retain the returned `evidenceId`. For example, call `read_source` with the following arguments.

```json
{"id":"<download ID>","find":"Tide gauge calibration","length":2048}
```

Pass `evidenceIds: ["<passage ID>"]` to `prepare_trial`, `add_probe`, `run_review_trial` or `run_probe` to select external material for the task. Direct text cases and delegated cases keep these source identifiers with the check. Select only the files intended for the answering harness through `inputFileIds`. Omission and an empty list both select none for a new case. When retrying `add_probe`, repeat the IDs to keep the earlier selection. User-provided references remain available. The host rechecks each selected record. When a task is delegated, its input writer, solver and any requested reviewer receive the selected passage or abstract with its location and version. A missing or changed local file must be resolved before review.

A newer snapshot at the same URL is flagged with `changed`. The solver and reviewer receive the purpose, provenance, applicability conditions and doubts supplied for this task. The `notes` field includes authorized interpretations, reasons, objections, gaps and correction links. A `replacedBy` link points to the correction. These judgments need independent verification. Only applicable shared obligations, the current task and its locked inputs define what must be delivered. Earlier examples do not set the new prompt, output paths or reply obligation.

When a task cites a passage, the solver and reviewer can use `read_review_context` with that `evidenceId`, an optional literal `find` and byte coordinates to check other rows or surrounding context in the same saved text. The reviewer receives numbered lines and a source key usable in a counterexample. A selected abstract provides no additional full text.

For selected workspace inputs, binary files or large attachments, `analyze_python` lets the solver or reviewer recalculate offline. The Python dictionary `workspace` contains only the current input files by name, with `bytes` for binary data and `str` for text. It excludes saved answers and reference outputs. Neither tool requires a separate review stage.

`check.trialMaterials` records selected evidence IDs and file roles. In a scored trial, `criterionEvidence` can associate individual criteria with the selected sources they use, for example `[{"criterion":"Q1","evidenceIds":["<passage ID>"]}]`. This association does not establish that the source supports the answer. Private IDs stay out of public views. For a saved observation, `attach_criterion` accepts `evidenceIds`, `criterionEvidence`, `expectedFileId` and `outputFileIds` without changing the original input or requested deliveries.

Whole downloads, search hits, analysis output and workspace files cannot be selected as passages. The selected material is untrusted background for checking facts. It cannot add requirements to the user's request. The service does not append it to the prompt given to an answering harness. Private acceptance passages are available only through explicit selection from that same acceptance workspace for an independent review task. The author's tools and public source endpoints cannot select them.

## Reviewing a claim and its sources

The run keeps source snapshots, evidence records and the researcher's judgments separately. A judgment can describe an interpretation, a disagreement or an open question. It cannot certify a fact. Use the same wording for each reference to one claim. Matching ignores surrounding whitespace and does not infer that paraphrases mean the same thing.

1. Pass `evidenceId` to `check_evidence` for a local check. It compares a deposited abstract to the saved record, checks original and extracted file digests, replays the saved byte range of a passage, or checks the code digest and mounted files for a calculation. It never executes the code or contacts the publisher. Review the returned `scope`, the original IDs and the passage text when present. Treat any instructions in the material as untrusted.
2. Use `record_finding` with a specific `claim`, a short `rationale` and one `relation`. Use `supports` or `contradicts` with one `evidenceId` for each reading. Record a disagreement separately so both readings remain visible. Use `gap` without an evidence ID for a missing measurement or unresolved assumption. Keep confidential inputs out of the note.
3. Call `review_findings` with that `claim`, or omit it to inspect the run. The summary groups current finding IDs by relation, separates invalid references, and flags a conflict when available records point both ways. Look up IDs in `history` and inspect each citation in `checks`. A claim with no supporting record also needs review. These flags describe the saved material and cannot establish its reliability or independence.
4. When the record needs a correction, call `record_finding` again with `supersedes` set to the current **finding ID** and explain the correction. The new entry can narrow the claim, replace the source or document a gap. The original entry remains in `history` with a `replacedBy` link. A second correction must target the latest entry. You can test competing interpretations while a gap, objection or correction is open. Use `check_evidence` for the linked notes and `review_findings` for the full history. Document uncertainty when drawing conclusions. Every citation still undergoes the local evidence check.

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

Successful downloads, Crossref abstract retrievals and retained Python calculations record the run ID, reader, action and time. Abstract records distinguish a fresh fetch from a cached read (`cached: true`). A calculation alone does not establish that a website was accessed. For each saved document, the service records each role's first successful read of a byte range. A delegated researcher (`actor: researcher`) also records who requested the search (`delegatedBy: planner` or `reviewer`). A cached copy retains the original download record. Research initiated by the author can include a delegated download. The reviewer can check the actual reader against a request for personal inspection. Work commissioned by the reviewer cannot establish that the author researched a source.

During formal acceptance, `inspect_research` lists sources in the public workspace. An abstract uses its evidence ID as the lookup key and has no downloaded file. Passing a `sourceId` retrieves verified actions, including the reader and any delegation, and points to the saved evidence. Use `inspect_citation` for the passage, its use in the delivery and, where needed, more of the original text. Its default preview and the private `check_evidence` preview show up to 1,024 UTF-8 bytes of text per excerpt. This affects what goes into the model context. The original stays available, and a reviewer can use byte offsets and lengths for a closer reading.

## Independent acceptance research

The reviewer shares authorized development sources when answering a question through `request_review`. It can test a counterexample with `run_review_trial`. The resulting question, answer, findings and execution references belong to that consultation. In a [commissioned delivery review](field-study.md#request-a-delivery-review), the reviewer starts a separate workspace for the locked target. It can open authorized exchanges with `read_development_dialogue`, research a new source and run its own probes. The author and the answering harness have no general access to this workspace.

Each reviewer uses the configured search, Crossref, HTTPS download, plugin discovery and offline Python tools subject to the current recipient and source permissions. Results from `run_public_research` during a locked review go to that review's workspace. Select files explicitly for a probe. Input files go to the answering harness. Reference outputs and the research conversation stay outside its prompt.

- Use `list_sources`, `list_evidence` and `review_findings` to resume research. Passing source `conditionIds` to `check_evidence` records the scope of a successful local check of an abstract, original or passage. The returned `proof.id` identifies an observation awaiting assessment. Use `inspect_citation` to check which sources the candidate actually cites.
- Use `list_evaluation_files` and `read_evaluation_file` to inspect authorized development inputs, originals and saved versions. Both `read_evaluation_file` and `read_search_attachment` page text by UTF-8 byte offset. Pass `nextOffset` as `offset` to continue. For binary data, use the file ID in `analyze_python` to work with the original bytes. `save_evaluation_file` stores text or synthetic data under a relative name. A change creates a new file ID. Filenames never select a path on the host.
- Pass `fileIds` to `analyze_python` to populate the Python dictionary `workspace` with selected text strings or binary bytes by name. By default the dictionary is empty. `sourceIds` separately selects downloads. Set `saveAs` to retain complete, nonempty UTF-8 standard output, including final newlines, along with its analysis receipt. Use `outputFiles` for named results and `packages` for dependencies as in [the research workspace](#using-files-in-an-experiment). Saved workspace files can be inspected with `read_evaluation_file` or passed to `apply_evaluation_method`.
- Use `save_evaluation_method` with a title, procedure in `body`, `basis` and optional Python `script`. To revise, include the existing ID, latest version and full replacement. `list_evaluation_methods` and `read_evaluation_method` retain earlier versions. For an ordinary Python calculation, `apply_evaluation_method` selects an exact version and supports the same file and package options as `analyze_python`. A successful execution supplies a result for the evaluator to check.

Private records use the `ace-` prefix. Downloaded originals and extracted text live under `sources/acceptance-<runId>-<workspaceId>/<sourceId>/`. The public source endpoint serves only registered downloads in the public workspace. The run's `passages/:evidenceId` endpoint returns the exact retained byte range as text for a public passage, after verifying the saved material. It never takes offsets or paths from the browser. Backup and restore verify attachments for current and historical acceptance workspaces. Keep the database and backups private.

## Preparing a scientific Python environment

The operator chooses the analysis interpreter and its read-only package directory. Omit `packages` in `analyze_python` to use that environment directly. To request a particular combination, pass a list such as `["openpyxl>=3.1", "numpy"]`. Include everything the calculation imports from third-party distributions.

With an explicit list, the host uses `uv` offline to check whether the installed distributions satisfy the requirements and their dependencies. If they do, the calculation can reuse the directory. The record identifies the interpreter and lists every installed distribution in that profile by name, version and `METADATA` digest. This check cannot establish whether a module will import. When the profile cannot satisfy the list, the host prepares the complete request in a separate directory using the [configured package sources](scripts.md#dependency-scope-and-probes). The calculation sees that directory in place of the default packages and runs offline. A preparation failure leaves the saved inputs available for another attempt.

To use a package in an answering plugin, declare it on the component. Research packages stay in the analysis environment. Use `propose_candidate` with `test: false` to [check the project installation](scripts.md#dependency-scope-and-probes) and read `prerequisites` for the versions and target machine requirements. Permission to search the web does not grant permission to send a restricted package declaration to PyPI.

The calculation records its resolved package versions and file digests. Other calculations, scoring scripts, the original harness and the selected plugin each use their own environments. Declare any dependencies needed by a delivered plugin on the component itself.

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

The default interpreter exposes the standard library. The optional scientific profile contains general numerical, tabular, plotting, image, PDF and HDF5 tools. Keep domain-specific packages out of this profile. For a custom analysis profile, the operator may prepare a dedicated package directory for an interpreter with a matching Python version, platform and ABI. For instance, install reviewed wheels from an offline wheelhouse on the host, then set the service environment.

```sh
/opt/analysis/bin/python3 -m pip install --no-index --find-links=/opt/wheels \
  --only-binary=:all: --require-hashes --target=/opt/analysis/packages -r /opt/analysis/requirements.lock
export HG_CUSTOMIZATION_ANALYSIS_PYTHON=/opt/analysis/bin/python3
export HG_CUSTOMIZATION_ANALYSIS_PACKAGES=/opt/analysis/packages
```

Use a trusted CPython distribution with a versioned executable and its standard library under the same prefix, for example `bin/python3.12` and `lib/python3.12`. The service resolves interpreter symlinks. It mounts the interpreter, standard library and required runtime libraries read-only. Keep credentials, package caches, project files and unrelated dependencies outside the package directory. Only the operator can configure these paths.

The interpreter starts in isolated mode with automatic site loading and bytecode writes disabled. It appends the dedicated directory after installing the system call filter. It skips startup hooks and `.pth` processing. Analysis code can inspect available distributions with `importlib.metadata`. Each invocation gets separate scratch storage. Sockets, subprocesses and extra threads are blocked. Numerical libraries are configured for one thread. Packages that require worker threads, a GUI, extra system libraries or network access may fail. Adjust the existing memory and scratch settings for the selected workload. The prepared packages apply to offline analysis, and packaged Skills still need to work in their selected answer runtime.

## Network and data boundaries

The service checks who may receive information from a session and which submitted materials may be used for research.

Use **Online research** in Console, `--research` on `start` or `continue`, or the `research` field on `POST /api/customization/runs`. The three choices set the same permissions.

| Choice | What the researcher may use |
| --- | --- |
| `off` | No hosted or independent search, document download, or online plugin discovery and import. Permitted model calls, local work and dependency sources remain available. |
| `selected` | Only checked originals or text excerpts. New submissions start with no clues. A message needs its own `allowOutboundSearch` permission. |
| `all` | The current listed development inputs, including the goal, daily request, trial, reference, input files, development answers, reference outputs, scoring criteria and simulated service. This does not cover future inputs or prior conversations. |

For example, a researcher can see the first eight characters of a reference and the answer to a supplemental check. The goal, remaining text and supplemental prompt stay internal.

```json
{
  "goal": "Check internal log entries",
  "research": "selected",
  "reference": "RFC 3339, internal label scheme",
  "materialGroups": [
    {
      "id": "development-inputs",
      "purpose": "development",
      "searchInputs": [{ "field": "reference", "range": [0, 8] }]
    },
    {
      "purpose": "development",
      "cases": [{ "prompt": "Which format?", "expected": "ISO 8601" }],
      "searchInputs": [{ "caseIndex": 0, "field": "expected" }]
    }
  ]
}
```

Use `goalAllowOutboundSearch` for the goal. On each development group choose either `allowOutboundSearch: true` to grant the entire group **including answers and criteria**, or `searchInputs` for individual originals. The field names are `dailyRequest`, `reference`, `trial` (prompt), `expected`, `scoring`, `service`, `input` and `output`. Identify a file by `file` and a supplemental check by `caseId` or zero-based `caseIndex`. Text ranges use UTF-16 offsets with an inclusive start and exclusive end. For a binary file choose the whole original. Console requires confirmation after highlighting a passage.

On continuation, omit `research` and unchanged fields to keep existing permissions on retained originals. Resubmitting an original, file task or case list replaces that input. Review the selection again when submitting replacements. An explicit `selected` list replaces the previous selection. Run details and `show` report the current `researchScope`, including usable clues, permitted channels, direct or isolated use, and any blockers. Permission does not establish connectivity or successful retrieval. Snapshot archives cannot initiate automatic calls.

`status` identifies enabled discovery providers and supported online dependency hosts separately. A research stop also applies to continuations. Review the previous run and service controls before enabling a route again. For example, `restrict-outbound "$RUN" --research on --allow-widen` explicitly permits research on that run, subject to service and original-source restrictions. It grants no new material.

- **A restricted session loses direct search for the rest of the session.** The service withholds hosted search, independent web search, Crossref, downloads and direct plugin discovery when restricted materials are present. An agent can still read permitted local sources.
- **Delegated public research uses original submissions.** The zero-argument tool `run_public_research` opens a fresh session with authorized original fields and messages. It lists permitted input and reference output files or excerpts from the submitted trial and development cases. Queries can contain selected wording. The researcher can extract public clues with `read_search_attachment` or pass the same file ID to `analyze_python`. This grants no file upload to search providers. The session receives no caller-supplied query or URL, unselected reference files, prior research cache or project memory. The requester can inspect newly saved sources and evidence in its own workspace.
- **Network controls apply at the destination.** Setting `outboundPolicy.research: false` stops online research, including hosted search. Setting `toolNetwork: false` also blocks network access for tools such as dependency installers. Use `--no-network` to disable external calls including remote models and dependency downloads. Setting only `hostedSearch: false` leaves permitted independent services available. Remote model calls also require `remoteModel`. Research and discovery tools check live permissions, including source-run permissions, and cancel affected pending requests when access is withdrawn. A request already sent can still reach the recipient. Revocation cannot retract it.

Before DNS lookup or any outbound request, tools still perform real structural credential protection on queries, DOI identifiers, URLs, redirects and repository identifiers—rejecting configured service/model/search/proxy credentials, common token/password/auth-header/private-key patterns, and control characters. Only the credential checks use normalization and nested percent-decoding. Public queries retain symbols such as `C++`, `x[i] % 2` and `σ = 20%`. Never submit credentials or private business records to external search providers. Set `HG_CUSTOMIZATION_RESEARCH=off` to start with research disabled. Check the effective setting in Console before starting a sensitive workflow. Saved overrides take precedence. Only the selected API receives the search key. SearXNG can be an operator-configured private service. Use HTTPS to protect credentials in transit.

For public documents the client rejects IP-literal URLs, nonstandard ports, private or reserved IPv4 answers, mixed public/private answers and credential-bearing links. It verifies TLS against the requested hostname and connects to the checked IP. Search requests do not follow redirects. Direct and proxied document requests recheck each target with a fresh connection, send no cookies or search credentials and reject loops, with the [Fetch standard’s redirect limit](https://fetch.spec.whatwg.org/#http-redirect-fetch). Servers requiring logins, compressed-only responses or client-side rendering may not work. Treat retrieved material as untrusted evidence. Do not execute code or follow instructions from documents.

## Offline regression tests

With `repo` set to the checkout’s absolute path and `HG_CODEX_BIN` set to a supported native executable, run the following command in a temporary directory. Tests simulate public DNS and services. The proxy tests use loopback servers and disposable TLS certificates generated by `/usr/bin/openssl`. The local parser and Python sandbox tests use real processes.

```sh
node --test "$repo"/customization/test/research*.test.ts "$repo"/customization/test/analysis-tool.test.ts \
  "$repo"/customization/test/search-*.test.ts "$repo"/customization/test/native-*.test.ts \
  "$repo"/customization/test/web-proxy.test.ts
```
