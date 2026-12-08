# Pi as a CLI Meta-Harness

Pi can edit candidates for existing methods such as `meta_harness`. This does not
replace the method's proposal/selection rules or the independent evaluator. The
initial supported wire is Pi `openai-completions`, verified against the native CLI
interface in [Pi 1.6.0](https://github.com/earendil-works/pi/blob/v1.6.0/packages/coding-agent/docs/cli.md).
Install the CLI separately in a dedicated runtime directory; no install occurs in
the experiment. Use a private `HG_IMPROVER_CONFIG` registry, for example:

```json
{
  "default": "pi",
  "improvers": {
    "pi": {
      "name": "pi", "kind": "cli", "argv_style": "pi",
      "launcher": "/absolute/runtime/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
      "runtime": ["/absolute/runtime"], "interpreter": "node",
      "provider": "harnessgrad", "model": "your-model-id",
      "base_url": "https://your-provider.example/v1",
      "api_key_env": "HG_METHOD_API_KEY", "wire": "openai-completions"
    }
  }
}
```

Set only the declared credential in the launching environment; never place its
value in the registry. Select `--improver pi --improver-model your-model-id`.
The resolver records the CLI version and executable digest. The declared runtime
is exposed read-only in the existing method sandbox. The platform generates a
fresh `.pi-home/models.json` per invocation with an environment reference and sets
`PI_CODING_AGENT_DIR`; operator Pi/Codex configuration and authentication stores
are not copied. Explicit model and provider are passed to Pi. Ambient skills,
extensions, MCP, project context and session reuse are disabled. The existing
method supplies its evidence and rules directly in the prompt.

Pi runs the actual coding-agent tool loop. This integration makes no separate
HTTP readiness request; live execution is checked through the native turn. A
zero process exit is insufficient: the adapter requires matching provider/model,
a completed `agent_settled` event, no pending tools and a final assistant `stop`.
An API failure or incomplete turn is reported as failure, never as `no_change`.
The raw transcript remains archived; a validation failure records the actual
process exit separately from the effective failed outcome. Pi usage events stay
in the transcript. The editor counts final native assistant response observations,
including failed or length-limited responses, and keeps their native token counters.
Pi normalizes missing provider fields to zero and computes its total. The ledger
therefore marks that total as derived and zero cache presence as unknown; it does
not claim complete wire-level usage. Positive reported counters remain evidence.
Streaming snapshots and the repeated messages in `agent_end` do not add usage.
Missing, inconsistent, default all-zero, or interrupted usage remains unknown;
completed observations remain visible as lower bounds. Response observations are
not a measurement of hidden HTTP retries, and monetary cost is not inferred.

`HG_IMPROVER_ARGS` is refused for this entry to prevent a second model/provider
selection. The optional `--improver-effort` is forwarded as Pi `--thinking`.
Optional `model_options` describes the selected model in the generated Pi registry:

```json
{
  "reasoning": true,
  "maxTokens": 32768,
  "compat": {"thinkingFormat": "deepseek", "maxTokensField": "max_tokens"}
}
```

Use only metadata supported by the selected provider. The allowlist consists of
`reasoning`, `contextWindow`, `maxTokens`, `thinkingLevelMap`, and compatibility
fields `thinkingFormat`, `maxTokensField`, `supportsReasoningEffort`. Model ID,
provider, URL, credentials, and arbitrary sampling fields cannot be overridden
through this object. Pi's defaults apply to omitted fields. Options and the
effective `--improver-effort` are preserved in the public improver identity.

For a provider supporting the illustrated thinking format, `--improver-effort off`
requests disabled thinking; other providers require their documented mapping.
This does not change the solver model or its budgets. Model output capacity is
per response, not a hard experiment-wide token budget. A final `length` remains
an invalid proposal even if its usage is known. `--method-timeout` limits each
native method process; the native engine can retry a failed step, so this is not
a total deadline across retries.
