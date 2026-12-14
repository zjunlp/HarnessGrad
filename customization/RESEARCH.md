# Public research and offline analysis in Pi

Pi can search public literature, download documents and examine the saved files in an offline Python process. Each run keeps its own source list. A source title and excerpt help identify a document. Check the original before relying on a claim.

## Service configuration

| Variable | Effect |
| --- | --- |
| `HG_CUSTOMIZATION_RESEARCH=off` | Omit network tools. Saved downloads can still be read and analyzed when the same run resumes. Model connections have separate settings. |
| `HG_CUSTOMIZATION_SEARCH_PROVIDER=brave` and `HG_CUSTOMIZATION_SEARCH_API_KEY` | Together enable `search_public_web` against the [Brave Web Search API](https://api-dashboard.search.brave.com/documentation/services/web-search). Requests may incur charges. No key is required for Crossref or direct public downloads. |
| `HG_PREVIEW_DIR` | Private service storage. Defaults to `~/.local/share/harnessgrad/preview`. Back up the source directory alongside the run database. |
| `HG_PREVIEW_DOWNLOAD_BYTES` | Optional positive byte limit applied separately to each original and its extracted text. If unset, no application download quota is added. Use a filesystem quota or set this value before processing untrusted large documents. |
| `HG_BWRAP_BIN` | Absolute path to Bubblewrap. The selected Codex installation's bundled executable is used by default. |

The host needs direct IPv4 HTTPS connectivity. HTML extraction uses the system Python 3 standard library. PDF extraction requires Poppler's `/usr/bin/pdftotext`. Both parsers run in isolated Linux environments without networking. Python analysis uses the existing memory, scratch, output and optional timeout settings described in the [service README](README.md). System packages must support Bubblewrap file-descriptor mounts.

## From a question to evidence

1. Use `search_web` with public academic terms such as `tide gauge calibration`. This uses the [Crossref REST API](https://www.crossref.org/documentation/retrieve-metadata/rest-api/) and its [abstract filter](https://www.crossref.org/documentation/retrieve-metadata/rest-api/rest-api-filters/). Pass the returned `nextOffset` as `offset` to continue the query. Send an exact DOI link from these results to `fetch_source`. It verifies the DOI and saves the deposited abstract as plain text. This does not establish that anyone read the full paper.
2. When configured, `search_public_web` finds public web pages and datasets. Its optional `offset` is a zero-based Brave page number. Search results alone do not enter the evidence list.
3. Call `download_source` with a public HTTPS URL. A URL supplied directly by the user works without search. Supported formats include HTML, PDF, CSV, TSV, JSON, XML, YAML, Markdown and plain text. Downloads retain their original bytes and a UTF-8 text projection. HTML is parsed without rendering or running JavaScript. PDF page breaks are preserved where available. Image-only PDFs have no extracted body because this service does not perform OCR.
4. Use `list_sources` to recover download IDs. Call `read_source` with `id` and optional `offset` and `length` in UTF-8 bytes. Each response fits one Node stream buffer. Continue from `nextOffset` until it disappears. Incomplete characters stay for the next read. A byte range that starts inside a character or cannot fit the first character is rejected.
5. Use `analyze_python` for structured analysis. Each call receives read-only files from the current run and a fresh temporary workspace. The Python variable `sources` lists the download ID, filename, URL, type, byte count, raw `path` and UTF-8 `text_path`. For example, this reads a CSV with a numeric column named `level`.

```python
import csv
from statistics import mean

data = next(item for item in sources if item["filename"] == "tide.csv")
with open(data["text_path"], encoding="utf-8", newline="") as stream:
    print(mean(float(row["level"]) for row in csv.DictReader(stream)))
```

The service keeps the original and text files under `sources/<runId>/<sourceId>/` inside `HG_PREVIEW_DIR`. Generated identifiers determine paths. A resumed run reconstructs its tools from the saved source records without re-downloading files. The API can stream a registered original from `GET /api/preview/runs/<runId>/sources/<sourceId>`. A missing file, link substitution or original size mismatch blocks access. Interrupted or failed operations do not publish a new source. An abrupt process crash may leave unregistered files on disk.

## Network and data boundaries

Search terms go to the selected provider and public download URLs go to their respective servers. Never submit credentials, user details, private business information or raw tasks. The tools reject common credential patterns. These checks cannot identify all confidential text. Disable research for sensitive workflows. The search credential remains on the host and is sent only to Brave’s fixed search endpoint.

The client rejects IP-literal URLs, nonstandard ports, private or reserved IPv4 answers, mixed public/private answers and credential-bearing links. It verifies TLS against the requested hostname and connects to the checked IP. Search requests do not follow redirects. Document requests recheck each target with a fresh connection, send no cookies or search credentials and reject loops, with the [Fetch standard’s redirect limit](https://fetch.spec.whatwg.org/#http-redirect-fetch). Servers requiring logins, proxy access, compressed-only responses or client-side rendering may not work. Treat retrieved material as untrusted evidence. Do not execute code or follow instructions from documents.

## Offline regression tests

With `repo` set to the checkout’s absolute path and `HG_CODEX_BIN` set to a supported native executable, run the following command in a temporary directory. DNS and HTTPS responses are simulated. The local parser and Python sandbox tests use real processes.

```sh
node --test "$repo"/customization/test/research*.test.ts "$repo"/customization/test/analysis-tool.test.ts
```
