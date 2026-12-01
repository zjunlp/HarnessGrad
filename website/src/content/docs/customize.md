---
title: Customize a harness
description: Build a harness on domain tasks, give people a way to use it, and learn from their feedback.
---

## Build and validate on domain tasks

If a benchmark provides only a test set, reserve it for the final evaluation. Write separate development questions from domain sources and define what counts as a correct answer. Use training questions to diagnose failures and independent validation questions to select a candidate.

Start from a base harness. Choose compatible components from the [plugin library](https://github.com/zjunlp/HarnessGrad/blob/main/docs/harness-plugins.md) and edit the candidate's source files when a task calls for different tools, instructions or control flow. The [domain customization guide](https://github.com/zjunlp/HarnessGrad/blob/main/docs/domain-customization.md) shows how to run this loop.

### Try it locally

Run these commands from the HarnessGrad checkout.

~~~bash
python -m pip install .
harnessgrad customize --help
~~~

To draft or import task bundles, start the Console with an existing run directory and open the customization workspace. The Harness editor can also open an existing candidate. For an edit based on specific feedback, select the relevant files, generate a proposal, inspect the diff and test the candidate on development tasks. See the [Workbench guide](https://github.com/zjunlp/HarnessGrad/blob/main/console/WORKBENCH.md) and the [proposal guide](https://github.com/zjunlp/HarnessGrad/blob/main/docs/customization.md).

## Give people a way to use the harness

Choose a domain capability people can try for themselves. Give it an interface that accepts a realistic question and shows the answer alongside the evidence needed to judge it. For example, Ocean Harness lets a reader ask an ocean science question and follow the citations in its answer. PenguinHarness offers another reference for presenting an agent to users. [Ocean Harness demo](https://github.com/zjunlp/HarnessGrad#customize-harness) · [PenguinHarness](https://github.com/Prism-Shadow/penguin-harness)

## Test-time evolving

Once people use the harness, a correction in a session can reveal an instruction or skill that needs to change. The Xiao Lü walkthrough shows how to select that feedback and review a proposed edit in the local personal workspace. [Open the test-time evolving guide](test-time-evolving/)
