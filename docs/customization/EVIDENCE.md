# Independent acceptance

Use **Independent** when you want to know whether a customized harness handles new situations. Use **Specified** when you want to check only the cases you supply. A trial, a repair check and a component comparison also have their own [decision rules](README.md#what-a-run-means). These paths do not start an independent acceptance session.

Suppose you want a harness to route orders and keep their identifiers in input order. A private task with one order can show that the routing decision is correct. It tells you very little about order preservation. The reviewer can keep the routing result, then prepare a second task with several orders in a distinctive sequence. Both conditions appear under the same request in Console.

## Who does what

| Participant | Responsibilities | Information available |
| --- | --- | --- |
| Main Pi session | Develop plugins, compare versions on public trials, request preparation, select a candidate and respond to failures | User goal, business reference, public results and a restricted revision notice |
| Acceptance Pi session | Identify conditions, choose checks, compute expectations, run checks, investigate discrepancies and report gaps | Separate private workspace, user request, references and, after selection, the locked version and observed evidence |
| Task and grading sessions | Design daily inputs, derive expected answers from fixed inputs, verify generated cases, or grade anonymous answers | Each call receives only its assigned material. The case reviewer sees the proposed expectation. The independent answer derivation receives no candidate outputs. |
| Answering harness | Perform the actual task with the assigned components | Prompt, supplied inputs and required output paths |
| Service | Lock versions, isolate files, run tools, perform deterministic comparisons, retain results, validate references and apply the selected adoption policy | Run record and installation state |

Pi sessions use the configured customization model. Session separation protects the context boundary. A model can still make the same mistake in more than one session.

## When the evaluator runs

1. The main agent can call `prepare_acceptance` while it works on public trials. During preparation the evaluator can research the subject, save private methods and list conditions. It cannot inspect a candidate or see the author's conversation. The main agent can ask for preparation status. It receives no review notes.
2. The author selects a version with `finish`. The service joins any preparation. For user-supplied private cases it requests preparation if needed so that case review can identify which conditions each example exercises. When no early preparation was requested for generated cases, the final session plans and checks together.
3. The service runs available comparisons and opens the evaluator's workspace for the selected version. The evaluator can commission an independent input and answer, submit just a fixed input for separate derivation, or provide an independently calculated expectation. Generated checks go through case review before the harness runs. The reviewer selects which of the requested conditions the case actually covers. Uncovered conditions remain open.
4. The evaluator decides what further evidence to collect. It can supplement a missing condition, correct a rejected draft, ask the user about a rule or report an unresolved gap. A failed tool call alone does not count as a failed candidate. When a combined text case fails, the evaluator can compare the selected answer with the expectation, subject to content filtering. It identifies which condition actually failed.
5. The evaluator normally submits an opinion for every condition. If the version can be revised and the evaluator has evidence for a specific failure, it can use `submit_assessment` with `returnForRevision: true`. Outstanding questions for the user must be resolved first. Any unassessed conditions are marked as deferred in the review history. They earn no credit. A missing summary or clarification question leaves valid opinions saved, and a rejected correction reopens that condition.
6. The main agent receives a failure category and, when available, the affected wording from the original goal. Private tasks, expected answers and free-form reviewer notes stay with the evaluator. The next version starts with the same requirements and no inherited opinions. Its evaluator sees the inputs and purposes of prior comparisons to help choose a distinct test. A failed private replay can refute a condition that the original case review confirmed it tested. A passing replay cannot establish independent improvement. Reselecting a reviewed version restores the locked report and case links while retaining subsequent preparation notes and files from the same private workspace.

There is no continuously running reviewer process. SQLite retains the private workspace between calls. Methods, notes and checked sources stay available across revisions within this run. Each version gets its own results. A separate run gets a new workspace.

## Evidence and decisions

Each condition quotes the user's goal and states what to check and how. Reference material can establish a rule or calculation. It does not add another user requirement. For example, a request to preserve leading zeros leaves the choice of algorithm open. A reviewer who prefers a lookup script can use `save_note` or set `scope: "diagnostic"` on that entry in `add_conditions`. The suggestion stays in the private notes and receives no condition ID. It cannot cause a failure or request a revision.

The default scope is `required` for compatibility. A diagnostic entry cannot replace an existing condition. The service checks for a literal goal excerpt and rejects punctuation-only fragments. The evaluator and the separate case reviewer still have to interpret the wording. Compare the displayed conditions with the original goal.

| Condition | Useful evidence | Limit of the evidence |
| --- | --- | --- |
| Behavior | `run_case` executes a reviewed new task against the selected version and, for a candidate, its baseline | Replaying a public example or a previous assessment cannot establish independent improvement |
| Component or file | `inspect_component` reads actual submitted files. `probe_script` runs a bundled Python script offline. `verify_python` checks copies of components and optional task data. | An offline script check alone cannot demonstrate use during an answer |
| Source | `inspect_citation` checks original material and recorded citations. `check_evidence` can check a source found in the private workspace. | Finding a source independently cannot demonstrate that the author retained or used it |
| Research during customization | `inspect_research` checks which sources the main agent downloaded or read during this run. Pass `catalog: true` to check successful plugin reads by version and relative file path. | A read proves access. A successful download proves retrieval. Neither establishes that the agent used the material |
| Answer execution | `inspect_execution` displays inputs, delivered files and observed commands and component use | An ambiguous command or missing event leaves the exact invocation uncertain |

A request can require both consulting an authority during customization and leaving a usable citation in the delivery. Record separate research and source conditions even when both quote the same sentence. An answer-time command or an independent lookup cannot prove what the main agent read. Only behavior requirements need fresh task evidence for a passing assessment. A recommendation to adopt a new version still needs independent improvement.

An inspection provides an observation. The reviewer must explain its significance. The service checks evidence references and the selected version, keeps failed measurements and rejects unsupported claims of success. Python checks compare standard output exactly, including final whitespace. File tasks retain their [file-specific comparison rules](FILE-TASKS.md). Binary content stays out of model prompts. Independent generation of binary cases is unavailable.

The evaluator can list the selected components with `inspect_component` and attach the inventory to the relevant artifact conditions. Each entry identifies direct catalog selection, a derived component or a project creation. The tool returns the recorded version and source identifiers where available. A file inspection carries the same provenance. The default inventory includes only the selected combination.

When a requirement depends on the original, use `inspect_research` with `catalog: true` for the IDs the main agent inspected. Use `inspect_component` with a `catalogId` to read the original saved at that time. Supply a delivered `component` name too for a list of added, removed and changed paths and both versions of the requested file. Each side can be absent for a particular path. The default path is `SKILL.md`. For a derivative, `entryChanges` separates the mandatory install name change from other header changes and body edits. The file inventory and raw texts retain every change. Assess preservation of the business text separately from the installation name. An explicit requirement to keep the original name or preserve the entire header conflicts with local derivation. Ask for clarification before attempting another version.

The run database keeps one copy per opened version alongside the run’s imported components. Looking up the original requires a successful read receipt for that version in this run. Reading a snapshot neither activates a plugin nor grants access to the current catalog. An unavailable snapshot leaves the comparison unsupported.

Treat reuse of a published version as an artifact condition. Only add a separate research condition when the user requires inspecting particular sources or alternatives. The catalog read log contains successful opens by the main agent in this run, including versions it later discarded. Searching a listing or inspecting files during acceptance produces no author read receipt. Earlier runs without structured receipts cannot establish which files the author opened.

For each reviewed task, `covers` records the conditions it exercises. The reviewer separately reports `independentCoverage`, the subset supported by new evidence. For example, a batch can repeat a known parcel and add a previously unseen return. A pass supplies new evidence for returns alone if the known parcel is the only check of its rule. The service validates this subset, excludes replays and exposes `independentFor` in the proof index. The `remainingConditions` returned by `run_case` accounts for earlier independent passes on this version, including results saved before an interruption. A failed replay can still identify a regression.

## Locating a failure

A failed task blocks a recommendation. Its coverage list identifies what the task exercised. Only the evaluator can identify the cause by checking the actual answer. For example, if the user requires leading zeros and a final newline, the answer `001` can fail an exact comparison solely because it lacks the newline. Even if the original review listed only the leading zeros, the service leaves that condition open.

The evaluator cites the failed measurement when reporting `failed`. For a condition added later, it calls `inspect_execution` with the comparison number and the new condition ID, then cites that observation. The service links the same failure without granting independent coverage. Other conditions on the task can pass only with separate supporting evidence. Withdrawing or correcting a failure attribution reopens any pass that now has an unresolved counterexample.

When the cause is unclear, use `unverified`. Runs without an acceptance session also report the linked requirements as unverified. The original result stays in the comparison record.

## When there is no distinct new case

The evaluator decides whether another task can distinguish behavior the user cares about. The task reviewer checks each proposed case against the goal and the available evidence. An earlier example alone does not restrict later inputs.

Suppose the user allows exactly two inputs and gives a fixed output for each. Both inputs have already passed in public trials. Renaming them, changing incidental numbers or inventing a third input would add no evidence about the agreed behavior. The evaluator can stop here without running another task. It explains which situations it checked and why no meaningful alternative remains.

For a behavior condition, `record_assessment` and `submit_assessment` accept `status: "no_new_case"` with a reason and proof IDs from this version. The evaluator can cite a passing replay linked to the condition or a passing public comparison marked `priorContext`. The opinion is stored as `unverified` with `noNewCase: true`. The run stays subject to review even if another condition improved independently.

When the condition was added after the task ran, use `inspect_execution` with its `comparison` number and the relevant `conditionIds`. Cite the returned observation. The service attaches the original passing measurement to the opinion. A successful `verify_python` check of the same answer can accompany it. This preserves the original scope and independent coverage of the task. An inspection alone cannot establish a pass or override a linked failure.

The reviewer judges whether the possible inputs are exhausted. The service checks the cited observations and reopens the opinion if later measurements supply independent evidence or a linked counterexample. An untested condition remains `missing`. The next version starts with its own assessment.

Open **Acceptance review** in Console. While the review runs, the panel shows how many conditions have an opinion, including unresolved and failed conditions. The activity stream shows when the reviewer starts and finishes a model request. The service withholds the text of the review until completion. After completion, expand a condition to see its method, result, explanation and linked evidence. For linked public documents, the panel shows the cited checks first. Open a passage to load the exact text read at the time, visit the original URL or download the saved copy. Other review records are available separately. Links in an earlier review open the case in that round. Use the filter to focus on failures and unresolved items. A task can exercise several conditions. A failed combined task blocks a recommendation even when the reviewer cannot yet identify which condition caused it.

Keep three questions separate.

- **Did the version satisfy the requirements?** A missing, inconclusive, errored or failed condition prevents a positive independent recommendation. Reviewers can record a question that needs user input.
- **Is there evidence to recommend changing versions?** The service also requires a gain on an independent task with observed component use, without failures or unresolved comparisons. The user chooses whether to adopt the result.
- **Can the package be installed again?** [Delivery checks](DELIVERY.md) verify installation, public trial replay where available and removal. A ZIP can be available for inspection even if adoption is undecided.

See [private research tools](RESEARCH.md) and [interruption recovery](RECOVERY.md) for workspace scope, external calls and persistence.
