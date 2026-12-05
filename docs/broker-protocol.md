# Wolfpack broker protocol (v2)

The Rust broker daemon owns every PTY/session in Wolfpack. Wolfpack's Bun
server is a client of the broker and never owns terminal child processes.
This document is the authoritative wire-level contract for that client/broker
boundary.

The contract has two strictly separate planes carried over a single transport:

- **Control plane** — JSON-encoded request/response and async event frames.
- **Live-output plane** — binary output and stdin frames carrying raw PTY bytes
  with no JSON envelope.

Control messages and stdin bytes share the transport but never share a frame.

---

## Transport

- One Unix domain socket per host (default: `$XDG_RUNTIME_DIR/wolfpack-broker.sock`,
  fall back to `~/.wolfpack/broker.sock`).
- Wolfpack multiplexes sessions on one persistent primary connection. Only
  the verified primary establishes service readiness, sends mutations, and
  publishes canonical lifecycle events.
- Each connection has its own output subscriptions. Readers share a stream
  when it can deliver their exact bytes. For an incompatible output cut,
  Wolfpack can open up to four additional connections per primary (including
  handshakes in progress). Each verifies compatibility independently, serves
  output for one session ID, and closes on final release or failure. At
  capacity, the new acquisition fails without replacing an existing reader.
- The broker does not perform authentication on the socket — the socket's
  filesystem permissions (0600 + per-user runtime dir) are the auth boundary.
- A custom/existing socket parent must be euid-owned and not group- or
  other-writable; its permissions are preserved, while missing parents are
  created private (0700).

The transport is byte-oriented. The protocol layer on top is framed.

---

## Frame format

Every frame on the wire has a 5-byte header:

```
+--------+-------------------+-------------------------+
| 1 byte | 4 bytes (BE u32)  | N bytes payload         |
| kind   | payload length    | (kind-dependent)        |
+--------+-------------------+-------------------------+
```

- `kind`: frame kind discriminator (see table below).
- `payload length`: number of payload bytes that follow, big-endian unsigned 32.
- A receiver MUST reject any frame whose declared payload length exceeds
  its kind's ceiling; the daemon treats an overrun as connection-fatal. This
  caps a misbehaving peer's blast radius. `broker/src/codec.rs` is
  authoritative and `src/broker/codec.ts` mirrors it:

  | Kind               | Ceiling                         |
  |--------------------|---------------------------------|
  | `control_request`  | 1 MiB                           |
  | `control_response` | 16 MiB (`MAX_FRAME_PAYLOAD`)    |
  | `output_binary`    | 1 MiB                           |
  | `input_binary`     | 256 KiB (16-byte UUID included) |
  | `event`            | 256 KiB                         |

  Senders MUST NOT emit an oversize frame. The TS client splits input into
  ordered `input_binary` frames within the ceiling and rejects an oversize
  control request locally without sending it. A response whose JSON exceeds
  16 MiB (for example an unbounded heavy snapshot) is not supported: the
  daemon cannot encode it and closes that connection. The earlier 64 MiB
  TS-only allowance was never accepted by the daemon.

### Frame kinds

| Kind | Name              | Direction          | Payload encoding         |
|------|-------------------|--------------------|--------------------------|
| 0x01 | `control_request` | client → broker    | UTF-8 JSON object        |
| 0x02 | `control_response`| broker → client    | UTF-8 JSON object        |
| 0x03 | `output_binary`   | broker → client    | binary header + bytes    |
| 0x04 | `input_binary`    | client → broker    | binary header + bytes    |
| 0x05 | `event`           | broker → client    | UTF-8 JSON object        |

Reading any other kind byte is a protocol violation; the receiver SHOULD log
and close the connection.

---

## Control plane

### Request envelope

```json
{
  "id": <u64 monotonic per connection>,
  "method": "<method-name>",
  "params": { ... }
}
```

- `id` is chosen by the client and must be unique while a response is
  outstanding. The broker echoes it on the matching response.
- `method` is one of the strings listed below.
- `params` is always a JSON object. Methods that take no parameters use `{}`.

### Response envelope

```json
{
  "id": <same id from the request>,
  "status": "ok" | "error",
  "payload": { "kind": "<method-name>", ... },   // present iff status == "ok"
  "error":   { "code": "<code>", "message": "<human-readable>" } // present iff status == "error"
}
```

- The `payload.kind` discriminator mirrors the request method, so a client
  can route responses positionally or by tag.
- A response carries either `payload` or `error`, never both.

### Error codes

| Code                    | When |
|-------------------------|------|
| `invalid_request`       | malformed envelope, missing required params, bad types |
| `unknown_method`        | `method` is not in the spec |
| `unknown_session`       | `session_id` does not match a tracked session |
| `duplicate_session_name`| `create_session` requested a name that's already in use |
| `session_not_alive`     | operation requires a live session (kill on a dead session, etc.) |
| `spawn_failed`          | broker could not fork/exec the requested command |
| `resize_failed`         | TIOCSWINSZ failed |
| `internal_error`        | broker bug; correlate by id and inspect broker log |
| `unsupported`           | feature not yet implemented in this protocol version |
| `prefill_too_large`     | `snapshot_subscribe_ansi`: the visible screen alone renders past the 4 MiB prefill limit |

### Method reference

#### `hello`

Reports the broker's wire protocol version and its release version, so a
client can detect a broker left running from a different release.

- params: `{}`
- ok payload:
  ```json
  { "kind": "hello", "protocol_version": 2, "broker_version": "1.6.28", "quiescent_unsubscribe": true }
  ```
- Only the literal boolean `quiescent_unsubscribe: true` certifies the
  producer boundary below. Older clients may ignore this additive field.
  Negotiate on every connection, including reconnect and output-only peers;
  do not infer it from the release string or protocol version.
- Brokers that predate this method answer `unknown_method`. A compatible
  peer with no positive capability can still serve new or shared streams.

#### `list_sessions`

Returns the broker's current session table.

- params: `{}`
- ok payload:
  ```json
  { "kind": "list_sessions", "sessions": [SessionInfo, ...] }
  ```

#### `create_session`

Spawns a new PTY session under the broker.

- params:
  ```json
  {
    "name":    "agent"            (optional, broker assigns one if omitted),
    "cwd":     "/abs/path",
    "command": ["bash", "-l"],
    "env":     [["KEY", "VALUE"], ...]   (optional, default []),
    "cols":    120,
    "rows":    30
  }
  ```
- ok payload:
  ```json
  { "kind": "create_session", "session": SessionInfo }
  ```
- failure modes: `duplicate_session_name`, `spawn_failed`, `invalid_request`.
  Metadata (`name`, `cwd`, `command`, `env`) whose `session_started` event,
  with derived fields and a root program-status record at their widest, would
  exceed the 256 KiB event ceiling is rejected with `invalid_request` before
  anything is spawned.

#### `kill_session`

Sends a nonzero signal to the session's leader process. Omitting `signal` defaults
it to `SIGTERM`; `signal: 0` returns `invalid_request`. Unknown session IDs still
return `unknown_session`.

- params:
  ```json
  { "session_id": "<uuid>", "signal": 15 }
  ```
- ok payload:
  ```json
  { "kind": "kill_session", "killed": true }
  ```
- The session's `alive` flag transitions to `false` when the child reaps.
  Final transition is announced via a `session_exited` event.

#### `session_info`

Returns the metadata for a single session.

- params: `{ "session_id": "<uuid>" }`
- ok payload: `{ "kind": "session_info", "session": SessionInfo, "program_status_records": [ProgramStatusRecord, ...] }`
  - `program_status_records` lists every OSC 7501 record (root and children)
    sorted by id; omitted when empty. `list_sessions` carries only the root
    record per session (`SessionInfo.program_status`) so its size stays
    bounded per session.

#### `snapshot`

Returns a self-contained reconnect snapshot for one session. Detail in the
[Snapshot payload](#snapshot-payload) section.

- params:
  ```jsonc
  {
    "session_id":       "<uuid>",
    "scrollback_lines": 5000,     // optional cap; broker policy default if omitted
    "target_cols":      120       // optional positive width; reflows scrollback
  }
  ```
- ok payload: `{ "kind": "snapshot", "snapshot": Snapshot }`

#### `snapshot_subscribe`

Connection-local atomic attach operation. It accepts the same params as
`snapshot`, captures the snapshot sequence and installs the replay/live
subscription under the terminal ordering lock, then queues the response before
any replay/output frames.

- ok payload: `{ "kind": "snapshot_subscribe", "snapshot": Snapshot, "current_seq": 12345, "replay_truncated": false }`
- All following `output_binary` frames have `seq > snapshot.seq`; no output can
  be duplicated or lost between two separate RPCs.

#### `snapshot_subscribe_ansi`

`snapshot_subscribe` with the snapshot rendered to attach-prefill ANSI bytes
by the broker, so the client neither parses per-cell JSON nor renders. Same
atomic cut and ordering guarantees: the response is queued before any
replay/output frame, and every following `output_binary` frame has
`seq` greater than the response's `seq`.

- params: the `snapshot` params plus a required byte budget:
  ```jsonc
  {
    "session_id":       "<uuid>",
    "scrollback_lines": 500,      // optional, as for `snapshot`
    "target_cols":      120,      // optional, as for `snapshot`
    "max_bytes":        262144    // required u32, at most 4194304
  }
  ```
- ok payload:
  ```jsonc
  {
    "kind":             "snapshot_subscribe_ansi",
    "seq":              12345,          // snapshot seq (the cut)
    "current_seq":      12345,
    "replay_truncated": false,
    "cols": 120, "rows": 40,
    "cursor":           CursorState,
    "modes":            TerminalModes,
    "title":            "vim" | null,
    "ansi_base64":      "G1sySh…",      // RFC 4648 base64, `=` padded
    "trimmed_lines":    37              // oldest scrollback lines dropped
  }
  ```
- `ansi_base64` decodes to exactly the bytes the relay's
  `renderSnapshotToAnsi` (`src/broker/snapshot-render.ts`) produces for the
  same snapshot with its oldest `trimmed_lines` scrollback lines removed:
  clear + home, scrollback, `CSI ?1049h` when on the alt screen, the visible
  screen, SGR reset, DEC mode preamble, cursor position and visibility.
- `max_bytes` is a scrollback budget. The broker drops whole scrollback lines,
  oldest first, choosing the smallest trim whose render fits; it never cuts
  the visible screen. When the visible screen alone exceeds `max_bytes`, all
  scrollback is dropped and the payload is larger than `max_bytes`.
- The bytes ride base64 inside the JSON control response (≈ 4/3 inflation; a
  256 KiB budget is ≈ 350 KB of JSON) so the control plane stays JSON-only and
  no new frame kind is needed.
- Errors: `invalid_request` for malformed params, a missing `max_bytes`,
  `max_bytes > 4194304`, or an out-of-range `target_cols`; `unknown_session`;
  `prefill_too_large` when the visible screen alone renders past 4194304
  bytes; `internal_error` for snapshot failures, the snapshot concurrency
  limit, or the per-connection subscription cap.
- On any error response the broker installs and replaces nothing: an existing
  subscription for that session on this connection keeps streaming, so a
  client must not discard its own state for it.
- Brokers that predate this method answer `unknown_method` (not
  `unsupported`). Clients fall back to `snapshot_subscribe` and render the
  JSON snapshot themselves, on `unknown_method` (remembered for the rest of
  the connection; a broker upgrade restarts the broker and reconnects) and on
  `prefill_too_large`.

#### `resize`

Resizes the PTY. Idempotent for `cols`/`rows` already in effect.

- params: `{ "session_id": "<uuid>", "cols": 120, "rows": 30 }`
- ok payload: `{ "kind": "resize", "ok": true }`
- The broker emits a `session_resized` event so other subscribers stay in sync.

#### `subscribe`

Asks the broker to begin streaming `output_binary` frames for a session on
this connection. This is the only way live output reaches the client.

- params:
  ```json
  {
    "session_id": "<uuid>",
    "since_seq":  0    (optional; if set, broker sends cached bytes from after
                       this seq before catching up to live)
  }
  ```
- ok payload:
  ```json
  {
    "kind": "subscribe",
    "ok": true,
    "current_seq": 12345,
    "replay_truncated": false
  }
  ```
- `replay_truncated` is true when `since_seq` predates the output ring's earliest
  retained chunk. The client must obtain a fresh snapshot before consuming replay
  or live output in that case.
- After this response, `output_binary` frames for `session_id` may arrive at
  any time on the same connection.
- A connection can be subscribed to multiple sessions simultaneously; frames
  are demultiplexed by the `session_id` in the binary header.

#### `unsubscribe`

With `quiescent_unsubscribe`, OK means all prior producers for this
session on this connection have stopped. They cannot enqueue newly produced
output beyond a later cut. Already-queued frames or lag notices may still
arrive; OK does not flush the writer. Replacements retire displaced producers
before acknowledging success, but a replacement may capture its cut before
retirement, so its floor alone does not identify old queued bytes.

Without the capability, even an acknowledged detach may leave an old
producer running. If it cannot exclude residual output, Wolfpack uses a clean,
verified output connection for a new cut rather than guessing the generation
from the ending sequence. At the four-connection limit, acquisition fails;
it does not reuse the unsafe socket or displace a healthy reader.

- params: `{ "session_id": "<uuid>" }`
- ok payload: `{ "kind": "unsubscribe", "ok": true }`

---

## Live-output plane

### `output_binary` (kind `0x03`)

Binary payload layout:

```
+----------------+---------------+-------------------+
| 16 bytes       | 8 bytes       | N bytes           |
| session_id     | seq (BE u64)  | raw PTY bytes     |
+----------------+---------------+-------------------+
```

- `session_id`: raw 16-byte UUID for the session this output belongs to.
- `seq`: monotonic broker-assigned PTY-chunk watermark. Each PTY read receives
  one sequence number. A frame may contain one chunk or several contiguous
  chunks coalesced by the broker; `seq` is the final chunk covered by the frame.
  `subscribe.since_seq` uses the same chunk numbering.
- `raw PTY bytes`: exactly what the covered PTY chunks emitted, concatenated in
  sequence order with no transformation. The client must not interpret these
  as JSON.
- Output frames remain ordered by `seq` within a session. Control responses and
  lifecycle events use a prioritized queue and may overtake already-queued
  output frames so PTY bursts cannot starve request handling.

### `input_binary` (kind `0x04`)

Binary payload layout:

```
+----------------+--------------------+
| 16 bytes       | N bytes            |
| session_id     | raw stdin bytes    |
+----------------+--------------------+
```

- `session_id`: target session.
- `raw stdin bytes`: written verbatim to the PTY master.
- There is no client-side seq or acknowledgement for input frames. Broker
  writes preserve arrival order for each session on a connection. A blocked
  session does not serialize writes to other sessions or control requests.
- Input admission includes queued and in-flight bytes: 4 MiB per connection,
  64 MiB process-wide, at most 32 concurrent writers process-wide and 16 queued
  chunks per session lane. Consecutive queued frames for a session coalesce into
  one chunk of up to 256 KiB, so frame count alone never exhausts a lane. Empty
  frames consume one byte of admission. Idle lanes release their slots
  immediately.
- Exhausted input admission closes the connection rather than indefinitely
  blocking its reader or silently truncating a frame on a healthy transport.
  Disconnect/shutdown cancels pending writes and discards queued input, without
  killing broker-owned sessions. A prefix can already have reached a PTY when
  the transport fails; clients must not automatically replay input/mutations.

This frame is the canonical stdin path. Stdin bytes never travel through
control-plane JSON.

---

## Event plane

`event` frames (kind `0x05`) deliver async signals from broker to client and
are not tied to any request `id`.

```json
{ "event": "<event-name>", ... }
```

| Event                 | Body fields                                      |
|-----------------------|--------------------------------------------------|
| `session_started`     | `session: SessionInfo`                           |
| `session_exited`      | `session_id, exit_code?, signal?, final_seq?`    |
| `session_resized`     | `session_id, cols, rows`                         |
| `snapshot_invalidated`| `session_id` — clients SHOULD re-`snapshot`      |
| `program_status_changed` | `session_id, program_status?: ProgramStatusRecord` — the record set changed; carries the current root record (absent when cleared or never reported). Children: `session_info` |
| `subscription_dropped`| `session_id, lagged` — re-subscribe from the last delivered `seq` |

Lifecycle events are best-effort and global: a connection may receive them
without subscribing to the affected session. They use the prioritized control
queue and can overtake output. `subscription_dropped` is different: it is sent
only to the affected connection through its output queue, after all previously
accepted output frames from that forwarder. A forwarder sends at most one
such notice and then stops. When the client can attribute the notice to its
current forwarder and knows its exact floor, it can resume from that floor.

A lag notice contains no generation ID. A notice queued before detach can
arrive after the next subscribe response. Wolfpack ignores notices that
precede the new forwarder's written response when the prior owner has already
retired. If a post-response notice could belong to either producer, resuming
on that socket could duplicate or skip bytes. Wolfpack reports a local
`replay_truncated` continuity error to readers of that source and releases
it; it does not restart live-only or fail independent output connections.

---

## SessionInfo

```jsonc
{
  "id":            "550e8400-e29b-41d4-a716-446655440000",  // UUID v4
  "name":          "agent",
  "cwd":           "/Users/you/dev/wolfpack",
  "command":       ["bash", "-l"],
  "env":           [["FOO", "bar"]],                        // [] if unused
  "cols":          120,
  "rows":          30,
  "pid":           54321,                                    // null if not spawned
  "started_at_ms": 1700000000000,                            // unix epoch ms
  "alive":         true,
  "exit_code":     null,                                     // i32 once exited
  "output_seq":    "12345",                                 // decimal u64 PTY output watermark
  "program_status": ProgramStatusRecord                      // optional root OSC 7501 record
}
```

`output_seq` is the latest PTY chunk incorporated into broker terminal state and uses the same ordering domain as `Snapshot.seq` and `output_binary.seq`. It is encoded as a decimal string so JSON clients retain the full u64 value. Brokers predating this additive field omit it; clients must treat omission as unavailable rather than requesting a snapshot or inferring activity from terminal prose.

`program_status` is the root (empty id) record of the Program Status Protocol, described below. It is omitted when the program has not reported one, and by brokers without program status support.

---

## Program status (OSC 7501)

The broker implements the terminal side of the
[Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status)
per session, through libghostty-vt:

- **Support query.** A program sends `ESC ] 7501 ; ? ST`; the broker writes the
  fixed reply `ESC ] 7501 ; ? ST` (same terminator) straight to the PTY from
  its output drainer, with or without an attached viewer and before the chunk's
  viewers could answer the `CSI c` that emitters send after the query. This is
  the only query the broker answers: every other reply libghostty produces
  (DA, DSR, XTVERSION, mode and color queries, ...) is dropped, because the
  viewer terminal already answers those through `input_binary`. The reply
  never blocks the drainer: while an `input_binary` write is in progress the
  reply is queued and written right after it, and when the program has left
  its input queue full (it is not reading stdin) the reply is dropped, as the
  protocol allows. Replies are dropped whole: the unwritten rest of a reply
  cut by a full queue is kept and written before any further input, so the
  program never reads half an OSC.
- **Records.** Validated reports update a per-session record set: a report
  replaces the record for its id; `state=clear` removes the id and its
  descendants (`a` clears `a/b`; an empty id clears all, as does RIS);
  process exit and an OSC 133 primary prompt start drop `working`, `blocked`
  and `idle` records while `done` and `error` survive; at most 256 records,
  evicting the least recently updated child (the root record is never
  evicted).
- **Foreground drop.** A program run from a shell is not the PTY leader, so
  its crash leaves the leader alive and, without OSC 133 shell integration,
  no prompt mark arrives. The broker therefore reads "the process attached to
  the terminal" as the PTY's foreground process group: each stored report
  records the group in the foreground when the broker reads it (one per
  session, replaced by every report). While a `working` or `blocked` record
  exists the broker checks every 500 ms; when the foreground group differs
  from the recorded one, or the recorded group no longer exists, it drops
  records exactly as an OSC 133 prompt start does (same event). A change seen
  at check time drops, even if the reporter would regain the foreground
  later; there is no grace period. Sessions without `working`/`blocked`
  records do no checks, and where the foreground group cannot be read
  (`tcgetpgrp` on the master fails) only exit, prompt start and RIS drop
  records.
- **Byte fidelity.** OSC 7501 bytes are not stripped from `output_binary`,
  replay, or snapshots.
- **Untrusted text.** `app`, `title` and `message` come from the program.
  The broker drops control and invisible formatting characters (bidi
  overrides/isolates, zero-width, BOM, tags) and bounds lengths before
  exposing them; consumers must still treat them as plain text.

### ProgramStatusRecord

```jsonc
{
  "id":            "",              // "" = the program itself; "a/b" is a child of "a"; ≤ 128 bytes
  "state":         "blocked",       // idle | working | done | blocked | error
  "kind":          "permission",    // blocked only, optional: permission | question | auth
  "progress":      40,              // working/blocked only, optional: 0..=100
  "app":           "claude",        // optional, ≤ 32 bytes
  "title":         "Plan",          // optional, ≤ 192 bytes
  "message":       "Apply?",        // optional, ≤ 2048 bytes, decoded text
  "updated_at_ms": 1700000000000    // broker clock when the content last changed
}
```

A `program_status_changed` event is emitted only when the record set actually
changed (an identical re-report is not a change), and at most once per 200ms
per session: the first change goes out at once, later changes inside the
window collapse into one trailing event carrying the then-current root, so the
latest state is always delivered. A pending change is flushed on exit (with the
exit's own drop of live records) before `session_exited`. `session_info` and
`list_sessions` always report the current root, independent of pacing.

---

## Snapshot payload

The snapshot is the canonical reconnect surface. Its purpose: a fresh attach
must restore the visible screen, prior scrollback, and ANSI-faithful state
from broker-owned memory only — no browser-local cache, no second history
source.

```jsonc
{
  "session_id":     "<uuid>",
  "seq":            12345,           // last PTY chunk covered by this snapshot
  "cols":           120,
  "rows":           30,
  "visible_screen": [StyledLine; rows],   // top-to-bottom, exactly `rows` entries
  "scrollback":     [StyledLine; ...],    // oldest first; capped per request
  "cursor":         CursorState,
  "modes":          TerminalModes,
  "scroll_region":  { "top": 0, "bottom": 29 },
  "title":          "agent" | null,
  "captured_at_ms": 1700000000000
}
```

Reconnect contract: a client that applies `visible_screen`, `cursor`, and
`modes`, prepends `scrollback`, and then resumes from `output_binary` frames
where `seq > snapshot.seq` MUST land on a state visually and semantically
equivalent to a viewer that had been attached the whole time.

### StyledLine

```jsonc
{
  "cells": [StyledCell, ...],
  "wrapped": false // true when this visual line continues into the next line
}
```

`wrapped` defaults to `false` when omitted for backward compatibility. A line
MAY be shorter than `cols`. Shorter lines are right-padded with blank cells
using the default attrs.

### StyledCell

```jsonc
{
  "ch":    "a",       // grapheme cluster; "" for a wide-grapheme continuation cell
  "attrs": CellAttrs
}
```

### CellAttrs

```jsonc
{
  "fg":        16777215 | null,   // 24-bit RGB packed; null = default fg
  "bg":        0        | null,
  "bold":      false,
  "italic":    false,
  "underline": false,
  "reverse":   false,
  "blink":     false,
  "strike":    false,
  "dim":       false,
  "hidden":    false
}
```

### CursorState

```jsonc
{
  "row":     5,                 // 0-based, inside visible_screen
  "col":     12,
  "visible": true,
  "shape":   "block" | "underline" | "bar"
}
```

### TerminalModes

```jsonc
{
  "alt_screen":          false,        // DECSET 1049
  "application_cursor":  false,        // DECSET 1
  "application_keypad":  false,        // DECKPAM
  "bracketed_paste":     false,        // DECSET 2004
  "mouse_mode":          "off" | "x10" | "vt200" | "button_event" | "any_event" | "sgr",
  "origin_mode":         false,        // DECSET 6
  "auto_wrap":           true,         // DECSET 7
  "insert_mode":         false         // IRM
}
```

The broker is responsible for keeping these fields in sync with the actual
PTY-driven terminal model. Adding fields here is a non-breaking change as
long as deserializers default-fill unknown fields.

---

## Versioning

- The crate exposes `wolfpack_broker::protocol::PROTOCOL_VERSION` (currently
  `2`).
- Breaking changes (renaming methods, removing fields, changing frame layout,
  changing length-prefix encoding) bump the version.
- Additive changes (new methods, new payload kinds, new optional fields, new
  events) do not bump the version. Clients must ignore unknown fields and
  unknown event names.
- `unknown_method` is the protocol's "unknown verb" error: a v1 client talking
  to a v2 broker that requested a v2-only method would get this rather than a
  silent drop.
- Clients should call `hello` first on **each connection generation**, before
  readiness, ordinary operations or subscription replay, and refuse a broker
  whose `protocol_version` differs from their own; `unknown_method` means a
  pre-`hello` broker whose version is unknown (probe `list_sessions` instead).
  Disconnect invalidates the prior version/readiness. A late handshake result
  from an old generation must not publish readiness or invalidate a newer one.

---

## Test surface

The `wolfpack-broker` crate carries unit tests for:

- JSON roundtrip of every control method's params and response payload.
- JSON roundtrip of every `Event` variant.
- JSON roundtrip of `Snapshot` and its nested types.
- Frame codec write/read roundtrip for every frame kind.
- Codec rejection paths: unknown kind, oversized frame, short binary header.
- Back-to-back frame streaming on a single buffer.

Run with `cargo test --manifest-path broker/Cargo.toml`.

## Resource limits

The broker accepts at most 128 simultaneous Unix-socket connections and 32 distinct output subscriptions per connection. Production input, control, output, replay, and subscription-forwarding queues are bounded by conservative byte envelopes; snapshots have a global concurrency cap. Queue depth high-water increases are emitted as structured `broker_queue_high_water` debug events (`queue`, `depth`) for capacity analysis without session-name labels.
