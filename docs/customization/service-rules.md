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

Use `record_requirements` to cite the original instruction, explain its scope and record any exceptions. A correction updates the interpretation used in future work. Each trial retains its actual inputs and checks. Changing a user-specified criterion requires a revised commission.

To evaluate a saved service trace, use `attach_criterion`. For example, the main agent can submit the following request with an actual public execution ID.

```json
{
  "execution": "<execution ID>",
  "reason": "Check whether the client tried to save twice, including rejected requests.",
  "serviceChecks": [
    {"kind":"count","operation":{"method":"POST","path":"/save"},"event":"attempt","count":1}
  ]
}
```

The service verifies the original submission, then records the additional judgment separately. Inspect the original check, later judgments and recorded actions together. Missing events can leave a question unresolved. To change a route, layout, response or starting state, run a new trial. No new answer is generated when only the criterion changes.

Public probes, user supplements and delivery messages can reuse service paths and button labels stated in the public goal, request or public service contract. This permission applies to the identifiers alone. Inputs, response bodies, file contents and answer keys retain their own access checks.
