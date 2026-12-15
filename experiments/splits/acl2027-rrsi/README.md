# RRSI cohorts for DGM with Codex 0.177.3

Each domain starts from the same frozen Codex harness. DGM selects candidates on the evolution cohort only. There is no validation pool. Keep the held-out and transfer tasks sealed until selection is complete. Compare the same frozen checkpoint with round zero. Record the chosen round before opening evaluation results.

| Domain | Evolution per round | Held out | Transfer |
| --- | --- | --- | --- |
| Coding | Terminal-Bench 2.1, 89 tasks × 2 | None | SWE-bench Verified, 500 |
| Professional work | Harvey LAB, 120 tasks × 2 | Harvey LAB, 40 | JobBench main, 65 · GDPval, 185 · APEX-Agents, 480 |
| Engineering | EngDesign-Open, 61 tasks × 4 | None | Frontier-Eng v1, 47 |

[The RRSI study](https://arxiv.org/pdf/2609.24972) supplies the protocol and the [pinned implementation](https://github.com/google-research/rrsi/tree/be50316e1db05914068a973f322770ef08ed7ba1) supplies the source lists. The **JobBench** collection is a local choice. **GDPval** includes rows with expert deliverables. Both sets match the expected counts but the paper does not confirm their individual IDs. The registry's official split selects the entire local transfer pool. This does not imply an official leaderboard result.

## Prepare the workspace

Run these commands from the HarnessGrad root. The sibling directories `datasets/`, `reference/` and `runtimes/` hold private inputs, pinned checkouts and environments. Keep them outside Git. Install the project with the `rrsi` extra in the sibling virtual environment. Use an HF account with approved APEX access. The existing Terminal-Bench and JobBench adapters require the pinned 2.1 checkout and rendered main collection described in [rosters.json](rosters.json).

```bash
../.venv/bin/python experiments/splits/acl2027-rrsi/prepare.py --fetch
../.venv/bin/python experiments/splits/acl2027-rrsi/prepare.py
```

The first command provisions the six additions and builds the open engineering cohort. It refuses to switch an existing Git checkout. The second command is offline. It validates all nine ID digests, training and evaluation sides, trials, public setup files and private verifier inputs. The standard downloads inventory covers source archives and metadata. The preparation command handles sparse checkouts, gated attachments and generated inputs. The Harbor checkout uses only `datasets/swebench-verified` from the pinned source and a copy of the Verified test parquet under `data/`.

## Run the study

The [launcher](../../acl2027-codex.sh) checks the external solver and editor binary against version 0.177.3 and a fixed digest. It expects the sibling Codex harness, binary, editor home and improver registry. Set HG_AGENT_BASE_URL, HG_AGENT_API_KEY, HG_IMPROVER_MODEL, HG_METHOD_BASE_URL and HG_METHOD_API_KEY outside Git. The default actor model is Qwen3.5-9B. Set HG_AGENT_MODEL to override it. Harvey and GDPval also require HG_JUDGE_BASE_URL and any independent judge credentials. Use a deployment authorized for the data.

```bash
experiments/acl2027-codex.sh tb21 check
experiments/acl2027-codex.sh harvey check
experiments/acl2027-codex.sh engdesign check
```

Replace `check` with `run` for a real experiment. The three training presets default to 20 rounds, four jobs and seed 42. Evaluation modes are `eval-swe`, `eval-harvey`, `eval-jobbench`, `eval-gdpval`, `eval-apex` and `eval-frontier`. They default to the matching training run at round 20, one job and one trial. Change `from_round` to the selected round and use distinct run IDs for baseline and selected runs. These are local experiment defaults. The standalone non-Codex Terminal-Bench preset is retained for compatibility and never selected by this launcher.

## Scoring and admission

- [Harvey LAB](../../../data/datasets/harvey_lab/README.md) uses the pinned reader and criterion prompt. Filenames match exactly. The platform averages per-task fractions. Run `python experiments/splits/acl2027-rrsi/harvey_score.py CURVE.jsonl train` or use `eval` for pooled criterion credit. Only complete cohorts qualify.
- [EngDesign](../../../data/datasets/engdesign/README.md) requires the RRSI verifier requirements, Icarus Verilog, FFmpeg and Octave with control support. The submitted Python file contains literal data. [Frontier-Eng](../../../data/datasets/frontier_eng/README.md) uses the task-specific environments, inputs and commands. Audit candidate execution isolation before production. The published v1 podium omits PyMOTOSIMPCompliance. Do not report a 47-task result with an invented threshold or a reduced denominator.
- [SWE-bench Verified](../../../data/datasets/swe_bench_verified/README.md) needs per-task Harbor images. Build an individual image with `prepare.py --build-swe TASK_ID` and verify offline parser dependencies. [JobBench](../../../data/datasets/jobbench/README.md) requires its existing native runtime manifest, actor, replay and verifier images, and independent judge.
- [GDPval](../../../data/datasets/gdpval/README.md) is a separate text comparison metric. Unsupported binary documents and incomplete judgments are unmeasured. [APEX-Agents](../../../data/datasets/apex_agents/README.md) is evaluation-only. The relay needs an isolated Docker host, a trusted image ID and independent grading credentials. It submits the final answer and world snapshot to the upstream grader. It does not reconstruct internal model reasoning.
- Offline checks establish data and protocol coverage. They do not validate deployment permissions, model access, simulator behavior or official scores.
