# unreleased

## control API compatibility

`POST /api/continuations/v1/escalate` (`continuation_escalate`) now requires a JSON `question` for each fresh operation. CLI callers must supply `--question "<choice>"`. Ask a question the human can answer using the decision's actions. Use visible, single-line text of at most 280 Unicode code points, without control characters or explicit bidi controls.

When retrying a request with a retained receipt, reuse the original `opId` (CLI: `--op-id`). It replays the original result even if the request predates `question`. Existing records and decisions do not require migration.
