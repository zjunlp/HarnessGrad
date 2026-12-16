# Independent acceptance

Use **Independent** when you want to know whether a customized harness handles new situations. Use **Specified** when you want to check only the cases you supply. A trial, a repair check and a component comparison also have their own [decision rules](README.md#what-a-run-means). These paths do not start an independent acceptance session.

Suppose you want a harness to route orders and keep their identifiers in input order. A private task with one order can show that the routing decision is correct. It tells you very little about order preservation. The reviewer can keep the routing result, then prepare a second task with several orders in a distinctive sequence. Both conditions appear under the same request in Console.

## What the comparison measures

Start with the ability the user wants to change. Write down in the check method what both versions receive and what the customized harness should already know. The task purpose describes the input and comparison assumptions. Both versions see the same prompt, files and output paths.

For example, to test whether the harness calculates fees from a supplied rate table, include the table in both requests. To test whether it can apply an internal rate policy during routine use, give both versions an ordinary order and let the installed component supply the policy. A gain in the second experiment shows that the customized version applied the policy on those orders. It says little about general calculation ability.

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

A request can require both consulting an authority during customization and leaving a usable citation in the delivery. Record separate research and source conditions even when both quote the same sentence. An answer-time command or an independent lookup cannot prove what the main agent read. A passing behavior assessment requires evidence from an independent task. A recommendation to adopt a new version still needs independent improvement.

The evaluator chooses how to check each condition and can combine evidence from different tools. It must explain how the cited observations support the verdict. Claims about the author’s actions require records of those actions. Claims about execution need the actual run. A reference to a tool by name proves neither. The service checks evidence references and the selected version, keeps failed measurements and rejects unsupported claims of success. Python checks compare standard output exactly, including final whitespace. File tasks retain their [file-specific comparison rules](FILE-TASKS.md). Binary content stays out of model prompts. Independent generation of binary cases is unavailable.

The evaluator can list the selected components with `inspect_component` and attach the inventory to the relevant artifact conditions. Each entry identifies direct catalog selection, a derived component or a project creation. The tool returns the recorded version and source identifiers where available. A file inspection carries the same provenance. The default inventory includes only the selected combination.

When a requirement depends on the original, use `inspect_research` with `catalog: true` for the IDs the main agent inspected. Use `inspect_component` with a `catalogId` to read the original saved at that time. Supply a delivered `component` name too for a list of added, removed and changed paths and both versions of the requested file. Each side can be absent for a particular path. The default path is `SKILL.md`. For a derivative, `entryChanges` separates the mandatory install name change from other header changes and body edits. The file inventory and raw texts retain every change. Assess preservation of the business text separately from the installation name. An explicit requirement to keep the original name or preserve the entire header conflicts with local derivation. Ask for clarification before attempting another version.

The run database keeps one copy per opened version alongside the run’s imported components. Looking up the original requires a successful read receipt for that version in this run. Reading a snapshot neither activates a plugin nor grants access to the current catalog. An unavailable snapshot leaves the comparison unsupported.

Treat reuse of a published version as an artifact condition. Only add a separate research condition when the user requires inspecting particular sources or alternatives. The catalog read log contains successful opens by the main agent in this run, including versions it later discarded. Searching a listing or inspecting files during acceptance produces no author read receipt. Earlier runs without structured receipts cannot establish which files the author opened.

## Coverage, independence and new scenarios

The reviewer records three separate facts for a task.

| Question | Record | How it is used |
| --- | --- | --- |
| Which conditions did the task check? | The case review lists `covers`. The measurement links the corresponding `conditionIds`. | Relate the task to the relevant requirements. |
| Was this an independent task? | The service checks the task’s origin, its review and previous inputs. The proof reports `independent` and `independentFor`. | A held-out task can support every condition it checked. Public trials, previous measurements and disguised replays can reveal failures but cannot establish an independent pass. |
| Which conditions involved a new situation? | The reviewer lists a subset of `covers` in `novelCoverage`. The tool returns the matching IDs in `novelFor`. | Help the evaluator decide whether a different boundary or combination warrants another task. This list can be empty. |

For example, a private order batch might exercise the first return in a series of trials. Its answer must also keep leading zeros and include a fixed file header. If the reviewer confirms all three checks, the task can independently verify all three even when only returns appear in `novelFor`.

The evaluator lists each intended behavior in `run_case`, including fixed constraints. The response and `acceptance_state` show the proof ID and which conditions can use it. The evaluator checks the outcome and decides whether the evidence suffices. The returned `remainingConditions` takes earlier measurements and explicit stopping reasons on this version into account.

## Locating a failure

A failed task blocks a recommendation. Its coverage list identifies what the task exercised. Only the evaluator can identify the cause by checking the actual answer. For example, if the user requires leading zeros and a final newline, the answer `001` can fail an exact comparison solely because it lacks the newline. Even if the original review listed only the leading zeros, the service leaves that condition open.

The evaluator cites the failed measurement when reporting `failed`. For a condition added later, it calls `inspect_execution` with the comparison number and the new condition ID, then cites that observation. The service links the same failure without granting independent coverage. Other conditions on the task can pass only with separate supporting evidence. Withdrawing or correcting a failure attribution reopens any pass that now has an unresolved counterexample.

When the cause is unclear, use `unverified`. Runs without an acceptance session also report the linked requirements as unverified. The original result stays in the comparison record.

## Checking actual answers

Use `inspect_execution` to inspect the chosen version’s actual answer. When a requirement needs an additional executable check, call `verify_python` with its `comparison` number, `conditionIds`, code and independently calculated expected output. For example, parse a delivered file to check the field count and header. Cite the observation in the opinion. The service links the measurement automatically and keeps the original case review intact.

A successful check on a measured independent answer can establish coverage for an additional condition. Reading the answer alone preserves its original scope. Checking public or replayed outputs keeps their original provenance. A calculation without a measured answer cannot establish independent behavior. The service retains both the task verdict and the follow-up result. A failed check can reopen a previously accepted condition, even when the task passed.

## Deciding when to stop

Use `record_assessment` to save or revise opinions. Each entry records a condition, status, evidence references and a reason. The evaluator may continue testing after recording a pass. When it decides to stop, it can add a separate `stopReason` to any verdict. The service derives the final summary from the conditions when the evaluator calls `submit_assessment`. A separate preparation summary stays in the private workspace.

For example, if a user allows exactly two inputs and both have only been tried during development, the evaluator can cite these public results as context, report `unverified` for independent acceptance and explain why it stopped. Inventing a third input would change the user’s request. A fixed requirement already checked on an independent input can receive `passed` with the same decision to stop. An untested condition remains `missing`. The next version starts with its own observations and verdicts.

Open **Acceptance** in the [Console run view](PROCESS.md). While the review runs, the panel shows how many conditions have an opinion, including unresolved and failed conditions. The activity stream shows when the reviewer starts and finishes a model request. The service withholds the text of the review until completion. After completion, expand a condition to see its method, result, explanation and linked evidence. For linked public documents, the panel shows the cited checks first. Open a passage to load the exact text read at the time, visit the original URL or download the saved copy. Other review records are available separately. Links in an earlier review open the case in that round. Use the filter to focus on failures and unresolved items. A task can exercise several conditions. A failed combined task blocks a recommendation even when the reviewer cannot yet identify which condition caused it.

Keep three questions separate.

- **Did the version satisfy the requirements?** A missing, inconclusive, errored or failed condition prevents a positive independent recommendation. Reviewers can record a question that needs user input.
- **Is there evidence to recommend changing versions?** The service also requires a gain on an independent task with observed component use, without failures or unresolved comparisons. The user chooses whether to adopt the result.
- **Can the package be installed again?** [Delivery checks](DELIVERY.md) verify installation, public trial replay where available and removal. A ZIP can be available for inspection even if adoption is undecided.

See [private research tools](RESEARCH.md) and [interruption recovery](RECOVERY.md) for workspace scope, external calls and persistence.
