type Listener = (...args: unknown[]) => void;

export class FakeWs {
  frames: (Buffer | string)[] = [];
  readyState = 1; // OPEN
  bufferedAmount = 0;
  closeCode: number | null = null;
  closeReason: string | null = null;
  terminateCalls = 0;
  onSend: ((data: Buffer | string) => void) | null = null;
  private listeners = new Map<string, Listener[]>();

  send(data: Buffer | string): void {
    if (this.readyState !== 1) return;
    if (typeof data === "string") this.frames.push(data);
    else this.frames.push(Buffer.from(data));
    this.onSend?.(data);
  }
  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return;
    this.closeCode = code ?? 1000;
    this.closeReason = reason ?? "";
    this.readyState = 3;
    this.emit("close", this.closeCode, this.closeReason);
  }
  ping(): void {}
  terminate(): void {
    this.terminateCalls++;
    this.close(1006, "terminated");
  }
  on(event: string, handler: Listener): void {
    let arr = this.listeners.get(event);
    if (!arr) { arr = []; this.listeners.set(event, arr); }
    arr.push(handler);
  }
  removeListener(event: string, handler: Listener): void {
    const arr = this.listeners.get(event);
    if (!arr) return;
    const idx = arr.indexOf(handler);
    if (idx >= 0) arr.splice(idx, 1);
  }
  emit(event: string, ...args: unknown[]): void {
    const arr = this.listeners.get(event);
    if (!arr) return;
    for (const h of [...arr]) h(...args);
  }

  // Test helpers
  pushJson(msg: Record<string, unknown>): void {
    this.emit("message", Buffer.from(JSON.stringify(msg)), false);
  }
  pushBinary(data: Buffer): void {
    this.emit("message", data, true);
  }
  jsonFrames(): Array<{ type: string; [k: string]: unknown }> {
    const out: Array<{ type: string; [k: string]: unknown }> = [];
    for (const f of this.frames) {
      if (typeof f === "string") {
        try { out.push(JSON.parse(f)); } catch { /* ignore */ }
      }
    }
    return out;
  }
  binaryFrames(): Buffer[] {
    return this.frames.filter((f): f is Buffer => Buffer.isBuffer(f));
  }
  hasJsonType(type: string): boolean {
    return this.jsonFrames().some((m) => m.type === type);
  }
}
