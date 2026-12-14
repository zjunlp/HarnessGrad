# Acceptance evidence

A user-specified check answers whether a version met that particular expectation. An independent check also needs a situation that was unavailable during customization and exercises a distinct business condition. The same pair of passing results can support different conclusions under these two policies.

Consider a public CSV row with code `001`, state `paid`, and expected action `ship`. Changing the code to `002` in the input and expected file still tests the same decision. Both examples can count toward specified acceptance. An independent assessment needs another situation, such as a refund taking priority over shipping if that rule appears in the source material.

In specified mode, a user-provided exact string or file comparison runs directly. The user has already supplied both the expected result and the rule. No model is asked to approve that pair. A public probe the agent writes still needs review. Semantic checks and claims of independent improvement still require evaluation.

## How checks are chosen

The service plans coverage in independent mode. It sends the goal, supporting material and public checks to a separate planning session. The plan cites exact excerpts of the goal or material and links them to public examples. The service rejects invented excerpts and invalid example numbers. A plan is an interpretation of the requirements and can omit a relevant condition. Review its excerpts against the original request.

If the user supplies private cases, the service checks those cases without adding generated ones. Otherwise the planner proposes scenarios based on untested branches, exceptions and important combinations. It may group requirements into one case or split them across cases. It can return no testable new scenario. Trial, specified and repair modes skip this planning call.

For generated checks, separate sessions author the input, derive the expectation and review its evidence, independence and actual coverage. The reviewer selects requirements by number. A planned link alone earns no coverage. Cases that fail review leave the corresponding requirement unverified or missing. An interrupted run resumes the stored plan and retains its checked cases. Returning to a previously evaluated candidate restores that candidate's plan.

## Reading the Console

Open **Requirement coverage** to see each source excerpt. Select a case number to inspect the corresponding comparison. The numbers follow the displayed case list, starting at 1. A single comparison can cover multiple requirements.

| Status | Interpretation |
| --- | --- |
| Related cases passed | All linked checks passed for the selected version. Some may be public trials or repeat cases. |
| Case failed | A linked case failed. Its overall verdict does not identify which part of a multi-requirement case caused the failure. |
| Unverified | A planned condition could not be confirmed, the plan was invalid, or a linked result was inconclusive. |
| Not tested | No check actually mapped to this requirement. |

The independent case label identifies fresh reviewed evidence. A recommendation in independent mode requires an observed improvement on a fresh check with confirmed component use. Missing or unverified requirements prevent automatic endorsement. Requirements covered only by existing cases remain visible as a limitation. A component comparison keeps the original checks and reports observed differences without recommending adoption.

## File checks and privacy

The service compares inputs and expected outputs for consistent value substitutions. It parses CSV records and compares tokens in other text formats without assuming a particular identifier or business field. This conservative filter may also exclude a real boundary case if its observable output stays identical or only echoes changed values. A separate semantic review handles remaining independent file checks. Explicit file acceptance still uses the user's files and comparison settings.

Automatic file tasks keep the original output evaluators. An input author receives prior input files and output names. A solver receives the new input, goal, material and requested output format. Binary content bypasses model-based case creation and review. The execution harness still receives the supplied inputs, and local file grading uses the specified comparison method.

The customization session receives only public examples and a fixed-category revision notice. Previously evaluated private cases become regression evidence after revision. The answer harness receives its task and the requested output paths without expected values. The downloadable summary uses aggregate coverage warnings. The plan, case mappings and private comparisons stay in the run record.
