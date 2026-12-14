# Python helpers in project Skills

The main Pi session can include Python 3 source in a `propose_candidate` call. Use a helper for repeatable work such as validating records, parsing a file or computing a result. A text Skill remains sufficient for instructions that do not benefit from a program.

## Example proposal

```json
{
  "reason": "Sum arbitrary batches of integers with one repeatable calculation.",
  "author": [
    {
      "name": "batch-add",
      "description": "Sum a batch of signed decimal integers.",
      "body": "From the project root, run python3 .agents/skills/batch-add/scripts/add.py followed by one argument per integer. If no values are supplied, ask for the batch. On success return the printed total. On a nonzero exit, report invalid input and do not guess a total.",
      "summary": "Compute an integer total for a batch of any size that fits the command line.",
      "files": {
        "scripts/add.py": "import sys\nif not sys.argv[1:]:\n    sys.exit('missing values')\ntry:\n    print(sum(map(int, sys.argv[1:])))\nexcept ValueError:\n    sys.exit('invalid integer')\n"
      }
    }
  ]
}
```

The service creates `SKILL.md` from the submitted fields. Each optional `files` entry is a nonempty text file at a Skill-relative `scripts/*.py` path. Nested directories are allowed. The body must mention an entry script. Explain how to provide input, interpret output and handle errors. Prefer a direct `python3 .agents/skills/<name>/scripts/<file>.py` command and use a scratch input file for large data. Write for fresh inputs with the standard library. Keep credentials, host paths, network calls, subprocesses, example records and answers out of source.

## Revision and checks

- Use `retain` with the Skill name to keep all files unchanged. To revise a custom Skill, submit the same name and the complete replacement in `author`. Omitted files disappear. Remove stale instructions too. Omitting the whole Skill from a proposal drops it from that candidate. Earlier candidates retain their files.
- Select catalog packages by versioned `catalogIds` or retain them intact. Write additions as a separate Skill with a different name. The author field cannot supply catalog provenance, licenses, configuration files or arbitrary attachments.
- The [proposal parser](src/designer.ts) and [delivery checks](src/delivery.ts) reject invalid paths, collisions, malformed text and attempts to overwrite catalog Skills. Checks for sensitive content and literal copies of public examples catch some mistakes. Review source for hard-coded cases and unsafe behavior.
- The [compiler check](src/designer-scripts.ts) passes custom Python sources, including retained scripts, as data to a fixed checker in the [analysis sandbox](src/analysis-tool.ts). It compiles without executing the submitted programs. A syntax error identifies the file and line. If isolation fails, the script proposal fails. The checker shares the Linux, Python 3, Bubblewrap, libseccomp and `HG_PREVIEW_ANALYSIS_*` settings in [local setup](README.md#run-locally). A text-only proposal skips this check.

## Reading the evidence

A successful compile establishes syntax only. During a trial the answering agent can run the installed script inside its isolated workspace. A recorded command such as `python3 batch-add/scripts/add.py` with exit code zero establishes that invocation completed successfully. Generic command labels, a Skill read or an answer alone leave script use unconfirmed. Check the result against the expected output and test new inputs independently.

The selected candidate ZIP includes `skills/<name>/SKILL.md`, the script files and the component file list in `manifest.json`. Delivery verifies the archived bytes and checks Skill discovery in a clean project. Reinstallation does not run helpers. Review every file before installing or executing generated code elsewhere. The preview's sandbox does not travel with the ZIP.

To exercise the offline fixtures from a temporary directory outside the checkout, set `repo` to the checkout path and run `node --test "$repo"/customization/test/designer*.test.ts` with Node.js 26. Set `HG_CODEX_BIN` and `HG_CUSTOMIZATION_PI_BIN` for the native tests. The fixtures serve synthetic model responses on loopback.
