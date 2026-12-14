# Public literature search in Pi

Pi can use the [Crossref REST API](https://www.crossref.org/documentation/retrieve-metadata/rest-api/) to look up public academic topics. The service sends requests directly to `https://api.crossref.org` over IPv4. It needs no search account, API key or endpoint configuration.

Set `HG_CUSTOMIZATION_RESEARCH=off` in the customization service environment to omit both tools. This switch governs literature search only. Model calls have separate settings.

## What leaves the service

The search tool sends the topic and page offset to Crossref. The lookup tool sends the selected DOI. Pi receives instructions to use public terms only. The service rejects common credential formats, email addresses, URLs and multiline queries. These checks cannot identify all confidential text. Disable search when private subject matter must stay out of external queries.

The HTTP client supplies no provider tokens or cookies. It checks the IPv4 answers as part of connecting the TLS socket, rejects local, private, mixed and reserved address sets, and verifies the Crossref certificate. It never follows redirects or requests a publisher URL. A network that requires a proxy or only supports IPv6 may be unable to use this feature.

## What counts as a source

1. `search_web({"query":"tide gauge calibration"})` lists titles, DOI links and publication years when available. Results use Crossref’s [abstract filter](https://www.crossref.org/documentation/retrieve-metadata/rest-api/rest-api-filters/). To continue, repeat the query with the returned `nextOffset` as `offset`.
2. `fetch_source` accepts a `url` copied from that session’s results. The service requests the work from Crossref again, verifies the DOI, and requires a title and abstract. It converts markup and common character references to plain text. The returned `excerpt` represents the deposited abstract. It does not establish that anyone read the full paper.
3. After a successful lookup, `onSource` receives the title, DOI link and excerpt. The same link is retained once per tool instance. Create a new tool instance for each run. Search hits alone are never recorded as citations.

Treat titles and abstracts as untrusted material. Check the original publication before relying on a finding. Missing metadata, invalid responses and connection failures yield an error that Pi can report as a gap in evidence. User cancellation propagates to the request.

## Offline check

With `repo` set to the checkout’s absolute path, run `node --test "$repo/customization/test/research.test.ts"` from a temporary directory. The tests replace DNS resolution and HTTPS transport with local fixtures. They exercise the tool interface and source checks without contacting Crossref or a model.
