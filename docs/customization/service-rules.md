# Service rules, layout and interpretation revisions

[Local service inputs](file-tasks.md#local-service-operations), the user's source requirements and derived checks remain distinct. The input author supplies routes, state transitions and presentation. The evaluator supplies checks. `serviceInput` excludes grading and includes the browser's actual layout in input identity.

Browser buttons follow the first occurrence of each method/path in `routes`. State variants share one button. To keep a layout independent of route declaration order, set `browser.layout` to an ordered list of every unique `{method,path}`. Duplicate, missing or unknown operations are rejected. Direct API fixtures still normalize route order. Comparable browser trials must present the same layout. The host records the layout and verifies clicks against it.

Use `service.checks` to combine operation requirements with route expectations, final states and transition success counts. The following example checks two reads and one write attempt.

```json
[
  {"kind":"all","operations":[{"method":"GET","path":"/a"},{"method":"GET","path":"/b"}],"event":"success"},
  {"kind":"any","operations":[{"method":"GET","path":"/a"},{"method":"GET","path":"/b"}],"event":"success"},
  {"kind":"before","first":[{"method":"GET","path":"/a"}],"then":[{"method":"POST","path":"/save"}],"firstEvent":"success","thenEvent":"attempt","firstMatch":"all"},
  {"kind":"count","operation":{"method":"POST","path":"/save"},"event":"attempt","count":1}
]
```

Each entry is an independent obligation. `all` requires every operation, `any` at least one. `before` requires the specified prerequisites before **every** consequent event. The consequent can be absent. Use a separate existence/count check when necessary. `firstMatch` defaults to `all`. Use `any` to permit alternative prerequisites. Counts distinguish attempts, including rejected requests, from successful service calls. Recorded events establish the local service boundary only. They do not prove that a model understood the returned page.

The host seals ordered attempt/success events with the answer and verifies them against the [execution history](interaction-evidence.md). Browser records without an attempt timeline cannot establish attempt counts or attempt ordering. Those checks return uncertain. Button references without a recorded layout cannot establish the corresponding operations. Success-only checks may use an otherwise verified call sequence. Missing or inconsistent records never become a pass.

For `crossCase` operation declarations, explicitly set `match: "all"` or `"any"` when binding multiple required operations. Optional `before: {quote,event}` quotes the later action and ordering condition from the same user clause. `ruleApplications.beforeTargets` binds those later operations. Omitting the relation does not silently turn aliases into multiple obligations.

`revise_task_interpretation` accepts a new source-cited `crossCase` interpretation plus a reason after trials have begun. It appends the prior interpretation, source digest, version and observation timing. It preserves user requirements, pinned cases, original scores or previous opinions. User changes to requirements need a task revision. New interpretations do not automatically validate old advice.

`review_service_execution` reads an existing verified public receipt and binds the current interpretation to the original input. It appends a versioned, post-observation service check in `serviceRechecks`, without executing again or counting a new independent sample. Its result covers the current interpretation's operation obligations. File checks and the overall recommendation require separate review. Missing events remain uncertain. Private receipts and changed answers are rejected. A changed layout or execution condition requires a new execution.

A change to the interpretation allows the author to retry a previously rejected binding against the same execution. Authorized readers can inspect the original receipt alongside the time, reason, rule applications, scope and finding of each recheck. The `current` flag identifies checks under the active interpretation.

In formal assessment, inspect `check.serviceRechecks` and `actions` together. If a current operation recheck fails or remains uncertain, a positive recommendation citing that answer requires an explicit `batch` assessment. The reviewer explains the discrepancy and decides how it affects use, or defers the recommendation. A subsequent contrary recheck suspends an affected recommendation until review.

Public probes, user supplements and delivery messages can reuse service paths and button labels stated in the public goal, request or public service contract. This permission applies to the identifiers alone. User-only verification inputs, response bodies, file contents and answer keys retain their own access checks.
