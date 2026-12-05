use std::collections::{HashMap, VecDeque};
use std::io;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{
    broadcast, mpsc, oneshot, watch, OwnedSemaphorePermit, Semaphore, SemaphorePermit,
};
use tokio::task::{JoinHandle, JoinSet};
use tracing::{debug, error, info, warn};
use uuid::Uuid;

use crate::ansi_render::render_snapshot_ansi_budgeted;
use crate::base64;
use crate::codec::{
    read_frame_async, write_frame_async, CodecError, Frame, InputFrame, OutputFrame,
    MAX_INPUT_BINARY_PAYLOAD,
};
use crate::output_bus::Subscription;
use crate::protocol::{
    methods, ControlRequest, ControlResponse, ErrorCode, Event, ProtocolError, ResponsePayload,
    Snapshot, SnapshotAnsiParams, SnapshotParams, SubscribeParams, UnsubscribeParams,
    MAX_ANSI_PREFILL_BYTES,
};
use crate::registry::{Registry, SNAPSHOT_CONCURRENCY_LIMIT_MESSAGE};
use crate::ring_buffer::OutputChunk;
use crate::session::{EventSender, Session};
use crate::session_router::{validate_snapshot_target_cols, SessionRouter};

/// Per-connection queue depth. Control/global lifecycle and output use separate
/// queues so PTY traffic cannot starve request responses; the socket writer
/// prioritises control while preserving order within each queue.
const CONTROL_QUEUE_MAX_BYTES: usize = 32 * 1024 * 1024;
const OUTPUT_QUEUE_MAX_BYTES: usize = 8 * 1024 * 1024;
const WRITER_QUEUE_CAPACITY: usize = OUTPUT_QUEUE_MAX_BYTES / OUTPUT_FRAME_COALESCE_MAX_BYTES;
const CONTROL_QUEUE_CAPACITY: usize =
    CONTROL_QUEUE_MAX_BYTES / crate::codec::MAX_CONTROL_RESPONSE_PAYLOAD as usize;
const MAX_CONNECTIONS: usize = 128;
const MAX_SUBSCRIPTIONS_PER_CONNECTION: usize = 32;
const OWNER_ONLY_SOCKET_UMASK: libc::mode_t = 0o077;
const OWNER_ONLY_SOCKET_DIR_MODE: u32 = 0o700;
const GROUP_OR_OTHER_WRITE_BITS: u32 = 0o022;
static SOCKET_BIND_UMASK_MUTEX: Mutex<()> = Mutex::new(());
static CONTROL_QUEUE_HIGH_WATER: AtomicUsize = AtomicUsize::new(0);
static OUTPUT_QUEUE_HIGH_WATER: AtomicUsize = AtomicUsize::new(0);
/// Merge adjacent PTY reads before crossing the broker socket without raising
/// the writer queue's pre-coalescing memory envelope (1,024 × 8 KiB).
const OUTPUT_FRAME_COALESCE_MAX_BYTES: usize = 8 * 1024;
/// Keep draining live broadcast output while the socket writer is blocked,
/// but bound per-subscription memory. At the cap we drain queued frames first;
/// sustained producers then hit the existing broadcast-lag recovery contract.
const OUTPUT_FORWARD_BUFFER_MAX_BYTES: usize = 8 * 1024 * 1024;
/// FIFO is per session, not per connection. These budgets include in-flight
/// bytes. Admission never waits in the frame reader: overload closes the
/// connection (binary input has no acknowledgement/error response contract).
const INPUT_QUEUE_MAX_BYTES: usize = 4 * 1024 * 1024;
const INPUT_QUEUE_CAPACITY: usize = INPUT_QUEUE_MAX_BYTES / MAX_INPUT_BINARY_PAYLOAD as usize;
const INPUT_GLOBAL_MAX_BYTES: usize = 64 * 1024 * 1024;
const INPUT_WORKER_LIMIT: usize = 32;
static INPUT_BYTES: Semaphore = Semaphore::const_new(INPUT_GLOBAL_MAX_BYTES);
static INPUT_WORKERS: Semaphore = Semaphore::const_new(INPUT_WORKER_LIMIT);

struct QueuedInput {
    data: Vec<u8>,
    _connection_bytes: OwnedSemaphorePermit,
    _global_bytes: SemaphorePermit<'static>,
}

impl QueuedInput {
    fn merge(&mut self, next: QueuedInput) {
        self.data.extend_from_slice(&next.data);
        self._connection_bytes.merge(next._connection_bytes);
        self._global_bytes.merge(next._global_bytes);
    }
}

/// One blocking write per active session lane. Empty lanes are removed as soon
/// as their write completes; neither idle sessions nor past UUIDs retain slots.
struct ConnectionInput {
    pending: HashMap<Uuid, VecDeque<QueuedInput>>,
    tasks: JoinSet<(Uuid, SemaphorePermit<'static>)>,
    bytes: Arc<Semaphore>,
    cancelled: Arc<AtomicBool>,
}

impl ConnectionInput {
    fn new() -> Self {
        Self {
            pending: HashMap::new(),
            tasks: JoinSet::new(),
            bytes: Arc::new(Semaphore::new(INPUT_QUEUE_MAX_BYTES)),
            cancelled: Arc::new(AtomicBool::new(false)),
        }
    }

    fn submit(&mut self, input: InputFrame, registry: &Registry) -> bool {
        let Some(session) = registry.get(input.session_id) else {
            debug!(session_id = %input.session_id, "input_binary for unknown session; ignoring");
            return true;
        };
        let bytes = input.data.len().max(1) as u32;
        let Ok(connection_bytes) = self.bytes.clone().try_acquire_many_owned(bytes) else {
            return false;
        };
        let Ok(global_bytes) = INPUT_BYTES.try_acquire_many(bytes) else {
            return false;
        };
        let queued = QueuedInput {
            data: input.data,
            _connection_bytes: connection_bytes,
            _global_bytes: global_bytes,
        };
        if let Some(pending) = self.pending.get_mut(&input.session_id) {
            // Stdin is a byte stream: append to the queued tail while it stays
            // within one input payload, so bursts of small frames are bounded
            // by the byte budgets rather than by frame count.
            if let Some(tail) = pending.back_mut() {
                if tail.data.len() + queued.data.len() <= MAX_INPUT_BINARY_PAYLOAD as usize {
                    tail.merge(queued);
                    return true;
                }
            }
            if pending.len() >= INPUT_QUEUE_CAPACITY {
                return false;
            }
            pending.push_back(queued);
        } else {
            let Ok(worker) = INPUT_WORKERS.try_acquire() else {
                return false;
            };
            self.pending.insert(input.session_id, VecDeque::new());
            self.start(session, queued, worker);
        }
        true
    }

    fn start(
        &mut self,
        session: Arc<Session>,
        input: QueuedInput,
        worker: SemaphorePermit<'static>,
    ) {
        let cancelled = self.cancelled.clone();
        self.tasks.spawn_blocking(move || {
            let session_id = session.id();
            if let Err(error) = session.write_stdin_cancellable(&input.data, &cancelled) {
                if !cancelled.load(Ordering::Acquire) {
                    warn!(%session_id, %error, "write_stdin failed");
                }
            }
            drop(input);
            (session_id, worker)
        });
    }

    fn completed(
        &mut self,
        result: Result<(Uuid, SemaphorePermit<'static>), tokio::task::JoinError>,
        registry: &Registry,
    ) -> bool {
        let (id, worker) = match result {
            Ok(result) => result,
            Err(error) => {
                warn!(%error, "broker input task failed; closing connection");
                return false;
            }
        };
        if let Some(next) = self.pending.get_mut(&id).and_then(VecDeque::pop_front) {
            if let Some(session) = registry.get(id) {
                self.start(session, next, worker);
                return true;
            }
        }
        self.pending.remove(&id);
        true
    }

    async fn cancel(&mut self) {
        self.cancelled.store(true, Ordering::Release);
        self.pending.clear();
        // Aborting spawn_blocking is insufficient; join cooperative workers.
        while let Some(result) = self.tasks.join_next().await {
            if let Err(error) = result {
                warn!(%error, "broker input task join error");
            }
        }
    }
}

impl Drop for ConnectionInput {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
    }
}
/// Bound pending control payloads while one ordered worker is busy. Socket
/// backpressure still applies when this budget is exhausted.
const CONTROL_REQUEST_QUEUE_MAX_BYTES: usize = 4 * 1024 * 1024;
const CONTROL_REQUEST_QUEUE_CAPACITY: usize =
    CONTROL_REQUEST_QUEUE_MAX_BYTES / crate::codec::MAX_CONTROL_REQUEST_PAYLOAD as usize;

struct ConnectionSubscriptions(HashMap<Uuid, JoinHandle<()>>);

/// The ordered control worker owns the map; no lock or writer permit is held
/// while joining. Abort also wakes a producer blocked on its response barrier
/// or a full output queue. Already enqueued frames are not retracted.
async fn retire_forwarder(subs: &mut HashMap<Uuid, JoinHandle<()>>, id: Uuid) {
    if let Some(handle) = subs.remove(&id) {
        handle.abort();
        if let Err(error) = handle.await {
            if !error.is_cancelled() {
                warn!(%id, %error, "retired output forwarder failed");
            }
        }
    }
}

impl Drop for ConnectionSubscriptions {
    fn drop(&mut self) {
        for (_, handle) in self.0.drain() {
            handle.abort();
        }
    }
}

/// Private successful-write acknowledgement for a control boundary. A
/// subscription forwarder waits on this instead of treating queue insertion as
/// a socket-ordering barrier.
struct QueuedControl {
    frame: Frame,
    written: Option<oneshot::Sender<()>>,
}

impl QueuedControl {
    fn plain(frame: Frame) -> Self {
        Self {
            frame,
            written: None,
        }
    }

    fn response_with_barrier(response: ControlResponse) -> (Self, oneshot::Receiver<()>) {
        let (written, barrier) = oneshot::channel();
        (
            Self {
                frame: Frame::ControlResponse(response),
                written: Some(written),
            },
            barrier,
        )
    }
}

struct SocketBindUmaskGuard {
    previous_umask: libc::mode_t,
    _mutex_guard: MutexGuard<'static, ()>,
}

impl SocketBindUmaskGuard {
    fn acquire() -> Self {
        let mutex_guard = match SOCKET_BIND_UMASK_MUTEX.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let previous_umask = unsafe { libc::umask(OWNER_ONLY_SOCKET_UMASK) };
        Self {
            previous_umask,
            _mutex_guard: mutex_guard,
        }
    }
}

impl Drop for SocketBindUmaskGuard {
    fn drop(&mut self) {
        unsafe { libc::umask(self.previous_umask) };
    }
}

pub struct ServerConfig {
    pub socket_path: PathBuf,
    pub router: Arc<SessionRouter>,
    /// Required for `subscribe`/`unsubscribe`: the connection layer needs
    /// the live `Session` to attach to its `OutputBus`. The router could
    /// also reach the registry indirectly, but plumbing it explicitly
    /// keeps the streaming-path dependency obvious.
    pub registry: Arc<Registry>,
    /// Async-event fanout. Every accepted connection subscribes here so
    /// lifecycle events (`session_started`, `session_exited`,
    /// `session_resized`, `snapshot_invalidated`) reach every connected
    /// client. This is the same sender held by the registry, by every
    /// session's reaper, and by the router's resize path — see
    /// [`crate::session::EventSender`].
    pub events: EventSender,
    /// Override each per-connection writer queue depth. `None` → use the
    /// production default (1024). Only set this in tests that need small
    /// control/output queues to trigger backpressure quickly.
    pub writer_queue_capacity: Option<usize>,
}

pub struct Server {
    socket_path: PathBuf,
    shutdown_tx: watch::Sender<bool>,
    accept_task: JoinHandle<()>,
}

impl Server {
    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    pub async fn shutdown(self) {
        let _ = self.shutdown_tx.send(true);
        if let Err(e) = self.accept_task.await {
            warn!(error = %e, "broker accept task join error");
        }
        let _ = std::fs::remove_file(&self.socket_path);
    }
}

/// Resolves the canonical broker socket path, matching docs/broker-protocol.md.
pub fn default_socket_path() -> PathBuf {
    if let Some(rt) = std::env::var_os("XDG_RUNTIME_DIR") {
        let mut p = PathBuf::from(rt);
        p.push("wolfpack-broker.sock");
        return p;
    }
    let mut p = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    p.push(".wolfpack");
    p.push("broker.sock");
    p
}

pub async fn start(config: ServerConfig) -> io::Result<Server> {
    let ServerConfig {
        socket_path,
        router,
        registry,
        events,
        writer_queue_capacity,
    } = config;
    let writer_queue_capacity_override = writer_queue_capacity;

    if let Some(parent) = socket_path.parent() {
        if !parent.as_os_str().is_empty() {
            prepare_socket_parent(parent)?;
        }
    }
    prepare_socket_path(&socket_path).await?;

    // Set umask to 0o077 before bind so the kernel creates the socket file
    // with mode 0o600 directly, eliminating the TOCTOU window between bind
    // and the chmod below. Restore umask immediately after bind.
    let umask_guard = SocketBindUmaskGuard::acquire();
    let bind_result = UnixListener::bind(&socket_path);
    drop(umask_guard);
    let listener = bind_result?;
    // Belt-and-suspenders: also chmod in case of an unusual kernel that does
    // not honour umask for Unix sockets.
    std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600))?;
    info!(socket = %socket_path.display(), "broker listening");

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let accept_task = tokio::spawn(accept_loop(
        listener,
        router,
        registry,
        events,
        writer_queue_capacity_override,
        shutdown_rx,
    ));

    Ok(Server {
        socket_path,
        shutdown_tx,
        accept_task,
    })
}

fn prepare_socket_parent(parent: &Path) -> io::Result<()> {
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(OWNER_ONLY_SOCKET_DIR_MODE)
        .create(parent)?;

    let metadata = std::fs::metadata(parent)?;
    let euid = unsafe { libc::geteuid() };
    if metadata.uid() != euid || metadata.permissions().mode() & GROUP_OR_OTHER_WRITE_BITS != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "refusing insecure socket parent {}: expected effective uid {euid} and no group/other write permission",
                parent.display()
            ),
        ));
    }

    Ok(())
}

async fn prepare_socket_path(socket_path: &Path) -> io::Result<()> {
    let metadata = match std::fs::symlink_metadata(socket_path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if !metadata.file_type().is_socket() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!(
                "refusing to replace non-socket path {}",
                socket_path.display()
            ),
        ));
    }

    match UnixStream::connect(socket_path).await {
        Ok(stream) => {
            drop(stream);
            Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                format!("broker already listening at {}", socket_path.display()),
            ))
        }
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::ConnectionRefused | io::ErrorKind::NotFound
            ) =>
        {
            match std::fs::remove_file(socket_path) {
                Ok(()) => Ok(()),
                Err(remove_error) if remove_error.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(remove_error) => Err(remove_error),
            }
        }
        Err(error) => Err(error),
    }
}

async fn accept_loop(
    listener: UnixListener,
    router: Arc<SessionRouter>,
    registry: Arc<Registry>,
    events: EventSender,
    writer_queue_capacity: Option<usize>,
    mut shutdown: watch::Receiver<bool>,
) {
    let connection_slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        tokio::select! {
            biased;
            res = shutdown.changed() => {
                if res.is_err() || *shutdown.borrow() {
                    info!("broker shutdown requested; closing listener");
                    break;
                }
            }
            accept = listener.accept() => match accept {
                Ok((stream, _)) => {
                    let connection_permit = match Arc::clone(&connection_slots).try_acquire_owned() {
                        Ok(permit) => permit,
                        Err(_) => {
                            warn!(max_connections = MAX_CONNECTIONS, "broker connection cap reached; rejecting peer");
                            drop(stream);
                            continue;
                        }
                    };
                    let r = router.clone();
                    let reg = Arc::clone(&registry);
                    // Subscribe to events SYNCHRONOUSLY here, before the
                    // connection task is even scheduled, so a client that
                    // issues a request immediately after connect can't
                    // miss the event the request publishes. (The forwarder
                    // task later just drains this receiver.)
                    let event_rx = events.subscribe();
                    let conn_shutdown = shutdown.clone();
                    tokio::spawn(handle_connection(
                        stream,
                        r,
                        reg,
                        event_rx,
                        writer_queue_capacity,
                        conn_shutdown,
                        connection_permit,
                        #[cfg(test)]
                        None,
                    ));
                }
                Err(e) => {
                    error!(error = %e, "broker accept error");
                }
            },
        }
    }
}

async fn handle_connection(
    stream: UnixStream,
    router: Arc<SessionRouter>,
    registry: Arc<Registry>,
    event_rx: broadcast::Receiver<Event>,
    writer_queue_cap: Option<usize>,
    mut shutdown: watch::Receiver<bool>,
    _connection_permit: OwnedSemaphorePermit,
    #[cfg(test)] mut input_completed_for_test: Option<oneshot::Sender<()>>,
) {
    debug!("broker connection opened");
    let (mut read_half, write_half) = stream.into_split();

    // Control responses/global lifecycle events must not queue behind a PTY
    // redraw burst. The socket writer prioritises this queue over output.
    let control_queue_cap = writer_queue_cap.unwrap_or(CONTROL_QUEUE_CAPACITY);
    let output_queue_cap = writer_queue_cap.unwrap_or(WRITER_QUEUE_CAPACITY);
    let (writer_tx, writer_rx) = mpsc::channel::<QueuedControl>(control_queue_cap);
    let (output_tx, output_rx) = mpsc::channel::<Frame>(output_queue_cap);
    let mut writer_task = tokio::spawn(connection_writer(
        write_half,
        writer_rx,
        output_rx,
        control_queue_cap,
        output_queue_cap,
    ));
    let mut input = ConnectionInput::new();

    // Drain async lifecycle events into this connection's writer queue.
    // Started here (not inside `accept_loop`) so the receiver was already
    // attached at accept time — between accept and this spawn, events go
    // into the broadcast buffer rather than being lost.
    let event_writer_tx = writer_tx.clone();
    let event_task = tokio::spawn(forward_events(event_rx, event_writer_tx));

    // One ordered control worker preserves response and subscription operation
    // order, but cannot prevent the read loop from enqueueing keyboard input.
    let (request_tx, request_rx) = mpsc::channel(CONTROL_REQUEST_QUEUE_CAPACITY);
    let control_task = tokio::spawn(handle_control_requests(
        request_rx,
        router,
        Arc::clone(&registry),
        writer_tx.clone(),
        output_tx.clone(),
    ));

    'connection: loop {
        // read_exact retains partial header/payload bytes inside this future.
        // Keep it pinned across input completions; only connection teardown may
        // cancel it. There is still just one frame read, with no read-ahead queue.
        let frame_read = read_frame_async(&mut read_half);
        tokio::pin!(frame_read);
        let frame = loop {
            tokio::select! {
                biased;
                res = shutdown.changed() => {
                    if res.is_err() || *shutdown.borrow() {
                        debug!("broker connection draining due to shutdown");
                        break 'connection;
                    }
                }
                _ = &mut writer_task => break 'connection,
                Some(result) = input.tasks.join_next(), if !input.tasks.is_empty() => {
                    if !input.completed(result, &registry) { break 'connection; }
                    #[cfg(test)]
                    if let Some(completed) = input_completed_for_test.take() { let _ = completed.send(()); }
                }
                frame = &mut frame_read => break frame,
            }
        };
        match frame {
            Ok(frame) => {
                let dispatched = tokio::select! {
                    biased;
                    _ = shutdown.changed() => false,
                    _ = &mut writer_task => false,
                    dispatched = dispatch_frame(frame, &request_tx, &mut input, &registry) => dispatched,
                };
                if !dispatched {
                    // Closed worker, invalid direction or exhausted input admission.
                    break;
                }
            }
            Err(CodecError::Io(e))
                if matches!(
                    e.kind(),
                    io::ErrorKind::UnexpectedEof
                        | io::ErrorKind::ConnectionReset
                        | io::ErrorKind::BrokenPipe
                ) =>
            {
                debug!(error = %e, "broker connection closed by peer");
                break;
            }
            Err(e) => {
                warn!(error = %e, "broker connection error; dropping connection");
                break;
            }
        }
    }

    // Tear down per-session/event forwarders and discard connection-owned
    // input/output. Session lifetime and replay rings remain broker-owned.
    // Abort drops the subscription owner and discards queued requests. A
    // spawn_blocking operation already running finishes, but its result is
    // dropped: no response or replacement forwarder can outlive this worker.
    input.cancelled.store(true, Ordering::Release);
    control_task.abort();
    let _ = control_task.await;
    drop(request_tx);
    event_task.abort();
    input.cancel().await;
    drop(writer_tx);
    drop(output_tx);
    // A peer that stopped reading must not pin its socket/connection permit.
    // Teardown discards connection-local output, not durable session output.
    if !writer_task.is_finished() {
        writer_task.abort();
        let _ = writer_task.await;
    }
}

/// Drain the per-connection event receiver into the writer queue. Logs
/// and continues on lag (events are best-effort by protocol contract);
/// returns when the broadcast channel closes or the writer queue dies.
async fn forward_events(
    mut rx: broadcast::Receiver<Event>,
    writer_tx: mpsc::Sender<QueuedControl>,
) {
    loop {
        match rx.recv().await {
            Ok(ev) => {
                if writer_tx
                    .send(QueuedControl::plain(Frame::Event(ev)))
                    .await
                    .is_err()
                {
                    return;
                }
            }
            Err(broadcast::error::RecvError::Closed) => return,
            Err(broadcast::error::RecvError::Lagged(n)) => {
                warn!(
                    lagged = n,
                    "event forwarder lagged broadcast; dropped events on this connection"
                );
            }
        }
    }
}

fn record_queue_high_water(queue: &'static str, depth: usize) {
    let metric = if queue == "control" {
        &CONTROL_QUEUE_HIGH_WATER
    } else {
        &OUTPUT_QUEUE_HIGH_WATER
    };
    let mut previous = metric.load(Ordering::Relaxed);
    while depth > previous {
        match metric.compare_exchange_weak(previous, depth, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => {
                debug!(
                    metric = "broker_queue_high_water",
                    queue, depth, "broker queue high-water increased"
                );
                break;
            }
            Err(actual) => previous = actual,
        }
    }
}

async fn connection_writer(
    mut w: tokio::net::unix::OwnedWriteHalf,
    mut control_rx: mpsc::Receiver<QueuedControl>,
    mut output_rx: mpsc::Receiver<Frame>,
    control_queue_cap: usize,
    output_queue_cap: usize,
) {
    const MAX_CONTROL_BURST: usize = 8;
    let mut control_streak = 0usize;
    loop {
        // Control remains prioritised, but a sustained event/response stream
        // yields after a bounded burst so terminal output cannot starve.
        if control_streak >= MAX_CONTROL_BURST {
            if let Ok(frame) = output_rx.try_recv() {
                record_queue_high_water("output", output_queue_cap - output_rx.capacity() + 1);
                if let Err(error) = write_frame_async(&mut w, &frame).await {
                    warn!(%error, "broker writer failed; closing connection");
                    return;
                }
                control_streak = 0;
                continue;
            }
        }
        let (is_control, frame, written) = tokio::select! {
            biased;
            Some(control) = control_rx.recv() => (true, control.frame, control.written),
            Some(frame) = output_rx.recv() => (false, frame, None),
            else => return,
        };
        record_queue_high_water(
            if is_control { "control" } else { "output" },
            if is_control {
                control_queue_cap - control_rx.capacity() + 1
            } else {
                output_queue_cap - output_rx.capacity() + 1
            },
        );
        if let Err(error) = write_frame_async(&mut w, &frame).await {
            // Dropping `written` makes boundary forwarders stop without
            // emitting output after a failed response write.
            warn!(%error, "broker writer failed; closing connection");
            return;
        }
        if let Some(written) = written {
            let _ = written.send(());
        }
        control_streak = if is_control { control_streak + 1 } else { 0 };
    }
}

/// Returns `false` on closed workers, exhausted input admission or invalid
/// direction, so the caller fail-closes rather than enqueueing dead work.
async fn dispatch_frame(
    frame: Frame,
    request_tx: &mpsc::Sender<ControlRequest>,
    input: &mut ConnectionInput,
    registry: &Registry,
) -> bool {
    match frame {
        Frame::ControlRequest(req) => request_tx.send(req).await.is_ok(),
        Frame::InputBinary(inp) => {
            if input.submit(inp, registry) {
                true
            } else {
                warn!("broker input admission exhausted; closing connection without replay");
                false
            }
        }
        Frame::ControlResponse(_) | Frame::OutputBinary(_) | Frame::Event(_) => {
            // Spec: these flow broker→client only. Receiving one from a client
            // is a protocol violation. Match the symmetric TS-side behavior
            // (`src/broker/client.ts` drops the connection on the inverse case)
            // by signalling the read loop to tear down — reconnect can recover.
            warn!("broker received outbound-only frame from client; dropping connection");
            false
        }
    }
}

async fn handle_control_requests(
    mut requests: mpsc::Receiver<ControlRequest>,
    router: Arc<SessionRouter>,
    registry: Arc<Registry>,
    writer_tx: mpsc::Sender<QueuedControl>,
    output_tx: mpsc::Sender<Frame>,
) {
    // Dropping this owner on normal exit OR cancellation aborts all forwarders.
    let mut subs = ConnectionSubscriptions(HashMap::new());
    while let Some(req) = requests.recv().await {
        let sent = match req.method.as_str() {
            methods::SNAPSHOT_SUBSCRIBE => {
                handle_snapshot_subscribe(req, &registry, &writer_tx, &output_tx, &mut subs.0).await
            }
            methods::SNAPSHOT_SUBSCRIBE_ANSI => {
                handle_snapshot_subscribe_ansi(req, &registry, &writer_tx, &output_tx, &mut subs.0)
                    .await
            }
            methods::SUBSCRIBE => {
                handle_subscribe(req, &registry, &writer_tx, &output_tx, &mut subs.0).await
            }
            methods::UNSUBSCRIBE => handle_unsubscribe(req, &writer_tx, &mut subs.0).await,
            _ => {
                let router = Arc::clone(&router);
                let id = req.id;
                let response = match tokio::task::spawn_blocking(move || router.handle(req)).await {
                    Ok(response) => response,
                    Err(error) => ControlResponse::err(
                        id,
                        ProtocolError {
                            code: ErrorCode::InternalError,
                            message: format!("request task failed: {error}"),
                        },
                    ),
                };
                send_response(&writer_tx, response).await
            }
        };
        if !sent {
            break;
        }
    }
}

fn invalid_request(id: u64, message: String) -> ControlResponse {
    ControlResponse::err(
        id,
        ProtocolError {
            code: ErrorCode::InvalidRequest,
            message,
        },
    )
}

/// Atomically snapshot terminal state and establish the connection-local
/// replay/live subscription before releasing the terminal ordering lock.
async fn handle_snapshot_subscribe(
    req: ControlRequest,
    registry: &Arc<Registry>,
    writer_tx: &mpsc::Sender<QueuedControl>,
    output_tx: &mpsc::Sender<Frame>,
    subs: &mut HashMap<Uuid, JoinHandle<()>>,
) -> bool {
    let params: SnapshotParams = match req.parse_params() {
        Ok(params) => params,
        Err(error) => {
            let message = format!("snapshot_subscribe params: {error}");
            return send_response(writer_tx, invalid_request(req.id, message)).await;
        }
    };
    let cut = AttachCutRequest {
        id: req.id,
        method: methods::SNAPSHOT_SUBSCRIBE,
        params,
    };
    establish_attach_cut(
        cut,
        registry,
        writer_tx,
        output_tx,
        subs,
        |snapshot, sub| {
            Ok(ResponsePayload::SnapshotSubscribe {
                snapshot,
                current_seq: sub.current_seq,
                replay_truncated: sub.replay_truncated,
            })
        },
    )
    .await
}

/// `snapshot_subscribe` with the snapshot rendered to budgeted ANSI prefill
/// bytes on the broker, so the relay neither parses per-cell JSON nor renders.
async fn handle_snapshot_subscribe_ansi(
    req: ControlRequest,
    registry: &Arc<Registry>,
    writer_tx: &mpsc::Sender<QueuedControl>,
    output_tx: &mpsc::Sender<Frame>,
    subs: &mut HashMap<Uuid, JoinHandle<()>>,
) -> bool {
    let params: SnapshotAnsiParams = match req.parse_params() {
        Ok(params) => params,
        Err(error) => {
            let message = format!("snapshot_subscribe_ansi params: {error}");
            return send_response(writer_tx, invalid_request(req.id, message)).await;
        }
    };
    if params.max_bytes > MAX_ANSI_PREFILL_BYTES {
        let message = format!(
            "snapshot_subscribe_ansi params: max_bytes {} exceeds {MAX_ANSI_PREFILL_BYTES}",
            params.max_bytes
        );
        return send_response(writer_tx, invalid_request(req.id, message)).await;
    }
    let max_bytes = params.max_bytes as usize;
    let cut = AttachCutRequest {
        id: req.id,
        method: methods::SNAPSHOT_SUBSCRIBE_ANSI,
        params: params.snapshot,
    };
    establish_attach_cut(
        cut,
        registry,
        writer_tx,
        output_tx,
        subs,
        move |snapshot, sub| {
            let rendered = render_snapshot_ansi_budgeted(&snapshot, max_bytes);
            check_ansi_prefill_size(rendered.bytes.len())?;
            Ok(ResponsePayload::SnapshotSubscribeAnsi {
                seq: snapshot.seq,
                current_seq: sub.current_seq,
                replay_truncated: sub.replay_truncated,
                cols: snapshot.cols,
                rows: snapshot.rows,
                cursor: snapshot.cursor.clone(),
                modes: snapshot.modes.clone(),
                title: snapshot.title.clone(),
                ansi_base64: base64::encode(&rendered.bytes),
                trimmed_lines: rendered.trimmed_lines as u64,
            })
        },
    )
    .await
}

/// Only an oversized visible screen can exceed the budget. Refuse it with a
/// distinct code (clients fall back to the JSON cut) rather than emit a
/// response frame the writer cannot encode.
fn check_ansi_prefill_size(len: usize) -> Result<(), ProtocolError> {
    if len <= MAX_ANSI_PREFILL_BYTES as usize {
        return Ok(());
    }
    Err(ProtocolError {
        code: ErrorCode::PrefillTooLarge,
        message: format!(
            "rendered visible screen ({len} bytes) exceeds the {MAX_ANSI_PREFILL_BYTES}-byte prefill limit"
        ),
    })
}

fn internal_error(message: String) -> ProtocolError {
    ProtocolError {
        code: ErrorCode::InternalError,
        message,
    }
}

struct AttachCutRequest {
    id: u64,
    method: &'static str,
    params: SnapshotParams,
}

/// Shared atomic cut for the snapshot-subscribe methods: capture the snapshot
/// and the replay/live subscription under the terminal lock, build the
/// response off the async runtime, then start forwarding only after that
/// response is written. A `build` failure drops the provisional subscription
/// and leaves any previous one on this connection untouched.
async fn establish_attach_cut(
    cut: AttachCutRequest,
    registry: &Arc<Registry>,
    writer_tx: &mpsc::Sender<QueuedControl>,
    output_tx: &mpsc::Sender<Frame>,
    subs: &mut HashMap<Uuid, JoinHandle<()>>,
    build: impl FnOnce(Arc<Snapshot>, &Subscription) -> Result<ResponsePayload, ProtocolError>
        + Send
        + 'static,
) -> bool {
    let AttachCutRequest { id, method, params } = cut;
    if let Err(message) = validate_snapshot_target_cols(params.target_cols) {
        return send_response(
            writer_tx,
            invalid_request(id, format!("{method} params: {message}")),
        )
        .await;
    }
    if !subs.contains_key(&params.session_id) && subs.len() >= MAX_SUBSCRIPTIONS_PER_CONNECTION {
        return send_response(
            writer_tx,
            ControlResponse::err(
                id,
                ProtocolError {
                    code: ErrorCode::InternalError,
                    message: format!(
                        "connection subscription cap ({MAX_SUBSCRIPTIONS_PER_CONNECTION}) reached"
                    ),
                },
            ),
        )
        .await;
    }
    let session = match registry.get(params.session_id) {
        Some(session) => session,
        None => return send_response(writer_tx, unknown_session(id, params.session_id)).await,
    };
    let registry = Arc::clone(registry);
    let result = tokio::task::spawn_blocking(move || {
        // Own the registry and acquire inside the closure: cancellation of the
        // awaiting task must not release this permit while work is still running.
        let _permit = registry
            .try_acquire_snapshot()
            .ok_or_else(|| internal_error(SNAPSHOT_CONCURRENCY_LIMIT_MESSAGE.to_string()))?;
        let (snapshot, sub) = session
            .snapshot_and_subscribe(params.scrollback_lines, params.target_cols)
            .map_err(|error| internal_error(format!("terminal snapshot failed: {error}")))?;
        let payload = build(snapshot, &sub)?;
        Ok::<_, ProtocolError>((payload, sub))
    })
    .await
    .map_err(|error| internal_error(format!("terminal snapshot task failed: {error}")))
    .and_then(|result| result);
    let (payload, sub) = match result {
        Ok(result) => result,
        Err(error) => return send_response(writer_tx, ControlResponse::err(id, error)).await,
    };
    retire_forwarder(subs, params.session_id).await;
    let Some(response_written) =
        send_response_with_barrier(writer_tx, ControlResponse::ok(id, payload)).await
    else {
        return false;
    };
    let session_id = params.session_id;
    // Do not await the socket write in this dispatcher: unsubscribe,
    // replacement, shutdown and input must remain responsive while a slow peer
    // is blocked. The subscription map owns this waiting task for cancellation.
    let handle = tokio::spawn(forward_after_response_written(
        response_written,
        session_id,
        sub.replay,
        sub.receiver,
        output_tx.clone(),
    ));
    subs.insert(session_id, handle);
    true
}

/// Subscribe to a session's live output. The protocol contract is:
///   1. respond with `current_seq` so the client knows the seq watermark
///      at attach time;
///   2. AFTER the response, deliver replay frames (chunks already in the
///      ring whose seq > since_seq);
///   3. then live `output_binary` frames as the drainer publishes them.
///
/// The forwarder task below is spawned only after the response enters the
/// prioritised control queue, so it reaches the socket before replay/live
/// frames from the separate output queue.
async fn handle_subscribe(
    req: ControlRequest,
    registry: &Arc<Registry>,
    writer_tx: &mpsc::Sender<QueuedControl>,
    output_tx: &mpsc::Sender<Frame>,
    subs: &mut HashMap<Uuid, JoinHandle<()>>,
) -> bool {
    let id = req.id;
    let params: SubscribeParams = match req.parse_params() {
        Ok(p) => p,
        Err(e) => {
            return send_response(
                writer_tx,
                ControlResponse::err(
                    id,
                    ProtocolError {
                        code: ErrorCode::InvalidRequest,
                        message: format!("subscribe params: {e}"),
                    },
                ),
            )
            .await;
        }
    };
    if !subs.contains_key(&params.session_id) && subs.len() >= MAX_SUBSCRIPTIONS_PER_CONNECTION {
        return send_response(
            writer_tx,
            ControlResponse::err(
                id,
                ProtocolError {
                    code: ErrorCode::InternalError,
                    message: format!(
                        "connection subscription cap ({MAX_SUBSCRIPTIONS_PER_CONNECTION}) reached"
                    ),
                },
            ),
        )
        .await;
    }
    let session = match registry.get(params.session_id) {
        Some(s) => s,
        None => {
            return send_response(writer_tx, unknown_session(id, params.session_id)).await;
        }
    };

    let bus = session.output_bus();
    let sub = bus.subscribe(params.since_seq);

    retire_forwarder(subs, params.session_id).await;

    let Some(response_written) = send_response_with_barrier(
        writer_tx,
        ControlResponse::ok(
            id,
            ResponsePayload::Subscribe {
                ok: true,
                current_seq: sub.current_seq,
                replay_truncated: sub.replay_truncated,
            },
        ),
    )
    .await
    else {
        return false;
    };

    let session_id = params.session_id;
    let handle = tokio::spawn(forward_after_response_written(
        response_written,
        session_id,
        sub.replay,
        sub.receiver,
        output_tx.clone(),
    ));
    subs.insert(session_id, handle);
    true
}

async fn handle_unsubscribe(
    req: ControlRequest,
    writer_tx: &mpsc::Sender<QueuedControl>,
    subs: &mut HashMap<Uuid, JoinHandle<()>>,
) -> bool {
    let id = req.id;
    let params: UnsubscribeParams = match req.parse_params() {
        Ok(p) => p,
        Err(e) => {
            return send_response(
                writer_tx,
                ControlResponse::err(
                    id,
                    ProtocolError {
                        code: ErrorCode::InvalidRequest,
                        message: format!("unsubscribe params: {e}"),
                    },
                ),
            )
            .await;
        }
    };

    // Idempotent, including after a replacement: prior producers were
    // joined at displacement, so no detached handle can outlive this OK.
    retire_forwarder(subs, params.session_id).await;

    send_response(
        writer_tx,
        ControlResponse::ok(id, ResponsePayload::Unsubscribe { ok: true }),
    )
    .await
}

/// Queue one PTY read, merging contiguous seqs into a bounded socket frame.
fn enqueue_output_chunk(
    pending: &mut VecDeque<OutputFrame>,
    pending_bytes: &mut usize,
    session_id: Uuid,
    chunk: OutputChunk,
) {
    *pending_bytes += chunk.data.len();
    if let Some(last) = pending.back_mut() {
        if last.seq.checked_add(1) == Some(chunk.seq)
            && last.data.len() + chunk.data.len() <= OUTPUT_FRAME_COALESCE_MAX_BYTES
        {
            last.seq = chunk.seq;
            Arc::make_mut(&mut last.data).extend_from_slice(&chunk.data);
            return;
        }
    }
    pending.push_back(chunk_to_frame(session_id, chunk));
}

async fn notify_subscription_lag(output_tx: &mpsc::Sender<Frame>, session_id: Uuid, lagged: u64) {
    warn!(
        %session_id,
        lagged,
        "subscription forwarder lagged broadcast; notifying client to re-subscribe"
    );
    // This event is an output-stream barrier: queue it behind every output
    // frame already accepted for the connection. The client can then resume
    // from its last delivered seq without older frames arriving afterward.
    let _ = output_tx
        .send(Frame::Event(crate::protocol::Event::SubscriptionDropped {
            session_id,
            lagged,
        }))
        .await;
}

/// One forwarder task per (connection, session) subscription. Replay and live
/// chunks share a bounded local queue. Crucially, this task continues draining
/// the broadcast receiver while the per-connection writer is backpressured;
/// otherwise 256 tiny PTY reads can overflow the broadcast channel before the
/// Unix socket drains, forcing a replay-truncated reconnect loop.
async fn forward_output(
    session_id: Uuid,
    replay: Vec<OutputChunk>,
    mut rx: tokio::sync::broadcast::Receiver<OutputChunk>,
    output_tx: mpsc::Sender<Frame>,
) {
    let mut pending = VecDeque::new();
    let mut pending_bytes = 0;
    for chunk in replay {
        enqueue_output_chunk(&mut pending, &mut pending_bytes, session_id, chunk);
    }
    let mut receiver_closed = false;

    loop {
        if pending.is_empty() {
            if receiver_closed {
                return;
            }
            match rx.recv().await {
                Ok(chunk) => {
                    enqueue_output_chunk(&mut pending, &mut pending_bytes, session_id, chunk);
                    continue;
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    notify_subscription_lag(&output_tx, session_id, n).await;
                    return;
                }
            }
        }

        // Once the local byte cap is reached, apply backpressure by draining a
        // coalesced frame before accepting more. If the producer remains too
        // fast, the broadcast channel surfaces an exact Lagged count as before.
        if receiver_closed || pending_bytes >= OUTPUT_FORWARD_BUFFER_MAX_BYTES {
            let Some(frame) = pending.pop_front() else {
                continue;
            };
            pending_bytes -= frame.data.len();
            if output_tx.send(Frame::OutputBinary(frame)).await.is_err() {
                return;
            }
            continue;
        }

        tokio::select! {
            received = rx.recv() => match received {
                Ok(chunk) => {
                    enqueue_output_chunk(&mut pending, &mut pending_bytes, session_id, chunk);
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                    receiver_closed = true;
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    notify_subscription_lag(&output_tx, session_id, n).await;
                    return;
                }
            },
            permit = output_tx.reserve() => {
                let Ok(permit) = permit else {
                    return;
                };
                let Some(frame) = pending.pop_front() else {
                    continue;
                };
                pending_bytes -= frame.data.len();
                permit.send(Frame::OutputBinary(frame));
            }
        }
    }
}

fn chunk_to_frame(session_id: Uuid, chunk: OutputChunk) -> OutputFrame {
    // Ring, replay, broadcast, connection queue and codec framing all retain
    // the same immutable allocation; fanout clones only the Arc.
    OutputFrame {
        session_id,
        seq: chunk.seq,
        data: chunk.data,
    }
}

async fn send_response(writer_tx: &mpsc::Sender<QueuedControl>, resp: ControlResponse) -> bool {
    writer_tx
        .send(QueuedControl::plain(Frame::ControlResponse(resp)))
        .await
        .is_ok()
}

async fn send_response_with_barrier(
    writer_tx: &mpsc::Sender<QueuedControl>,
    response: ControlResponse,
) -> Option<oneshot::Receiver<()>> {
    let (queued, barrier) = QueuedControl::response_with_barrier(response);
    writer_tx.send(queued).await.ok()?;
    Some(barrier)
}

async fn forward_after_response_written(
    barrier: oneshot::Receiver<()>,
    session_id: Uuid,
    replay: Vec<OutputChunk>,
    receiver: tokio::sync::broadcast::Receiver<OutputChunk>,
    output_tx: mpsc::Sender<Frame>,
) {
    if barrier.await.is_ok() {
        forward_output(session_id, replay, receiver, output_tx).await;
    }
}

fn unknown_session(id: u64, session_id: Uuid) -> ControlResponse {
    ControlResponse::err(
        id,
        ProtocolError {
            code: ErrorCode::UnknownSession,
            message: format!("unknown session: {session_id}"),
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Status;
    use crate::registry::{CreateOptions, MAX_CONCURRENT_SNAPSHOTS};
    use serde_json::json;

    const TEST_BASELINE_UMASK: libc::mode_t = 0o022;

    struct TestUmaskRestore(libc::mode_t);

    fn lock_umask_for_test() -> MutexGuard<'static, ()> {
        match SOCKET_BIND_UMASK_MUTEX.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    impl TestUmaskRestore {
        fn set(umask: libc::mode_t) -> Self {
            let _guard = lock_umask_for_test();
            Self(unsafe { libc::umask(umask) })
        }
    }

    impl Drop for TestUmaskRestore {
        fn drop(&mut self) {
            let _guard = lock_umask_for_test();
            unsafe { libc::umask(self.0) };
        }
    }

    fn current_process_umask() -> libc::mode_t {
        let _guard = lock_umask_for_test();
        let current = unsafe { libc::umask(OWNER_ONLY_SOCKET_UMASK) };
        unsafe { libc::umask(current) };
        current
    }

    #[test]
    fn socket_bind_umask_guard_serializes_and_restores_process_umask() {
        let _restore_test_umask = TestUmaskRestore::set(TEST_BASELINE_UMASK);
        {
            let _guard = SocketBindUmaskGuard::acquire();
            assert!(matches!(
                SOCKET_BIND_UMASK_MUTEX.try_lock(),
                Err(std::sync::TryLockError::WouldBlock)
            ));
        }
        assert_eq!(current_process_umask(), TEST_BASELINE_UMASK);
    }

    #[tokio::test]
    async fn replacements_retire_every_displaced_forwarder_without_a_socket_write() {
        let (events, _) = broadcast::channel::<Event>(16);
        let registry = Arc::new(Registry::new(events));
        let session = registry
            .create(CreateOptions {
                name: None,
                cwd: "/tmp".into(),
                command: vec!["sleep".into(), "5".into()],
                env: vec![],
                cols: 80,
                rows: 24,
            })
            .unwrap();
        let id = session.id();
        let mut subs = HashMap::new();
        let (control, mut replies) = mpsc::channel(8);
        let (output, _frames) = mpsc::channel(1);
        let mut probes = Vec::new();
        for (n, method) in [
            methods::SUBSCRIBE,
            methods::SNAPSHOT_SUBSCRIBE,
            methods::SNAPSHOT_SUBSCRIBE_ANSI,
            methods::SUBSCRIBE,
            methods::UNSUBSCRIBE,
        ]
        .into_iter()
        .enumerate()
        {
            let r = ControlRequest {
                id: n as u64,
                method: method.into(),
                params: if method == methods::SNAPSHOT_SUBSCRIBE_ANSI {
                    json!({"session_id":id,"max_bytes":8192})
                } else {
                    json!({"session_id":id})
                },
            };
            let ok = match method {
                methods::SUBSCRIBE => {
                    handle_subscribe(r, &registry, &control, &output, &mut subs).await
                }
                methods::SNAPSHOT_SUBSCRIBE => {
                    handle_snapshot_subscribe(r, &registry, &control, &output, &mut subs).await
                }
                methods::SNAPSHOT_SUBSCRIBE_ANSI => {
                    handle_snapshot_subscribe_ansi(r, &registry, &control, &output, &mut subs).await
                }
                _ => handle_unsubscribe(r, &control, &mut subs).await,
            };
            assert!(ok);
            let reply = replies.try_recv().unwrap();
            assert!(matches!(reply.frame, Frame::ControlResponse(r) if r.status == Status::Ok));
            // Keep every write barrier unresolved. Retirement waits on the
            // cancelled task, never on the writer's acknowledgment.
            probes.push((subs.get(&id).map(|h| h.abort_handle()), reply.written));
            assert!(
                probes[..n]
                    .iter()
                    .all(|(p, _)| p.as_ref().unwrap().is_finished()),
                "displaced producer still running after {method}"
            );
        }
        session.kill(libc::SIGKILL).unwrap();
        session.wait_for_exit(std::time::Duration::from_secs(5));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn unsubscribe_ok_waits_for_an_executing_producer_poll() {
        use std::future::{poll_fn, Future};
        use std::task::Poll;
        use std::time::Duration;

        // A cancellation request cannot interrupt synchronous work in a
        // running poll. Gate that poll, not the socket writer or a timer.
        let (started, running) = oneshot::channel();
        let (release, gate) = std::sync::mpsc::channel();
        let producer = tokio::spawn(async move {
            started.send(()).unwrap();
            gate.recv_timeout(Duration::from_secs(5))
                .expect("release poll");
        });
        running.await.unwrap();
        let id = Uuid::new_v4();
        let probe = producer.abort_handle();
        let mut subs = HashMap::from([(id, producer)]);
        let (control, mut replies) = mpsc::channel(2);
        let request = |n| ControlRequest {
            id: n,
            method: methods::UNSUBSCRIBE.to_owned(),
            params: serde_json::json!({"session_id": id}),
        };
        let mut detach = Box::pin(handle_unsubscribe(request(1), &control, &mut subs));
        let first = poll_fn(|cx| Poll::Ready(detach.as_mut().poll(cx))).await;
        assert!(
            first.is_pending(),
            "OK became available inside a still-running producer poll"
        );
        assert!(replies.try_recv().is_err());
        release.send(()).unwrap();
        assert!(detach.await);
        assert!(probe.is_finished());
        assert!(replies.try_recv().is_ok());
        assert!(handle_unsubscribe(request(2), &control, &mut subs).await);
        assert!(replies.try_recv().is_ok());
    }

    #[tokio::test]
    async fn dropping_subscription_owner_aborts_forwarders() {
        let (finished, cancelled) = oneshot::channel::<()>();
        let forwarder = tokio::spawn(async move {
            let _finished = finished;
            std::future::pending::<()>().await;
        });
        let mut subs = ConnectionSubscriptions(HashMap::new());
        subs.0.insert(Uuid::new_v4(), forwarder);
        drop(subs);
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(5), cancelled)
                .await
                .expect("forwarder leaked on owner cancellation")
                .is_err()
        );
    }

    async fn fragmented_frame_survives_input_completion(split: usize) {
        use std::os::fd::{AsFd, AsRawFd};
        use std::time::Duration;
        use tokio::io::AsyncWriteExt;

        struct OwnedSession(Arc<Session>);
        impl Drop for OwnedSession {
            fn drop(&mut self) {
                let _ = self.0.kill(libc::SIGKILL);
                let _ = self.0.wait_for_exit(Duration::from_secs(5));
            }
        }
        let dir = tempfile::tempdir().expect("tempdir");
        let ready = dir.path().join("ready");
        let (events, _) = broadcast::channel::<Event>(16);
        let registry = Arc::new(Registry::new(events.clone()));
        let session = OwnedSession(
            registry
                .create(CreateOptions {
                    name: None,
                    cwd: "/tmp".into(),
                    command: vec![
                        "sh".into(),
                        "-c".into(),
                        format!("stty raw -echo; : > '{}'; exec sleep 30", ready.display()),
                    ],
                    env: vec![],
                    cols: 80,
                    rows: 24,
                })
                .expect("session"),
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while !ready.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("raw mode ready");

        let (mut client, server) = UnixStream::pair().expect("pair");
        // Observe kernel buffering without reading any bytes or copying the
        // decoder. This proves the incomplete prefix reached read_exact.
        let observed_read = server.as_fd().try_clone_to_owned().expect("dup read fd");
        let slots = Arc::new(Semaphore::new(1));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (completed_tx, mut completed_rx) = oneshot::channel();
        let task = tokio::spawn(handle_connection(
            server,
            Arc::new(SessionRouter::new(registry.clone(), events.clone())),
            registry,
            events.subscribe(),
            None,
            shutdown_rx,
            slots.clone().acquire_owned().await.expect("permit"),
            Some(completed_tx),
        ));
        write_frame_async(
            &mut client,
            &Frame::InputBinary(InputFrame {
                session_id: session.0.id(),
                data: vec![b'x'; MAX_INPUT_BINARY_PAYLOAD as usize - 16],
            }),
        )
        .await
        .expect("input");
        let request = ControlRequest {
            id: 77,
            method: methods::HELLO.into(),
            params: json!({}),
        };
        let mut encoded = Vec::new();
        crate::codec::write_frame(&mut encoded, &Frame::ControlRequest(request))
            .expect("encode hello");
        client
            .write_all(&encoded[..split])
            .await
            .expect("frame prefix");
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let mut unread: libc::c_int = 0;
                // SAFETY: the duplicate stays open; ioctl writes one c_int.
                assert_eq!(
                    unsafe { libc::ioctl(observed_read.as_raw_fd(), libc::FIONREAD, &mut unread) },
                    0
                );
                if unread == 0 {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("server did not consume partial frame");
        assert!(
            matches!(
                completed_rx.try_recv(),
                Err(oneshot::error::TryRecvError::Empty)
            ),
            "input completed before the partial read"
        );
        // Child exit lets the real input job finish. The bounded test-only
        // oneshot confirms the actual scheduler completion branch has run.
        session.0.kill(libc::SIGKILL).expect("release input write");
        tokio::time::timeout(Duration::from_secs(2), completed_rx)
            .await
            .expect("input completion timed out")
            .expect("completion branch missing");
        client
            .write_all(&encoded[split..])
            .await
            .expect("frame suffix");
        let response = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                match read_frame_async(&mut client).await {
                    Ok(Frame::ControlResponse(response)) if response.id == 77 => {
                        return Ok(response)
                    }
                    Ok(Frame::Event(_)) => continue,
                    other => {
                        return Err(format!(
                            "unexpected frame after input completion: {other:?}"
                        ))
                    }
                }
            }
        })
        .await;
        let _ = shutdown_tx.send(true);
        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("connection teardown")
            .expect("connection task");
        assert_eq!(
            response
                .expect("hello timed out after fragmented read")
                .expect("partial frame lost")
                .status,
            Status::Ok
        );
        assert_eq!(slots.available_permits(), 1);
    }

    #[tokio::test]
    async fn fragmented_header_survives_input_completion() {
        fragmented_frame_survives_input_completion(2).await;
    }

    #[tokio::test]
    async fn fragmented_payload_survives_input_completion() {
        fragmented_frame_survives_input_completion(5 + 10).await;
    }

    #[tokio::test]
    async fn blocked_input_connections_release_permits_on_disconnect_and_shutdown() {
        use std::time::Duration;
        let (events, _) = broadcast::channel::<Event>(16);
        let registry = Arc::new(Registry::new(events.clone()));
        let session = registry
            .create(CreateOptions {
                name: None,
                cwd: "/tmp".into(),
                command: vec![
                    "sh".into(),
                    "-c".into(),
                    "stty raw -echo; echo READY; exec sleep 30".into(),
                ],
                env: vec![],
                cols: 80,
                rows: 24,
            })
            .expect("session");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let snapshot = session.snapshot_terminal(None, None).expect("snapshot");
            let text: String = snapshot
                .visible_screen
                .iter()
                .flat_map(|line| line.cells.iter().map(|cell| cell.ch.as_ref()))
                .collect();
            if text.contains("READY") {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "raw-mode marker missing"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let permits = Arc::new(Semaphore::new(2));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let mut clients = Vec::new();
        let mut tasks = Vec::new();
        // The second connection waits on the writer mutex held by the first.
        for _ in 0..2 {
            let (mut client, server) = UnixStream::pair().expect("pair");
            tasks.push(tokio::spawn(handle_connection(
                server,
                Arc::new(SessionRouter::new(registry.clone(), events.clone())),
                registry.clone(),
                events.subscribe(),
                None,
                shutdown_rx.clone(),
                permits.clone().acquire_owned().await.expect("permit"),
                None,
            )));
            write_frame_async(
                &mut client,
                &Frame::InputBinary(InputFrame {
                    session_id: session.id(),
                    data: vec![b'x'; MAX_INPUT_BINARY_PAYLOAD as usize - 16],
                }),
            )
            .await
            .expect("blocked input");
            tokio::time::sleep(Duration::from_millis(100)).await;
            clients.push(client);
        }
        assert_eq!(permits.available_permits(), 0);
        drop(clients.pop()); // cancelled mutex waiter
        let waiter_released = tokio::time::timeout(Duration::from_secs(2), &mut tasks[1])
            .await
            .is_ok();
        shutdown_tx.send(true).expect("shutdown"); // cancelled PTY capacity waiter
        let writer_released = tokio::time::timeout(Duration::from_secs(2), &mut tasks[0])
            .await
            .is_ok();
        let alive = session.info().alive;
        // Always release the owned child, including on the pre-fix timeout.
        let _ = session.kill(libc::SIGKILL);
        let _ = session.wait_for_exit(Duration::from_secs(5));
        assert!(
            waiter_released,
            "disconnected mutex waiter retained connection permit"
        );
        assert!(
            writer_released,
            "shutdown retained blocked input connection permit"
        );
        assert!(alive, "connection teardown killed durable session");
        assert_eq!(permits.available_permits(), 2);
    }

    #[tokio::test]
    async fn saturated_input_closes_connection_and_discards_queued_bytes_without_killing_session() {
        use std::time::Duration;
        let dir = tempfile::tempdir().expect("tempdir");
        let ready = dir.path().join("ready");
        let (events, _) = broadcast::channel::<Event>(16);
        let registry = Arc::new(Registry::new(events.clone()));
        let session = registry
            .create(CreateOptions {
                name: None,
                cwd: "/tmp".into(),
                command: vec![
                    "sh".into(),
                    "-c".into(),
                    format!("stty raw -echo; : > '{}'; exec sleep 30", ready.display()),
                ],
                env: vec![],
                cols: 80,
                rows: 24,
            })
            .expect("session");
        tokio::time::timeout(Duration::from_secs(5), async {
            while !ready.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("raw mode ready");
        let permits = Arc::new(Semaphore::new(1));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (mut client, server) = UnixStream::pair().expect("pair");
        let task = tokio::spawn(handle_connection(
            server,
            Arc::new(SessionRouter::new(registry.clone(), events.clone())),
            registry,
            events.subscribe(),
            None,
            shutdown_rx,
            permits.clone().acquire_owned().await.expect("permit"),
            None,
        ));
        write_frame_async(
            &mut client,
            &Frame::InputBinary(InputFrame {
                session_id: session.id(),
                data: vec![b'x'; MAX_INPUT_BINARY_PAYLOAD as usize - 16],
            }),
        )
        .await
        .expect("blocked input");
        // Small frames coalesce; saturation is byte-bounded, so queue full
        // payloads until the per-connection budget is exhausted.
        // The broker may close before the last write lands (EPIPE).
        for _ in 0..=INPUT_QUEUE_CAPACITY {
            if write_frame_async(
                &mut client,
                &Frame::InputBinary(InputFrame {
                    session_id: session.id(),
                    data: vec![b'y'; MAX_INPUT_BINARY_PAYLOAD as usize - 16],
                }),
            )
            .await
            .is_err()
            {
                break;
            }
        }
        let reclaimed = tokio::time::timeout(Duration::from_secs(2), task).await;
        let alive = session.info().alive;
        let _ = session.kill(libc::SIGKILL);
        let _ = session.wait_for_exit(Duration::from_secs(5));
        drop(shutdown_tx);
        reclaimed
            .expect("input overload must promptly close, not stall the frame reader")
            .expect("connection task");
        assert_eq!(permits.available_permits(), 1);
        assert!(alive, "overload killed durable session");
    }

    #[tokio::test]
    async fn input_admission_accounts_inflight_bytes_and_releases_them_on_cancel() {
        let (events, _) = broadcast::channel::<Event>(16);
        let registry = Registry::new(events);
        let dir = tempfile::tempdir().expect("tempdir");
        let ready = dir.path().join("ready");
        let session = registry
            .create(CreateOptions {
                name: None,
                cwd: "/tmp".into(),
                command: vec![
                    "sh".into(),
                    "-c".into(),
                    format!("stty raw -echo; : > '{}'; exec sleep 30", ready.display()),
                ],
                env: vec![],
                cols: 80,
                rows: 24,
            })
            .expect("session");
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !ready.exists() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("raw mode ready");
        let mut input = ConnectionInput::new();
        let bytes = vec![b'x'; MAX_INPUT_BINARY_PAYLOAD as usize - 16];
        assert!(input.submit(
            InputFrame {
                session_id: session.id(),
                data: bytes.clone()
            },
            &registry
        ));
        assert!(input.bytes.available_permits() <= INPUT_QUEUE_MAX_BYTES - bytes.len());
        assert!(input.submit(
            InputFrame {
                session_id: session.id(),
                data: b"queued".to_vec()
            },
            &registry
        ));
        assert_eq!(input.pending[&session.id()].len(), 1);
        // A burst of small frames behind an in-flight write coalesces into the
        // queued tail instead of consuming one lane slot per frame.
        for _ in 0..INPUT_QUEUE_CAPACITY * 4 {
            assert!(input.submit(
                InputFrame {
                    session_id: session.id(),
                    data: b"k".to_vec()
                },
                &registry
            ));
        }
        assert_eq!(input.pending[&session.id()].len(), 1);
        assert_eq!(
            input.pending[&session.id()][0].data.len(),
            b"queued".len() + INPUT_QUEUE_CAPACITY * 4
        );
        input.cancel().await;
        assert_eq!(input.bytes.available_permits(), INPUT_QUEUE_MAX_BYTES);
        assert!(input.pending.is_empty());
        assert!(input.tasks.is_empty());
        let _ = session.kill(libc::SIGKILL);
        let _ = session.wait_for_exit(std::time::Duration::from_secs(5));
    }

    #[tokio::test]
    async fn shutdown_reclaims_a_connection_whose_peer_stopped_reading() {
        use std::os::fd::AsRawFd;
        use std::time::Duration;
        let (events, event_rx) = broadcast::channel::<Event>(16);
        let registry = Arc::new(Registry::new(events.clone()));
        let (client, server) = UnixStream::pair().expect("pair");
        let buffer_size: libc::c_int = 1024;
        // A control frame larger than the kernel buffer leaves the actual
        // socket writer inside write_all while the peer deliberately won't read.
        assert_eq!(
            unsafe {
                libc::setsockopt(
                    server.as_raw_fd(),
                    libc::SOL_SOCKET,
                    libc::SO_SNDBUF,
                    &buffer_size as *const _ as *const libc::c_void,
                    std::mem::size_of_val(&buffer_size) as libc::socklen_t,
                )
            },
            0
        );
        let permits = Arc::new(Semaphore::new(1));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let task = tokio::spawn(handle_connection(
            server,
            Arc::new(SessionRouter::new(registry.clone(), events.clone())),
            registry,
            event_rx,
            None,
            shutdown_rx,
            permits.clone().acquire_owned().await.expect("permit"),
            None,
        ));
        events
            .send(Event::SessionStarted {
                session: crate::protocol::SessionInfo {
                    id: Uuid::new_v4(),
                    name: "slow-reader".into(),
                    cwd: "/tmp".into(),
                    command: vec!["x".repeat(128 * 1024)],
                    env: vec![],
                    cols: 80,
                    rows: 24,
                    pid: None,
                    started_at_ms: 0,
                    alive: true,
                    exit_code: None,
                    output_seq: None,
                    program_status: None,
                },
            })
            .expect("event");
        tokio::time::timeout(Duration::from_secs(2), client.readable())
            .await
            .expect("writer never started")
            .expect("readable");
        shutdown_tx.send(true).expect("shutdown");
        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("blocked writer pinned connection")
            .expect("connection task");
        assert_eq!(permits.available_permits(), 1);
    }

    #[test]
    fn oversized_ansi_prefill_maps_to_prefill_too_large() {
        assert!(check_ansi_prefill_size(MAX_ANSI_PREFILL_BYTES as usize).is_ok());
        let error = check_ansi_prefill_size(MAX_ANSI_PREFILL_BYTES as usize + 1)
            .expect_err("over the limit");
        assert_eq!(error.code, ErrorCode::PrefillTooLarge);
        assert!(
            error
                .message
                .contains(&(MAX_ANSI_PREFILL_BYTES as usize + 1).to_string()),
            "{}",
            error.message
        );
    }

    #[tokio::test]
    async fn snapshot_subscribe_shares_the_process_snapshot_limit() {
        let (events, _) = broadcast::channel::<Event>(16);
        let registry = Arc::new(Registry::new(events));
        let session = registry
            .create(CreateOptions {
                name: Some("snapshot-limit".into()),
                cwd: "/tmp".into(),
                command: vec!["sleep".into(), "30".into()],
                env: vec![],
                cols: 80,
                rows: 24,
            })
            .expect("create session");
        let permits: Vec<_> = (0..MAX_CONCURRENT_SNAPSHOTS)
            .map(|_| registry.try_acquire_snapshot().expect("snapshot permit"))
            .collect();
        let (writer_tx, mut writer_rx) = mpsc::channel(1);
        let (output_tx, _output_rx) = mpsc::channel(1);
        let mut subscriptions = HashMap::new();

        assert!(
            handle_snapshot_subscribe(
                ControlRequest {
                    id: 7,
                    method: methods::SNAPSHOT_SUBSCRIBE.into(),
                    params: json!({ "session_id": session.id() }),
                },
                &registry,
                &writer_tx,
                &output_tx,
                &mut subscriptions,
            )
            .await
        );

        let response = match writer_rx.recv().await.expect("snapshot response").frame {
            Frame::ControlResponse(response) => response,
            frame => panic!("unexpected frame: {frame:?}"),
        };
        assert_eq!(response.status, Status::Error);
        assert_eq!(
            response.error.expect("error").message,
            "snapshot concurrency limit reached; retry"
        );

        drop(permits);
        let _ = session.kill(libc::SIGKILL);
        let _ = session.wait_for_exit(std::time::Duration::from_secs(5));
    }

    #[test]
    fn production_queue_capacities_are_byte_bounded() {
        assert_eq!(
            CONTROL_QUEUE_CAPACITY * crate::codec::MAX_CONTROL_RESPONSE_PAYLOAD as usize,
            CONTROL_QUEUE_MAX_BYTES
        );
        assert_eq!(
            WRITER_QUEUE_CAPACITY * OUTPUT_FRAME_COALESCE_MAX_BYTES,
            OUTPUT_QUEUE_MAX_BYTES
        );
        CONTROL_QUEUE_HIGH_WATER.store(0, Ordering::Relaxed);
        record_queue_high_water("control", 3);
        record_queue_high_water("control", 2);
        assert_eq!(CONTROL_QUEUE_HIGH_WATER.load(Ordering::Relaxed), 3);
    }

    #[tokio::test]
    async fn slow_output_forwarder_preserves_burst_during_writer_backpressure() {
        const CHUNK_COUNT: u64 = 2_000;
        let session_id = Uuid::new_v4();
        let bus = crate::output_bus::OutputBus::new(CHUNK_COUNT as usize, 256);
        let subscription = bus.subscribe(None);
        let (output_tx, mut output_rx) = mpsc::channel(1);

        output_tx
            .send(Frame::Event(Event::SnapshotInvalidated {
                session_id: Uuid::nil(),
            }))
            .await
            .expect("fill writer queue");

        let forwarder = tokio::spawn(forward_output(
            session_id,
            subscription.replay,
            subscription.receiver,
            output_tx,
        ));
        tokio::task::yield_now().await;

        for seq in 1..=CHUNK_COUNT {
            bus.publish(OutputChunk {
                seq,
                data: Arc::new(vec![b'x']),
            });
            tokio::task::yield_now().await;
        }
        bus.close();

        assert!(matches!(
            output_rx.recv().await,
            Some(Frame::Event(Event::SnapshotInvalidated { .. }))
        ));

        let mut output = Vec::new();
        let mut output_seqs = Vec::new();
        while output.len() < CHUNK_COUNT as usize {
            let frame = tokio::time::timeout(std::time::Duration::from_secs(1), output_rx.recv())
                .await
                .expect("forwarder response timeout")
                .expect("writer queue closed");
            match frame {
                Frame::OutputBinary(frame) => {
                    output.extend_from_slice(&frame.data);
                    output_seqs.push(frame.seq);
                }
                Frame::Event(Event::SubscriptionDropped { lagged, .. }) => {
                    panic!("buffered redraw burst was dropped: {lagged} chunks");
                }
                _ => {}
            }
        }

        assert_eq!(output, vec![b'x'; CHUNK_COUNT as usize]);
        assert_eq!(output_seqs, [CHUNK_COUNT]);
        tokio::time::timeout(std::time::Duration::from_secs(1), forwarder)
            .await
            .expect("forwarder did not stop after bus close")
            .expect("forwarder task failed");
    }

    #[tokio::test]
    async fn replay_precedes_live_output_when_coalesced_under_backpressure() {
        let session_id = Uuid::new_v4();
        let bus = crate::output_bus::OutputBus::new(8, 8);
        for (seq, byte) in [(1, b'a'), (2, b'b')] {
            bus.publish(OutputChunk {
                seq,
                data: Arc::new(vec![byte]),
            });
        }
        let subscription = bus.subscribe(Some(0));
        let (output_tx, mut output_rx) = mpsc::channel(1);
        output_tx
            .send(Frame::Event(Event::SnapshotInvalidated {
                session_id: Uuid::nil(),
            }))
            .await
            .expect("fill output queue");

        let forwarder = tokio::spawn(forward_output(
            session_id,
            subscription.replay,
            subscription.receiver,
            output_tx,
        ));
        for (seq, byte) in [(3, b'c'), (4, b'd')] {
            bus.publish(OutputChunk {
                seq,
                data: Arc::new(vec![byte]),
            });
        }
        bus.close();

        assert!(matches!(
            output_rx.recv().await,
            Some(Frame::Event(Event::SnapshotInvalidated { .. }))
        ));
        let mut output = Vec::new();
        let mut output_seqs = Vec::new();
        while output.len() < 4 {
            let frame = tokio::time::timeout(std::time::Duration::from_secs(1), output_rx.recv())
                .await
                .expect("coalesced replay/live output timeout")
                .expect("output queue closed");
            if let Frame::OutputBinary(frame) = frame {
                output.extend_from_slice(&frame.data);
                output_seqs.push(frame.seq);
            }
        }
        assert_eq!(output, b"abcd");
        assert!(output_seqs.windows(2).all(|seqs| seqs[0] < seqs[1]));
        assert_eq!(output_seqs.last(), Some(&4));
        tokio::time::timeout(std::time::Duration::from_secs(1), forwarder)
            .await
            .expect("forwarder did not stop after bus close")
            .expect("forwarder task failed");
    }

    #[tokio::test]
    async fn sustained_output_beyond_local_cap_uses_lag_recovery() {
        const CHUNK_BYTES: usize = 8 * 1024;
        const CHUNKS_TO_CAP: u64 = (OUTPUT_FORWARD_BUFFER_MAX_BYTES / CHUNK_BYTES) as u64;
        let session_id = Uuid::new_v4();
        let bus = crate::output_bus::OutputBus::new(64, 64);
        let subscription = bus.subscribe(None);
        let (output_tx, mut output_rx) = mpsc::channel(1);
        output_tx
            .send(Frame::Event(Event::SnapshotInvalidated {
                session_id: Uuid::nil(),
            }))
            .await
            .expect("fill output queue");

        let forwarder = tokio::spawn(forward_output(
            session_id,
            subscription.replay,
            subscription.receiver,
            output_tx,
        ));
        for seq in 1..=CHUNKS_TO_CAP {
            bus.publish(OutputChunk {
                seq,
                data: Arc::new(vec![b'x'; CHUNK_BYTES]),
            });
            tokio::task::yield_now().await;
        }
        for seq in (CHUNKS_TO_CAP + 1)..=(CHUNKS_TO_CAP + 128) {
            bus.publish(OutputChunk {
                seq,
                data: Arc::new(vec![b'y'; CHUNK_BYTES]),
            });
        }

        assert!(matches!(
            output_rx.recv().await,
            Some(Frame::Event(Event::SnapshotInvalidated { .. }))
        ));
        assert!(matches!(
            output_rx.recv().await,
            Some(Frame::OutputBinary(OutputFrame { seq: 1, .. }))
        ));
        let event = tokio::time::timeout(std::time::Duration::from_millis(100), output_rx.recv())
            .await
            .expect("SubscriptionDropped overtook older queued output")
            .expect("output queue closed");
        assert!(matches!(
            event,
            Frame::Event(Event::SubscriptionDropped {
                session_id: dropped_session,
                lagged,
            }) if dropped_session == session_id && lagged > 0
        ));
        tokio::time::timeout(std::time::Duration::from_secs(1), forwarder)
            .await
            .expect("forwarder did not stop after lag recovery")
            .expect("forwarder task failed");
    }

    #[tokio::test]
    async fn connection_writer_sends_control_before_queued_output() {
        let session_id = Uuid::new_v4();
        let (broker_stream, mut client_stream) = UnixStream::pair().expect("socket pair");
        let (_read_half, write_half) = broker_stream.into_split();
        let (control_tx, control_rx) = mpsc::channel(1);
        let (output_tx, output_rx) = mpsc::channel(1);
        output_tx
            .send(Frame::OutputBinary(OutputFrame {
                session_id,
                seq: 1,
                data: Arc::new(vec![b'x']),
            }))
            .await
            .expect("queue output");
        control_tx
            .send(QueuedControl::plain(Frame::ControlResponse(
                unknown_session(7, Uuid::nil()),
            )))
            .await
            .expect("queue control response");
        drop(control_tx);
        drop(output_tx);

        let writer = tokio::spawn(connection_writer(write_half, control_rx, output_rx, 16, 16));
        assert!(matches!(
            read_frame_async(&mut client_stream)
                .await
                .expect("read control response"),
            Frame::ControlResponse(ControlResponse { id: 7, .. })
        ));
        assert!(matches!(
            read_frame_async(&mut client_stream).await.expect("read output"),
            Frame::OutputBinary(OutputFrame {
                session_id: output_session,
                seq: 1,
                ..
            }) if output_session == session_id
        ));
        writer.await.expect("writer task failed");
    }

    #[tokio::test]
    async fn sustained_control_burst_yields_to_queued_output() {
        let session_id = Uuid::new_v4();
        let (broker_stream, mut client_stream) = UnixStream::pair().expect("socket pair");
        let (_read_half, write_half) = broker_stream.into_split();
        let (control_tx, control_rx) = mpsc::channel(16);
        let (output_tx, output_rx) = mpsc::channel(16);
        for id in 0..12 {
            control_tx
                .send(QueuedControl::plain(Frame::ControlResponse(
                    unknown_session(id, Uuid::nil()),
                )))
                .await
                .unwrap();
        }
        output_tx
            .send(Frame::OutputBinary(OutputFrame {
                session_id,
                seq: 1,
                data: Arc::new(vec![b'x']),
            }))
            .await
            .unwrap();
        drop(control_tx);
        drop(output_tx);
        let writer = tokio::spawn(connection_writer(write_half, control_rx, output_rx, 16, 16));
        let mut output_index = None;
        for index in 0..13 {
            if matches!(
                read_frame_async(&mut client_stream).await.unwrap(),
                Frame::OutputBinary(_)
            ) {
                output_index = Some(index);
                break;
            }
        }
        assert_eq!(output_index, Some(8));
        drop(client_stream);
        writer.await.expect("writer task failed");
    }

    #[tokio::test]
    async fn snapshot_subscribe_response_write_precedes_associated_output_after_control_burst() {
        let (events, _) = broadcast::channel::<Event>(16);
        let registry = Arc::new(Registry::new(events));
        let session = registry
            .create(CreateOptions {
                name: Some("writer-boundary".into()),
                cwd: "/tmp".into(),
                command: vec!["sleep".into(), "30".into()],
                env: vec![],
                cols: 80,
                rows: 24,
            })
            .expect("create session");
        // This is replay at the snapshot cut. A second chunk is live after
        // the handler has installed its receiver; both must wait for the
        // successful socket write of response id 99.
        session.output_bus().publish(OutputChunk {
            seq: 1,
            data: Arc::new(b"replay".to_vec()),
        });

        let (broker_stream, mut client_stream) = UnixStream::pair().expect("socket pair");
        let (_read_half, write_half) = broker_stream.into_split();
        let (control_tx, control_rx) = mpsc::channel(16);
        let (output_tx, output_rx) = mpsc::channel(16);
        for id in 0..8 {
            control_tx
                .send(QueuedControl::plain(Frame::ControlResponse(
                    unknown_session(id, Uuid::nil()),
                )))
                .await
                .expect("queue prior control");
        }
        let writer = tokio::spawn(connection_writer(write_half, control_rx, output_rx, 16, 16));
        let mut subscriptions = HashMap::new();
        assert!(
            handle_snapshot_subscribe(
                ControlRequest {
                    id: 99,
                    method: methods::SNAPSHOT_SUBSCRIBE.into(),
                    params: json!({ "session_id": session.id() }),
                },
                &registry,
                &control_tx,
                &output_tx,
                &mut subscriptions,
            )
            .await
        );
        session.output_bus().publish(OutputChunk {
            seq: 2,
            data: Arc::new(b"live".to_vec()),
        });

        for id in 0..8 {
            assert!(matches!(
                read_frame_async(&mut client_stream).await.expect("read prior control"),
                Frame::ControlResponse(ControlResponse { id: received, .. }) if received == id
            ));
        }
        assert!(matches!(
            read_frame_async(&mut client_stream)
                .await
                .expect("read snapshot boundary"),
            Frame::ControlResponse(ControlResponse {
                id: 99,
                payload: Some(ResponsePayload::SnapshotSubscribe { .. }),
                ..
            })
        ));
        let mut associated = Vec::new();
        while associated.len() < b"replaylive".len() {
            match read_frame_async(&mut client_stream)
                .await
                .expect("read associated output")
            {
                Frame::OutputBinary(OutputFrame {
                    session_id, data, ..
                }) if session_id == session.id() => {
                    associated.extend_from_slice(&data);
                }
                frame => panic!("unexpected frame after snapshot boundary: {frame:?}"),
            }
        }
        assert_eq!(associated, b"replaylive");

        for (_, handle) in subscriptions.drain() {
            handle.abort();
        }
        drop(control_tx);
        drop(output_tx);
        writer.await.expect("writer task failed");
        let _ = session.kill(libc::SIGKILL);
        let _ = session.wait_for_exit(std::time::Duration::from_secs(5));
    }

    #[tokio::test]
    async fn dropped_boundary_ack_cancels_waiting_forwarder_without_output() {
        let session_id = Uuid::new_v4();
        let bus = crate::output_bus::OutputBus::new(8, 8);
        bus.publish(OutputChunk {
            seq: 1,
            data: Arc::new(b"replay".to_vec()),
        });
        let sub = bus.subscribe(Some(0));
        let (output_tx, mut output_rx) = mpsc::channel(1);
        let (written, barrier) = oneshot::channel();
        drop(written);
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            forward_after_response_written(
                barrier,
                session_id,
                sub.replay,
                sub.receiver,
                output_tx,
            ),
        )
        .await
        .expect("forwarder should stop when writer drops ack");
        assert!(
            output_rx.try_recv().is_err(),
            "failed response must not release associated output"
        );
    }

    #[tokio::test]
    async fn pending_boundary_forwarder_is_abortable_for_replacement_or_shutdown() {
        let session_id = Uuid::new_v4();
        let bus = crate::output_bus::OutputBus::new(8, 8);
        bus.publish(OutputChunk {
            seq: 1,
            data: Arc::new(b"replay".to_vec()),
        });
        let sub = bus.subscribe(Some(0));
        let (output_tx, mut output_rx) = mpsc::channel(1);
        let (_written, barrier) = oneshot::channel();
        let forwarder = tokio::spawn(forward_after_response_written(
            barrier,
            session_id,
            sub.replay,
            sub.receiver,
            output_tx,
        ));
        forwarder.abort();
        assert!(forwarder
            .await
            .expect_err("aborted forwarder")
            .is_cancelled());
        assert!(
            output_rx.try_recv().is_err(),
            "aborted boundary must not emit replay"
        );
    }

    #[tokio::test]
    async fn output_burst_leaves_writer_capacity_for_control_response() {
        const OUTPUT_CHUNKS: u64 = 400;
        let session_id = Uuid::new_v4();
        let bus = crate::output_bus::OutputBus::new(512, 512);
        let subscription = bus.subscribe(None);
        let (output_tx, _output_rx) = mpsc::channel(18);
        let (control_tx, mut control_rx) = mpsc::channel(18);

        let forwarder = tokio::spawn(forward_output(
            session_id,
            subscription.replay,
            subscription.receiver,
            output_tx,
        ));
        for seq in 1..=OUTPUT_CHUNKS {
            bus.publish(OutputChunk {
                seq,
                data: Arc::new(vec![b'x'; 8 * 1024]),
            });
        }
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }

        tokio::time::timeout(
            std::time::Duration::from_millis(100),
            control_tx.send(QueuedControl::plain(Frame::ControlResponse(
                unknown_session(7, Uuid::nil()),
            ))),
        )
        .await
        .expect("output saturated the writer queue and starved a control response")
        .expect("control queue closed");
        assert!(matches!(
            control_rx.recv().await,
            Some(QueuedControl {
                frame: Frame::ControlResponse(ControlResponse { id: 7, .. }),
                ..
            })
        ));

        forwarder.abort();
    }

    #[test]
    fn default_socket_path_uses_xdg_runtime_dir() {
        // Avoid mutating global env mid-test; just verify the function picks up
        // the runtime dir when set.
        let path = if let Some(rt) = std::env::var_os("XDG_RUNTIME_DIR") {
            let mut p = PathBuf::from(rt);
            p.push("wolfpack-broker.sock");
            p
        } else {
            let mut p = std::env::var_os("HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("."));
            p.push(".wolfpack");
            p.push("broker.sock");
            p
        };
        assert_eq!(default_socket_path(), path);
    }
}
