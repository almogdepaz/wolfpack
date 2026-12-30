# control api schema

Wolfpack's public HTTP control API and `/ws/pty` control-message runtime behavior is owned by the server routes and WebSocket handlers. `src/control-api/schema.ts` owns the generated client-facing schema artifact.

Generated artifact:

- `docs/generated/control-api.schema.json`

Regenerate after contract changes:

```sh
bun run gen:schema
```

The generated schema is a client integration contract. Runtime routes remain authoritative for validation and behavior. The schema must not replace the existing server trust boundaries:

- project, session, branch, command, and plan validation stays in `src/validation.ts` and route-specific checks.
- named-project containment and explicit-directory canonicalization stay in `src/server/validate-project-dir.ts`; selector exclusivity stays in `src/server/project-selection.ts`.
- broker JSON/RPC wire compatibility stays covered by broker protocol/codec tests.

Compatibility rules:

- Additive changes are allowed for new optional fields, new stable operations, and new server-to-client event types.
- Breaking changes include removing or renaming stable fields/routes/messages, making optional fields required, changing auth expectations, or tightening stable enum/pattern constraints.
- Breaking changes need release notes that name the changed operation/message and migration path.

## session creation

`POST /api/create` returns the created session's `sessionId` alongside `session` (its display name). Older machines may omit the ID. Do not recover it from a later name match: a replacement can reuse the name.

## Inbox review

Send each request to the owning machine. All of them use the normal API authentication policy.

- `GET /api/continuations/v1/artifact` takes `id`, `owner` (session UUID), `revision`, `itemId`, `status` and `digest` as query fields. For a report in an open item conflict, also supply `decisionId` and the zero-based `reportIndex`. The server uses the recorded outcome, never a client path. It rechecks project access and the SHA-256 digest while reading. Success returns uncached `text/plain; charset=utf-8` (maximum 256 KiB), not JSON. A failure does not return file contents, paths or a replacement Plan.
- `POST /api/agent-runtime-state/ack` without `keep` still acknowledges an update. With `keep: true` or `keep: false`, it saves or removes only an already acknowledged update for the exact broker session UUID and `transitionSequence`. This does not acknowledge or resolve anything. `runtimeState.laterSequence` identifies the saved transition and disappears on removal or a new transition.
- `POST /api/continuations/v1/escalate` with reason `owner_request` accepts optional `choices`: 2 to 6 objects with `id`, `label` (at most 80 characters) and optional `detail` (at most 160).
- `POST /api/continuations/v1/decide` on a question with `choices` accepts only `action: "answer"` or `action: "abandon"`. Without `choices`, `owner_request` keeps `resume`, `approve` and `abandon`.
- `answer` requires `choiceId` and `expectRevision`, and refuses `stepId`, `newSessionId` and `reportIndex`. It records the choice in `resolution.choiceId` and makes no approval, step or Plan state change. A stale revision fails with HTTP 409, and so does an `opId` reused for a different request.
- An answer never releases a failed `rerun: safe` step that its question covered. Each such step keeps an open `no_progress_after_wake` blocker, also after pause and resume. Only `retry`, `skip` or ending the Plan clears it. If the Plan has no room for these blockers, the answer fails with HTTP 409 and the question stays open.
- The owner summary in session lists can include `request: { decisionId, reason, text, openedAt }` for the most urgent open decision. It belongs to the first record with an `openDecisions` count above zero. Before you offer a decision under this text, check that the record you read still has this `decisionId` open.

## child harness selection

`POST /api/session-open` (`openSession`) accepts optional `harness: "pi" | "claude" | "codex" | "gemini" | "cursor"`. Omission inherits the parent's harness; `shell` is not accepted for children. The parent must still use a supported agent harness. Child selection preserves parent ID/name lineage, naming, and notification behavior; success `harness` reports the child's harness.

`model` and `taskWorker` require a Pi or Claude child; the parent harness does not matter. `taskWorkerPolicy` requires a Pi child. An explicit child of another harness with one of these options is rejected before creation. A task-worker `taskWorkerDryRun` returns `TaskWorkerPolicyDryRunResponse` for Pi and `ClaudeTaskWorkerDryRunResponse` (executable, channel, optional model) for Claude, and creates nothing. Invalid child harnesses return HTTP 400 `INVALID_REQUEST`. Runtime routes enforce these child-option requirements, including when the harness is inherited from parent identity.

## tailnet discovery compatibility

`GET /api/tailnet/v1/candidates` is the canonical typed Tailnet candidate operation. It returns bounded local Tailscale-status facts only; clients probe candidate origins directly. The server never probes or proxies peer endpoints.

`GET /api/discover` remains the legacy `discoverPeers` operation for existing browser clients. Its `{ peers, error? }` envelope contains only candidates whose local `online` fact is `true`, mapped to `{ hostname, url, name }`. It sends `Deprecation: true` and a `Link` successor-version header for `/api/tailnet/v1/candidates`. Both routes preserve the same non-sensitive error when local Tailscale status is malformed or unavailable.

Schema compatibility checks live in `tests/unit/control-api-schema.test.ts`; representative runtime response checks live in integration tests.

## pi tasks relay (volatile-v1 wire, independent server storage)

the durable task API (`/api/tasks/v1/*`) and the content-blind task relay remain separate contracts. endpoint-owned lifecycle, model incorporation and parent ACKs belong to wolfpack-tasks, not the relay.

native SQLite is the default server storage; `WOLFPACK_TASK_RELAY_STORAGE=memory` explicitly selects weaker memory-only storage. both use the existing `volatile-v1` wire interface without endpoint durability negotiation:

- `GET /api/task-relay/profile` returns `{ ok, profile: "volatile-v1", epoch, endpointPath: "/api/task-relay/volatile-v1", federation: "trusted-tailnet-v1" }`. the epoch identifies the store, not worker readiness or endpoint durability.
- `POST /api/task-relay/volatile-v1` accepts `VolatileRequest`. `connect` accepts the baseline caller selector, generation, supported protocols and optional lease/epoch. fresh broker inspection resolves the canonical UUID; the receipt retains `endpoint` and `leaseExpiresAt`.
- later commands carry `profile`, `epoch`, `callerSession`, `endpoint` plus `resolve`, `send`, `receive`, individual `acknowledge`, `disconnect` or `health`.
- A `send` or peer envelope whose payload `kind` is `wolfpack.child_event/v1` fails `SOURCE_MISMATCH`: only the server sends that kind, and only to endpoints whose `protocolVersions` include the capability marker `1001` (see [delivery to the parent agent](session-control.md#delivery-to-the-parent-agent)).
- `/resolve-peer` qualifies an endpoint only through host-verified current Tailnet topology. `/peer` is trusted relay ingress, not an endpoint route. immutable aliases bind both persisted epochs.
- wrong/retired profiles, including the removed WIP `restart-safe-v1` profile, are not negotiated or advertised.

results remain `{ ok, profile, epoch, value }` or `{ ok: false, profile, epoch?, error: { code, message, retryable, mayHaveBeenDelivered?, retryAfterMs?, ownerFatal? } }`. see the generated schema and `src/task-relay/volatile-protocol.ts` for exact shapes.

the first live registration owns each session. a different fresh generation receives retryable `SESSION_ALREADY_REGISTERED` and the remaining lease as `retryAfterMs`; disconnect or lease expiry permits replacement. same-generation renewal remains unchanged. replacement discards unread incoming mail and pending peer forwarding from the old lifetime, but preserves outgoing local mail and terminal receipts. expired registrations with references may also retire after fresh broker death/absence proof; retained references keep their bounded charges. see the recovery contract for explicit loss and retry outcomes.

server SQLite recovery preserves accepted mail, receipts, registrations, forwarding state and the store epoch in a private versioned SQLite journal. session-name reuse cannot access a different canonical UUID's endpoint. live plugins keep semantic state and outbox in RAM; plugin-process recovery is excluded. commits precede acceptance and external forwarding. a failed worker is replaced only after confirmed termination; the caller retries the same recorded protocol identity, not task execution. unresolved outcomes remain explicit. the [storage and recovery contract](task-recovery.md) defines private permissions, bounded retention, corruption/version refusal, compatibility and verification limits.

session reads continue to isolate optional relay metadata from broker truth. `taskRelay: { status: "unavailable", recovery }` omits endpoint/transport metadata without declaring a live broker session dead. missing registration alone is not degradation, and liveness is not model readiness. see [relay degradation and recovery](session-control.md#relay-degradation-and-recovery).

the existing optional global JWT and trusted local/Tailnet boundary remain unchanged. exact UUID ownership checks are not new per-session credentials or signed principals. canonical TLS, topology and both epochs still gate federation. do not expose owner APIs through Funnel or untrusted proxies.

no legacy store or API is migrated. `/api/task-relay/v2/*` remains absent. baseline RAM clients can use the new server without upgrading; new clients retain old servers' weaker restart-loss behavior. source tests do not establish installed or deployed behavior.
