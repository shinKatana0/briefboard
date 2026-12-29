# Insights metrics and export dictionary

Insights uses the explicitly supplied, retained observation set. Counts are counts of recorded events or entities. A count of zero says no qualifying observation was seen in that set. Rates and duration samples may be unknown. A rate reports `numerator`, `denominator` and `value` between 0 and 1 for proportions, or above 1 for observations per task. An empty denominator leaves `value` null. The size of the original event population is generally unavailable, so observation completeness remains null.

## Population and reporting period

The reporting window includes the start and excludes the end. Times use UTC. An unbounded endpoint is null. Every included event needs a valid UTC occurrence and observation timestamp, supported type and schema, stable project identity, event ID and live or historical provenance. Duplicate project/event IDs are counted once. Invalid timestamps, invalid records, unsupported events and duplicates are reported separately. Summary scope includes only supplied records. Limits or retention reported by the store still apply.

Tasks group by project ID and task ID. Runs group by project ID and run ID. Project ID comes from enrollment. Aliases and worktree handling belong to enrollment and ingestion. Shared task IDs across different projects do not collide. A stored task snapshot contributes to coverage. It cannot supply a creation, execution, completion, review or integration transition by itself.

Prior supplied events can anchor durations whose terminal observation is in the requested window. The observation count, project count, task count, provenance counts, and earliest and latest timestamps cover the selected period. Unassociated task observations are reported separately. The reporter accepts at most 100,000 supplied events and refuses larger inputs explicitly.

## Delivery and quality

| Output | Definition and required observations |
| --- | --- |
| Created, completed, integrated, cancelled, blocked and reopened | Distinct project/task identities with the corresponding event in the window. Integration is unknown without an explicit `integration_completed` event. Accepted tasks checked for branch reachability are a separate observation count. This check also succeeds on an unchanged branch tip. |
| Daily, weekly and monthly completions | Distinct tasks with a completion in each observed UTC calendar period. Weeks start Monday. Empty periods are omitted. A task can appear in more than one period after a recorded reopening. |
| Lead and cycle time | Time from the first supplied creation for lead time or the first explicit execution start or managed worker run start for cycle time, through the task's first completion in the window. The start may precede the window. A generic ledger status change cannot establish execution. A missing start leaves the task out of the duration sample. Eligible count includes every counted completion. |
| Median, p90 and p95 | The median averages the middle two duration observations for an even sample. Percentiles use nearest rank. The report gives the paired sample size and eligible count. |
| Reopened completion rate | Tasks with a recorded reopening after their first completion in the window divided by tasks with a recorded completion in that window. |
| Runs per completed task | Distinct run starts at or before the selected completion, divided by completed tasks with at least one recorded run start and a run ID. It is a measure of observed coverage, with review runs included. |
| Review acceptance | First supplied verdict for each task, restricted to first verdicts in the window. Positive verdicts require `review_passed`. The displayed rate stays unknown if the window contains no explicit passing verdict because some producers only record changes-required outcomes. The count of sampled first verdicts remains visible. |
| Review wait | Time from request to verdict when the supplied task history contains exactly one pending request before that verdict. Multiple pending requests make the pair ambiguous. |
| Review changes and rework | Recorded changes-required verdicts divided by all supplied verdicts in the window. Each recorded changes-required verdict also contributes one observed correction cycle. |
| Recorded reviews per completed task | Verdicts in the window for tasks completed in the same window divided by the count of those completed tasks. |
| Validation failure rate | Failed verdicts divided by validations with an explicit recognized terminal verdict in the window. A log or process exit cannot stand in for the verdict. |

These samples are limited to observed evidence. First-review acceptance for the entire portfolio, integration success rate and full attempt counts need additional independently verifiable outcome coverage. Use the sample counts when comparing projects or periods.

## Effort, resources and human involvement

Run outcomes count identified runs with one recognized terminal fact in the window. Run starts count separately. Equivalent observations of the same run phase count once for these calculations and for run signals. Equivalence requires the same event type, occurrence time, task and typed payload. The source observations remain available in the timeline and JSON export. Conflicting start or terminal facts for one run make it ambiguous and exclude it from outcomes and effort. A terminal without a matching start still contributes an outcome and is reported as unpaired. Timeout rate divides timeouts by identified and unambiguous terminal outcomes. A missing run ID excludes an observation from these run-level metrics.

Effort adds the durations of paired runs whose terminal events occur in the window, clipping the start at the window boundary. Active wall time is the union of those intervals. Overlapping work by agents is visible in effort and counted once in wall time. Reviewer and worker effort use recorded run kinds. The ratio requires observed reviewer effort and positive observed worker effort. Effort without observed completion includes paired, task-associated runs where the supplied task history has no completion by the end of the window.

Recorded human interventions count input receipts, approval grants and denials, and explicit manual interventions. An input or approval request is counted separately. Interventions per completed task use only interventions associated with tasks with a completion in the same window. Full intervention coverage and completions without intervention remain unknown. Calendar waiting for humans requires additional paired records.

A project's latest storage observation, if present in the window, reports recorded logical bytes and completeness. The portfolio provides a single latest value only for a single observed project. Different project scopes and scan times cannot establish a portfolio byte total.

## Tokens and cost

Token totals are separate sums of supplied input, cached input, output, reasoning and total fields. Each sum has its own observation count. The reporter never derives a provider's total by adding other fields. Providers and adapters must submit per-run final readings or separate nonoverlapping usage records. Canonical source record IDs collapse equivalent reports and conflicting reports of the same source record are excluded and counted. A missing count leaves the corresponding value null.

Costs aggregate integer millionths of the currency unit by currency and recorded economic kind. Actual reported cost, API-equivalent estimates and subscription allocations are separate groups. A supplied API-equivalent estimate requires an owner-configured pricing source and effective UTC date. The reporter calculates no model prices. No cost is derived from a subscription session or unknown token usage.

## Deterministic signals

Signals display recorded evidence for investigation. Default triggers are three changes-required verdicts, two timeouts, four run starts without recorded integration in the report window, or three recorded human interventions, per task. A threshold of zero disables one rule. Every signal carries the threshold, sample count, up to ten supporting observation and run references, and an investigation direction. The report returns at most 100 signals. Signals have no effect on lifecycle operations.

## Export

JSON export format `briefboard-insights-redacted` version 1 carries the reporting period, coverage, portfolio/project aggregates, bounded signals, and typed observations. The export maps project, task, event, run and model identifiers to aliases local to that export. Source-record and actor identities are excluded. The observation field `source` identifies live or historical provenance. Payload fields are allowlisted by event type. Paths, credentials, prompts, code and free-form messages never enter these exports.

CSV version 1 is an aggregate report with one portfolio row and one row per observed project. It contains the selected time window, counts, coverage, cycle time, review samples, effort and token availability. Unknown numeric cells are blank. Headers name numerators and sample sizes explicitly. Strings are quoted and spreadsheet formula initiators are escaped. CSV project aliases are local to that file.

Both formats support a project-filtered export with the same data minimization. Dates, activity patterns, thresholds and metrics can still be identifying in context. Review the file before sharing it.
