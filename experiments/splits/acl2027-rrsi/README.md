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

The prepared workspace has [run.sh](../../acl2027-run.sh) and a private `api.env` in the parent of HarnessGrad. From the repository root, create them only if missing.

```bash
test -e ../api.env || install -m 600 experiments/acl2027-api.env.example ../api.env
test -e ../run.sh || ln -s HarnessGrad/experiments/acl2027-run.sh ../run.sh
cd ..
./run.sh doctor
```

Edit `api.env` as a regular file with mode 600. Nonempty file values take precedence over environment variables. Use one literal assignment per line. The launcher never executes this file. Set `HG_AGENT_BASE_URL`, `HG_AGENT_API_KEY`, `HG_AGENT_MODEL` and `HG_IMPROVER_MODEL`. Both Codex roles need streaming Responses and tool support. Set `HG_METHOD_BASE_URL` and `HG_METHOD_API_KEY` together for a separate editor connection. Harvey also needs an independent Chat Completions endpoint in `HG_JUDGE_BASE_URL`, its `HG_JUDGE_MODEL` and any required `HG_JUDGE_API_KEY`. Only use endpoints authorized to receive the study data.

```bash
./run.sh check
./run.sh run
```

The second command spends model budget. It checks all three configurations before starting them in sequence. The solver and editor use Codex 0.177.3 with a fixed digest. A mounted Python 3.12 runs the adapter on older task images. Each domain gets round zero and up to 20 candidate evaluations with four jobs and seed 42. Full coverage is 13,902 task trials before retries, editing or judging. Use `./run.sh run tb21`, `harvey` or `engdesign` for a single cohort. Use `./run.sh resume` after interruption. Completed cohorts are skipped. Check local receipts under `HarnessGrad/runs/`. No held-out evaluation starts automatically.

Prepare transfer images as needed. The cache commands use Docker and network access. They stop new downloads below 200 GiB free on the Docker volume.

```bash
./run.sh prepare eval-swe
./run.sh prepare eval-jobbench
./run.sh prepare eval-apex
```

After freezing the checkpoint, use `./run.sh check eval-harvey --round 0`, then `./run.sh run eval-harvey --round 0` and the same command with the selected round. The six evaluation targets are `eval-swe`, `eval-harvey`, `eval-jobbench`, `eval-gdpval`, `eval-apex` and `eval-frontier`. They default to round 20, one job and one trial. For SWE, GDPval and Frontier, incomplete inputs block full evaluation. Explicit `--available-only` diagnostics use separate run IDs and write selection manifests in `logs/`. Never pool these with full-cohort results. Doctor reports input coverage only. Missing model capabilities, hardware or grader dependencies can still invalidate a run.

## Runtime details

The host exchanges the configured actor credential for a per-task credential and forwards Responses traffic over a private Unix socket. Both files and Docker actors keep their original network policy. The host needs direct access to the configured upstream. The solver and editor share the API connection only if you leave the separate editor fields blank.

Run `./run.sh prepare tb21` to rebuild the cached verifier bundles. The study stages uv 0.9.5 and a standalone Python 3.11, 3.12 or 3.13 after actor exit. The wrapper serves only the pinned uv installer request from the local cache. The original test files, dependency arguments and scoring logic stay in place. Other apt, pip, Git and uv package downloads still need outbound connectivity in the verifier. A missing CTRF report is unmeasured.

## Scoring and admission

- [Harvey LAB](../../../data/datasets/harvey_lab/README.md) uses the pinned reader and criterion prompt. Filenames match exactly. The platform averages per-task fractions. Run `python experiments/splits/acl2027-rrsi/harvey_score.py CURVE.jsonl train` or use `eval` for pooled criterion credit. Only complete cohorts qualify.
- [EngDesign](../../../data/datasets/engdesign/README.md) requires the RRSI verifier requirements, Icarus Verilog, FFmpeg and Octave with control support. The submitted Python file contains literal data. [Frontier-Eng](../../../data/datasets/frontier_eng/README.md) uses the task-specific environments, inputs and commands. Audit candidate execution isolation before production. The published v1 podium omits PyMOTOSIMPCompliance. Do not report a 47-task result with an invented threshold or a reduced denominator.
- [SWE-bench Verified](../../../data/datasets/swe_bench_verified/README.md) uses the pinned Harbor tests and parser on locally tagged SWE images. The private parser bundle replaces online uv installation. [JobBench](../../../data/datasets/jobbench/README.md) requires its existing native runtime manifest, actor, replay and verifier images, and independent loopback judge. Set the three HG_JUDGE_HARBOR variables. Selecting JobBench explicitly enables its native public research profile and binds the images to that judge.
- [GDPval](../../../data/datasets/gdpval/README.md) is a local document preview comparison metric. Three upstream ZIPs cannot be graded by this variant. Unsupported binary documents and incomplete judgments are unmeasured. [APEX-Agents](../../../data/datasets/apex_agents/README.md) is evaluation-only. The relay needs an isolated Docker host, a trusted image ID and independent grading credentials. It submits the final answer and world snapshot to the upstream grader. It does not reconstruct internal model reasoning.
- Offline checks establish data and protocol coverage. They do not validate deployment permissions, model access, simulator behavior or official scores.
