use std::borrow::Cow;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

pub const PROTOCOL_VERSION: u32 = 2;

fn is_false(value: &bool) -> bool {
    !*value
}

fn is_default<T: Default + PartialEq>(value: &T) -> bool {
    value == &T::default()
}

// ---------------------------------------------------------------------------
// Session metadata
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SessionInfo {
    pub id: Uuid,
    pub name: String,
    pub cwd: String,
    pub command: Vec<String>,
    #[serde(default)]
    pub env: Vec<(String, String)>,
    pub cols: u16,
    pub rows: u16,
    pub pid: Option<u32>,
    pub started_at_ms: u64,
    pub alive: bool,
    pub exit_code: Option<i32>,
    /// Decimal u64 PTY output watermark. Optional only for older-broker compatibility.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_seq: Option<String>,
    /// Root OSC 7501 program status record (empty id), if the program
    /// reported one. Child records ride only on the single-session
    /// `session_info` payload so `list_sessions` stays bounded per session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub program_status: Option<ProgramStatusRecord>,
}

// ---------------------------------------------------------------------------
// Program status (OSC 7501) records
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProgramStatusState {
    Idle,
    Working,
    Done,
    Blocked,
    Error,
}

/// What a blocked program needs from the user.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProgramStatusKind {
    Permission,
    Question,
    Auth,
}

/// One program status record, keyed by `id` (empty = the program itself).
/// Text fields are untrusted program output: the broker has already removed
/// control and invisible formatting characters and bounded their lengths.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProgramStatusRecord {
    pub id: String,
    pub state: ProgramStatusState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ProgramStatusKind>,
    /// 0..=100, only for working/blocked reports that sent one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// Broker wall clock (unix ms) when this record's content last changed.
    pub updated_at_ms: u64,
}

// ---------------------------------------------------------------------------
// Snapshot — what the broker hands back to a fresh attach
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CellAttrs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fg: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bg: Option<u32>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub bold: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub italic: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub underline: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub reverse: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub blink: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub strike: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub dim: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub hidden: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StyledCell {
    // Materialization borrows only static space/empty glyphs; other native text is owned.
    pub ch: Cow<'static, str>,
    #[serde(default, skip_serializing_if = "is_default")]
    pub attrs: CellAttrs,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StyledLine {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cells: Vec<StyledCell>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub wrapped: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CursorShape {
    Block,
    Underline,
    Bar,
}

impl Default for CursorShape {
    fn default() -> Self {
        CursorShape::Block
    }
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CursorState {
    pub row: u16,
    pub col: u16,
    pub visible: bool,
    #[serde(default)]
    pub shape: CursorShape,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MouseMode {
    Off,
    X10,
    Vt200,
    ButtonEvent,
    AnyEvent,
    Sgr,
}

impl Default for MouseMode {
    fn default() -> Self {
        MouseMode::Off
    }
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TerminalModes {
    #[serde(default)]
    pub alt_screen: bool,
    #[serde(default)]
    pub application_cursor: bool,
    #[serde(default)]
    pub application_keypad: bool,
    #[serde(default)]
    pub bracketed_paste: bool,
    #[serde(default)]
    pub mouse_mode: MouseMode,
    #[serde(default)]
    pub origin_mode: bool,
    #[serde(default = "default_true")]
    pub auto_wrap: bool,
    #[serde(default)]
    pub insert_mode: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ScrollRegion {
    pub top: u16,
    pub bottom: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Snapshot {
    pub session_id: Uuid,
    pub seq: u64,
    pub cols: u16,
    pub rows: u16,
    pub visible_screen: Vec<StyledLine>,
    #[serde(default)]
    pub scrollback: Vec<StyledLine>,
    pub cursor: CursorState,
    #[serde(default)]
    pub modes: TerminalModes,
    pub scroll_region: ScrollRegion,
    #[serde(default)]
    pub title: Option<String>,
    pub captured_at_ms: u64,
}

// ---------------------------------------------------------------------------
// Control plane envelopes
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ControlRequest {
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

impl ControlRequest {
    pub fn parse_params<T: serde::de::DeserializeOwned>(&self) -> serde_json::Result<T> {
        serde_json::from_value(self.params.clone())
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Ok,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ControlResponse {
    pub id: u64,
    pub status: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<ResponsePayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ProtocolError>,
}

impl ControlResponse {
    pub fn ok(id: u64, payload: ResponsePayload) -> Self {
        Self {
            id,
            status: Status::Ok,
            payload: Some(payload),
            error: None,
        }
    }

    pub fn err(id: u64, error: ProtocolError) -> Self {
        Self {
            id,
            status: Status::Error,
            payload: None,
            error: Some(error),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ResponsePayload {
    /// `hello`: lets a client detect a broker built from a different release
    /// before relying on it. Brokers that predate it answer `unknown_method`.
    Hello {
        protocol_version: u32,
        broker_version: String,
        /// OK retires every old producer for this connection/session, not queued frames.
        #[serde(default)]
        quiescent_unsubscribe: bool,
    },
    ListSessions {
        sessions: Vec<SessionInfo>,
    },
    CreateSession {
        session: SessionInfo,
    },
    KillSession {
        killed: bool,
    },
    SessionInfo {
        session: SessionInfo,
        /// Every program status record (root and children), sorted by id.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        program_status_records: Vec<ProgramStatusRecord>,
    },
    /// Snapshots are immutable and potentially history-sized. `Arc` avoids
    /// copying the cell graph from the per-session cache into a response;
    /// serde's `rc` support retains the exact Snapshot JSON shape.
    Snapshot {
        snapshot: Arc<Snapshot>,
    },
    SnapshotSubscribe {
        snapshot: Arc<Snapshot>,
        current_seq: u64,
        replay_truncated: bool,
    },
    /// Atomic attach cut with the snapshot already rendered to ANSI prefill
    /// bytes (base64, standard alphabet, padded) instead of per-cell JSON.
    SnapshotSubscribeAnsi {
        seq: u64,
        current_seq: u64,
        replay_truncated: bool,
        cols: u16,
        rows: u16,
        cursor: CursorState,
        modes: TerminalModes,
        title: Option<String>,
        ansi_base64: String,
        /// Oldest scrollback lines dropped to fit `max_bytes`.
        trimmed_lines: u64,
    },
    Resize {
        ok: bool,
    },
    Subscribe {
        ok: bool,
        current_seq: u64,
        replay_truncated: bool,
    },
    Unsubscribe {
        ok: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProtocolError {
    pub code: ErrorCode,
    pub message: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    InvalidRequest,
    UnknownMethod,
    UnknownSession,
    DuplicateSessionName,
    SessionNotAlive,
    SpawnFailed,
    ResizeFailed,
    InternalError,
    Unsupported,
    /// `snapshot_subscribe_ansi` only: the visible screen alone renders past
    /// `MAX_ANSI_PREFILL_BYTES`. Clients fall back to `snapshot_subscribe`.
    PrefillTooLarge,
}

// ---------------------------------------------------------------------------
// Method names + typed parameter structs
// ---------------------------------------------------------------------------

pub mod methods {
    pub const HELLO: &str = "hello";
    pub const LIST_SESSIONS: &str = "list_sessions";
    pub const CREATE_SESSION: &str = "create_session";
    pub const KILL_SESSION: &str = "kill_session";
    pub const SESSION_INFO: &str = "session_info";
    pub const SNAPSHOT: &str = "snapshot";
    pub const SNAPSHOT_SUBSCRIBE: &str = "snapshot_subscribe";
    pub const SNAPSHOT_SUBSCRIBE_ANSI: &str = "snapshot_subscribe_ansi";
    pub const RESIZE: &str = "resize";
    pub const SUBSCRIBE: &str = "subscribe";
    pub const UNSUBSCRIBE: &str = "unsubscribe";
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ListSessionsParams {}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreateSessionParams {
    #[serde(default)]
    pub name: Option<String>,
    pub cwd: String,
    pub command: Vec<String>,
    #[serde(default)]
    pub env: Vec<(String, String)>,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct KillSessionParams {
    pub session_id: Uuid,
    #[serde(default)]
    pub signal: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SessionInfoParams {
    pub session_id: Uuid,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SnapshotParams {
    pub session_id: Uuid,
    #[serde(default)]
    pub scrollback_lines: Option<u32>,
    /// When present, reflow scrollback to this column width before returning.
    /// Omitting the field skips reflow (back-compat: old callers get raw rows).
    #[serde(default)]
    pub target_cols: Option<u16>,
}

/// Upper bound for `SnapshotAnsiParams::max_bytes` and for any rendered ANSI
/// prefill: base64 inflates it to ~5.6 MB, which leaves room in one 16 MiB
/// frame for the response's title (≤ 1 MiB of text, ≤ 6 MiB JSON-escaped);
/// `terminal_state.rs` asserts the arithmetic at compile time.
pub const MAX_ANSI_PREFILL_BYTES: u32 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SnapshotAnsiParams {
    #[serde(flatten)]
    pub snapshot: SnapshotParams,
    /// Byte budget for the rendered prefill. Oldest scrollback lines are
    /// dropped until it fits; the visible screen is never cut.
    pub max_bytes: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResizeParams {
    pub session_id: Uuid,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SubscribeParams {
    pub session_id: Uuid,
    #[serde(default)]
    pub since_seq: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UnsubscribeParams {
    pub session_id: Uuid,
}

// ---------------------------------------------------------------------------
// Async events (broker → client, not tied to a request id)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum Event {
    SessionStarted {
        session: SessionInfo,
    },
    SessionExited {
        session_id: Uuid,
        #[serde(default)]
        exit_code: Option<i32>,
        #[serde(default)]
        signal: Option<i32>,
        /// Decimal u64 watermark covering every published PTY output chunk.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        final_seq: Option<String>,
    },
    SessionResized {
        session_id: Uuid,
        cols: u16,
        rows: u16,
    },
    SnapshotInvalidated {
        session_id: Uuid,
    },
    /// The session's program status records changed (paced: at most one event
    /// per 200ms per session, trailing event carries the latest root). Carries
    /// the current root record; absent when the root was cleared or never
    /// reported. Children: `session_info`.
    ProgramStatusChanged {
        session_id: Uuid,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        program_status: Option<ProgramStatusRecord>,
    },
    /// Emitted directly to the connection that had its subscription dropped
    /// due to broadcast lag. The client should re-subscribe from its last
    /// delivered seq. This event is NOT broadcast to all clients: it is queued
    /// on the affected connection's output stream after all accepted frames,
    /// making it an ordering barrier for safe replay recovery.
    SubscriptionDropped {
        session_id: Uuid,
        lagged: u64,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn nil() -> Uuid {
        Uuid::nil()
    }

    fn sample_session() -> SessionInfo {
        SessionInfo {
            id: nil(),
            name: "ralph".into(),
            cwd: "/tmp".into(),
            command: vec!["bash".into(), "-l".into()],
            env: vec![("FOO".into(), "bar".into())],
            cols: 120,
            rows: 30,
            pid: Some(123),
            started_at_ms: 1_700_000_000_000,
            alive: true,
            exit_code: None,
            output_seq: Some("42".into()),
            program_status: None,
        }
    }

    fn sample_program_status() -> ProgramStatusRecord {
        ProgramStatusRecord {
            id: String::new(),
            state: ProgramStatusState::Blocked,
            kind: Some(ProgramStatusKind::Permission),
            progress: Some(40),
            app: Some("claude".into()),
            title: None,
            message: Some("Apply?".into()),
            updated_at_ms: 1_700_000_000_000,
        }
    }

    fn sample_snapshot() -> Snapshot {
        Snapshot {
            session_id: nil(),
            seq: 42,
            cols: 80,
            rows: 24,
            visible_screen: vec![StyledLine {
                cells: vec![StyledCell {
                    ch: "h".into(),
                    attrs: CellAttrs::default(),
                }],
                wrapped: false,
            }],
            scrollback: vec![],
            cursor: CursorState {
                row: 0,
                col: 1,
                visible: true,
                shape: CursorShape::Block,
            },
            modes: TerminalModes::default(),
            scroll_region: ScrollRegion { top: 0, bottom: 23 },
            title: Some("ralph".into()),
            captured_at_ms: 1_700_000_000_000,
        }
    }

    #[test]
    fn default_snapshot_cells_serialize_compactly_and_roundtrip() {
        let cell = StyledCell {
            ch: "x".into(),
            attrs: CellAttrs::default(),
        };
        let line = StyledLine {
            cells: vec![cell],
            wrapped: false,
        };
        let value = serde_json::to_value(&line).unwrap();
        assert_eq!(value, json!({ "cells": [{ "ch": "x" }] }));
        assert_eq!(serde_json::from_value::<StyledLine>(value).unwrap(), line);
        assert_eq!(
            serde_json::to_value(StyledLine::default()).unwrap(),
            json!({})
        );
    }

    #[test]
    fn request_envelope_roundtrip() {
        let req = ControlRequest {
            id: 1,
            method: methods::LIST_SESSIONS.into(),
            params: json!({}),
        };
        let s = serde_json::to_string(&req).unwrap();
        let back: ControlRequest = serde_json::from_str(&s).unwrap();
        assert_eq!(req, back);
        let v: Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["method"], "list_sessions");
    }

    #[test]
    fn create_session_params_roundtrip() {
        let p = CreateSessionParams {
            name: Some("ralph".into()),
            cwd: "/tmp".into(),
            command: vec!["bash".into(), "-l".into()],
            env: vec![("FOO".into(), "bar".into())],
            cols: 120,
            rows: 30,
        };
        let req = ControlRequest {
            id: 7,
            method: methods::CREATE_SESSION.into(),
            params: serde_json::to_value(&p).unwrap(),
        };
        let s = serde_json::to_string(&req).unwrap();
        let back: ControlRequest = serde_json::from_str(&s).unwrap();
        let parsed: CreateSessionParams = back.parse_params().unwrap();
        assert_eq!(parsed, p);
    }

    #[test]
    fn kill_session_params_roundtrip() {
        let p = KillSessionParams {
            session_id: nil(),
            signal: Some(15),
        };
        let v = serde_json::to_value(&p).unwrap();
        let back: KillSessionParams = serde_json::from_value(v).unwrap();
        assert_eq!(p, back);
    }

    #[test]
    fn snapshot_params_optional_scrollback_lines() {
        let v = json!({ "session_id": Uuid::nil() });
        let p: SnapshotParams = serde_json::from_value(v).unwrap();
        assert_eq!(p.session_id, nil());
        assert!(p.scrollback_lines.is_none());
        assert!(p.target_cols.is_none());
    }

    #[test]
    fn snapshot_params_target_cols_roundtrip() {
        let v = json!({ "session_id": Uuid::nil(), "scrollback_lines": 500, "target_cols": 80 });
        let p: SnapshotParams = serde_json::from_value(v).unwrap();
        assert_eq!(p.scrollback_lines, Some(500));
        assert_eq!(p.target_cols, Some(80));
        // Serialise and round-trip.
        let back: SnapshotParams =
            serde_json::from_str(&serde_json::to_string(&p).unwrap()).unwrap();
        assert_eq!(back.target_cols, Some(80));
    }

    #[test]
    fn snapshot_params_old_client_omits_target_cols() {
        // Old callers that don't send `target_cols` must deserialize to None (no reflow).
        let v = json!({ "session_id": Uuid::nil(), "scrollback_lines": 200 });
        let p: SnapshotParams = serde_json::from_value(v).unwrap();
        assert!(p.target_cols.is_none());
    }

    #[test]
    fn snapshot_ansi_params_flatten_snapshot_params_and_require_max_bytes() {
        let v = json!({ "session_id": Uuid::nil(), "scrollback_lines": 500, "target_cols": 120, "max_bytes": 262144 });
        let p: SnapshotAnsiParams = serde_json::from_value(v).unwrap();
        assert_eq!(p.snapshot.scrollback_lines, Some(500));
        assert_eq!(p.snapshot.target_cols, Some(120));
        assert_eq!(p.max_bytes, 262_144);
        let missing = json!({ "session_id": Uuid::nil() });
        assert!(serde_json::from_value::<SnapshotAnsiParams>(missing).is_err());
    }

    #[test]
    fn prefill_too_large_error_code_wire_name() {
        assert_eq!(
            serde_json::to_value(ErrorCode::PrefillTooLarge).unwrap(),
            json!("prefill_too_large")
        );
    }

    #[test]
    fn snapshot_subscribe_ansi_payload_wire_shape() {
        let resp = ControlResponse::ok(
            3,
            ResponsePayload::SnapshotSubscribeAnsi {
                seq: 9,
                current_seq: 9,
                replay_truncated: false,
                cols: 80,
                rows: 24,
                cursor: CursorState::default(),
                modes: TerminalModes::default(),
                title: Some("t".into()),
                ansi_base64: "Zm9v".into(),
                trimmed_lines: 2,
            },
        );
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(v["payload"]["kind"], "snapshot_subscribe_ansi");
        assert_eq!(v["payload"]["ansi_base64"], "Zm9v");
        assert_eq!(v["payload"]["trimmed_lines"], 2);
        assert_eq!(v["payload"]["seq"], 9);
        assert_eq!(v["payload"]["modes"]["mouse_mode"], "off");
        let back: ControlResponse = serde_json::from_value(v).unwrap();
        assert_eq!(back, resp);
    }

    #[test]
    fn response_ok_payload_kind_tag() {
        let resp = ControlResponse::ok(
            7,
            ResponsePayload::SessionInfo {
                session: sample_session(),
                program_status_records: vec![],
            },
        );
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(v["status"], "ok");
        assert_eq!(v["payload"]["kind"], "session_info");
        assert!(v["payload"].get("program_status_records").is_none());
        assert!(v["payload"]["session"].get("program_status").is_none());
        assert!(v.get("error").is_none() || v["error"].is_null());
        let back: ControlResponse = serde_json::from_value(v).unwrap();
        assert_eq!(resp, back);
    }

    #[test]
    fn response_hello_payload() {
        let resp = ControlResponse::ok(
            1,
            ResponsePayload::Hello {
                protocol_version: PROTOCOL_VERSION,
                broker_version: "1.2.3".into(),
                quiescent_unsubscribe: true,
            },
        );
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(v["status"], "ok");
        assert_eq!(v["payload"]["kind"], "hello");
        assert_eq!(v["payload"]["protocol_version"], 2);
        assert_eq!(v["payload"]["broker_version"], "1.2.3");
        let back: ControlResponse = serde_json::from_value(v).unwrap();
        assert_eq!(resp, back);
    }

    #[test]
    fn response_list_sessions_payload() {
        let resp = ControlResponse::ok(
            5,
            ResponsePayload::ListSessions {
                sessions: vec![sample_session()],
            },
        );
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(v["status"], "ok");
        assert_eq!(v["payload"]["kind"], "list_sessions");
        assert_eq!(v["payload"]["sessions"][0]["output_seq"], "42");
        let back: ControlResponse = serde_json::from_value(v).unwrap();
        assert_eq!(resp, back);
    }

    #[test]
    fn session_info_from_older_broker_defaults_missing_output_sequence() {
        let value = json!({
            "id": Uuid::nil(),
            "name": "legacy",
            "cwd": "/tmp",
            "command": ["bash"],
            "env": [],
            "cols": 80,
            "rows": 24,
            "pid": null,
            "started_at_ms": 0,
            "alive": true,
            "exit_code": null
        });
        let session: SessionInfo = serde_json::from_value(value).unwrap();
        assert_eq!(session.output_seq, None);
    }

    #[test]
    fn response_subscribe_payload() {
        let resp = ControlResponse::ok(
            12,
            ResponsePayload::Subscribe {
                ok: true,
                current_seq: 99,
                replay_truncated: false,
            },
        );
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(v["payload"]["kind"], "subscribe");
        assert_eq!(v["payload"]["current_seq"], 99);
        let back: ControlResponse = serde_json::from_value(v).unwrap();
        assert_eq!(resp, back);
    }

    #[test]
    fn response_error_shape() {
        let resp = ControlResponse::err(
            9,
            ProtocolError {
                code: ErrorCode::UnknownSession,
                message: "no such id".into(),
            },
        );
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(v["status"], "error");
        assert_eq!(v["error"]["code"], "unknown_session");
        let back: ControlResponse = serde_json::from_value(v).unwrap();
        assert_eq!(resp, back);
    }

    #[test]
    fn snapshot_roundtrip() {
        let snap = sample_snapshot();
        let s = serde_json::to_string(&snap).unwrap();
        let back: Snapshot = serde_json::from_str(&s).unwrap();
        assert_eq!(snap, back);
    }

    #[test]
    fn snapshot_payload_envelope() {
        let snapshot = Arc::new(sample_snapshot());
        let resp = ControlResponse::ok(
            3,
            ResponsePayload::Snapshot {
                snapshot: Arc::clone(&snapshot),
            },
        );
        let payload_snapshot = match resp.payload.as_ref().expect("snapshot payload") {
            ResponsePayload::Snapshot { snapshot } => snapshot,
            other => panic!("unexpected payload: {other:?}"),
        };
        assert!(
            Arc::ptr_eq(&snapshot, payload_snapshot),
            "response must retain shared snapshot ownership"
        );
        let s = serde_json::to_string(&resp).unwrap();
        let back: ControlResponse = serde_json::from_str(&s).unwrap();
        assert_eq!(resp, back);
        assert_eq!(
            serde_json::to_value(&snapshot).unwrap(),
            serde_json::to_value(sample_snapshot()).unwrap()
        );
    }

    #[test]
    fn event_session_exited_roundtrip() {
        let ev = Event::SessionExited {
            session_id: nil(),
            exit_code: Some(0),
            signal: None,
            final_seq: Some("18446744073709551615".into()),
        };
        let v = serde_json::to_value(&ev).unwrap();
        assert_eq!(v["event"], "session_exited");
        let back: Event = serde_json::from_value(v).unwrap();
        assert_eq!(ev, back);
    }

    #[test]
    fn event_session_resized_roundtrip() {
        let ev = Event::SessionResized {
            session_id: nil(),
            cols: 100,
            rows: 40,
        };
        let v = serde_json::to_value(&ev).unwrap();
        assert_eq!(v["event"], "session_resized");
        let back: Event = serde_json::from_value(v).unwrap();
        assert_eq!(ev, back);
    }

    #[test]
    fn program_status_record_wire_shape_is_snake_case_and_compact() {
        let record = sample_program_status();
        let v = serde_json::to_value(&record).unwrap();
        assert_eq!(
            v,
            json!({
                "id": "",
                "state": "blocked",
                "kind": "permission",
                "progress": 40,
                "app": "claude",
                "message": "Apply?",
                "updated_at_ms": 1_700_000_000_000u64
            })
        );
        assert_eq!(
            serde_json::from_value::<ProgramStatusRecord>(v).unwrap(),
            record
        );
    }

    #[test]
    fn session_info_carries_root_program_status_and_payload_carries_all_records() {
        let mut session = sample_session();
        session.program_status = Some(sample_program_status());
        let child = ProgramStatusRecord {
            id: "build".into(),
            state: ProgramStatusState::Working,
            kind: None,
            progress: None,
            app: None,
            title: None,
            message: None,
            updated_at_ms: 1,
        };
        let resp = ControlResponse::ok(
            1,
            ResponsePayload::SessionInfo {
                session,
                program_status_records: vec![sample_program_status(), child],
            },
        );
        let v = serde_json::to_value(&resp).unwrap();
        assert_eq!(
            v["payload"]["session"]["program_status"]["state"],
            "blocked"
        );
        assert_eq!(v["payload"]["program_status_records"][1]["id"], "build");
        assert_eq!(serde_json::from_value::<ControlResponse>(v).unwrap(), resp);
    }

    #[test]
    fn event_program_status_changed_roundtrip() {
        let ev = Event::ProgramStatusChanged {
            session_id: nil(),
            program_status: Some(sample_program_status()),
        };
        let v = serde_json::to_value(&ev).unwrap();
        assert_eq!(v["event"], "program_status_changed");
        assert_eq!(v["program_status"]["kind"], "permission");
        assert_eq!(serde_json::from_value::<Event>(v).unwrap(), ev);
        let cleared = Event::ProgramStatusChanged {
            session_id: nil(),
            program_status: None,
        };
        let v = serde_json::to_value(&cleared).unwrap();
        assert!(v.get("program_status").is_none());
        assert_eq!(serde_json::from_value::<Event>(v).unwrap(), cleared);
    }

    #[test]
    fn protocol_version_is_two() {
        assert_eq!(PROTOCOL_VERSION, 2);
    }

    #[test]
    fn styled_line_wrapped_roundtrip() {
        let line = StyledLine {
            cells: vec![StyledCell {
                ch: "x".into(),
                attrs: CellAttrs::default(),
            }],
            wrapped: true,
        };
        let v = serde_json::to_value(&line).unwrap();
        assert_eq!(v["wrapped"], true);
        let back: StyledLine = serde_json::from_value(v).unwrap();
        assert_eq!(back.wrapped, true);
    }

    #[test]
    fn styled_line_wrapped_defaults_false() {
        // Old clients that omit `wrapped` must deserialize to false.
        let v = serde_json::json!({ "cells": [] });
        let line: StyledLine = serde_json::from_value(v).unwrap();
        assert!(!line.wrapped);
    }
}
