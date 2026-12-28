# unreleased

## projects are the default home

The Inbox now opens on [Projects](../first-session.md#projects-and-all-sessions): one place for each folder, with its requests, work, results, terminals and Plan. The previous dashboard is unchanged under **All sessions**, and Wolfpack remembers that choice on each device. No API or stored session data changes.

## control API compatibility

`POST /api/continuations/v1/escalate` (`continuation_escalate`) now requires a JSON `question` for each fresh operation. CLI callers must supply `--question "<choice>"`. Ask a question the human can answer using the decision's actions. Use visible, single-line text of at most 280 Unicode code points, without control characters or explicit bidi controls.

When retrying a request with a retained receipt, reuse the original `opId` (CLI: `--op-id`). It replays the original result even if the request predates `question`. Existing records and decisions do not require migration.

`escalate` accepts optional `choices` for `owner_request`, and `decide` accepts `action: "answer"` with `choiceId`. A question with `choices` accepts only `answer` or `abandon`, so older clients cannot resume or approve it. Questions without `choices` are unchanged. An answer does not retry a failed step. Before you roll a server back to a version without `answer`, note that it rejects a Plan that contains an answered choice as invalid and quarantines it.

`POST /api/agent-runtime-state/ack` accepts optional `keep`, and `GET /api/continuations/v1/artifact` returns a verified text report. Both are additive. See [Inbox review](../control-api-schema.md#inbox-review).
