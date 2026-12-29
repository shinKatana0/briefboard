# Managed run provider attribution

Insights records each managed briefing, worker and reviewer launch. A review
uses the board's orchestrator/review command. Its exit remains an execution
result. Review decisions, requests for rework, human actions and delivery
remain separate task observations.

## Opt-in launch declarations

Set `BRIEFBOARD_INSIGHTS_ATTRIBUTION` to a JSON array before starting an
enrolled board. For PowerShell, an example is:

```powershell
$env:BRIEFBOARD_INSIGHTS_ATTRIBUTION = @'
[
  {"profile":"default-worker","role":"worker","harness":"codex","provider":"openai","model":"gpt-5.4"},
  {"profile":"default-worker","role":"reviewer","harness":"claude-code","provider":"anthropic","model":"claude-sonnet-4-6"},
  {"profile":"kimi-worker","role":"worker","harness":"kimi-cli","provider":"moonshot","model":"kimi-k2.5"},
  {"profile":"kimi-review","role":"reviewer","harness":"claude-code","provider":"moonshot","model":"kimi-k2.5"}
]
'@
```

Match the existing managed launch configuration. Entries describe the
effective profile after the board resolves its normal profile default. Set
`"profile":""` for a runner with no profiles. Role and profile must both match.
If a task's worker and reviewer share a profile but use different backends,
declare both roles. The JSON does not change commands or scheduling.

The harness values are `codex`, `claude-code`, `kimi-cli` and `custom`. The
provider values are `openai`, `anthropic`, `moonshot`, `openai-compatible`,
`local` and `custom`. A `custom:short-name` identifier distinguishes owner-declared
custom backends and is aliased in redacted exports. Harness and provider are
independent. `model` is an optional exact,
bounded model identifier. Use the configured identifier, including a qualified
identifier such as `provider/model-name` where appropriate. Identifiers may
have ASCII letters, digits, dots, underscores and hyphens, with at most one
qualified separator (`/` or `:`). Credential-like prefixes are rejected in
both components.
Use only model identifiers in this field.

The declaration is an owner-provided label. Missing, invalid and duplicate
role/profile declarations leave the corresponding metadata unknown. The
collector copies the bounded declared fields. It retains neither profile names
nor command, raw output, endpoint, environment or credential fields. Redacted
JSON replaces model identifiers and project, task and run IDs with export-local
aliases. The owner-local report retains the safe configured model identifiers.

## Reported usage and cost

When the existing `BRIEFBOARD_TOKENS_RE` and `BRIEFBOARD_TOKENS_MODE` are
configured to count **total** tokens for a specific role/profile, add
`"usage":"declared-total-tokens"` to that declaration. Insights reuses the
existing session counter after the output closes, without reading it again.
It retains a complete bounded integer measurement and the
`configured-session-counter` provenance. Missing, partial and out-of-range
measurements remain unknown. The count is derived from the owner-configured
counter. It is not a provider-authenticated usage receipt. Splits into cached,
input, reasoning and output tokens are unavailable from this counter.
Actual and estimated costs remain separate in Insights. The managed runner
does not produce either cost from token counts.

## Denominators and compatibility

The owner-local Insights report and the redacted JSON contain attempt totals
and separate distributions by harness, provider, model, role and task type,
both across the portfolio and for each project. Each bucket includes counts,
measured duration samples and total-token samples. An attempt is included once
when its start or terminal event is in the report period. Duration requires a
paired start and terminal with the terminal in the period, and measures the
whole attempt using the runner's existing start and terminal timestamps. That
interval can include launch preparation. A valid token report must match
the observed terminal time and the same task, run and project.

The original `run_started` and terminal payloads stay intact. The managed
launch fact joins on project, task, run and matching launch time. Legacy and
imported records keep their existing run identity. They count once, with
unknown harness, provider or model when the separate launch fact is absent.
An ambiguous lifecycle is reported as ambiguous. Conflicting launch metadata
stays unknown. The report does not assign credit for completed work, a review
verdict, a human decision or delivery to one provider in a mixed-provider task.
The CSV continues to provide the existing task and timing summary.

Validation launches local Node fixtures under synthetic declarations for each
harness/provider pairing. It proves the managed recorder, attribution,
aggregation and export behavior. Real provider execution, model selection,
token formatting and billing require separate provider-specific evidence.
