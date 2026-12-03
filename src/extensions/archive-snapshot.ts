import { createHash, timingSafeEqual } from "node:crypto";
import { Readable, type TransformOptions } from "node:stream";
import { createGunzip, type ZlibOptions } from "node:zlib";
import * as tar from "tar";
import { readBoundedRegularFile } from "./bounded-file.ts";
import { isPlainJsonObject } from "./bounded-json.ts";
import { assertPortablePackagePath } from "./portable-path.ts";
import { ExtensionPackageError } from "./package-error.ts";

export const PACKAGE_ARCHIVE_LIMITS = {
  maxArchiveBytes: 32 * 1024 * 1024,
  maxUnpackedBytes: 128 * 1024 * 1024,
  maxExpandedBytes: 128 * 1024 * 1024,
  maxFiles: 4_000,
  maxEntries: 8_000,
  maxMetaEntryBytes: 16 * 1024,
  maxMetadataBytes: 64 * 1024,
  maxInspectionMs: 5_000,
} as const;
type Limits = { readonly [K in keyof typeof PACKAGE_ARCHIVE_LIMITS]: number };
export interface ArchiveReadOptions {
  readonly integrity?: string;
  readonly limits?: Partial<Limits>;
}
export interface InspectedArchive { readonly files: number; readonly unpackedBytes: number; }
export interface ArchiveEntrySnapshot {
  readonly path: string;
  readonly type: "File" | "Directory";
  readonly size: number;
  readonly content?: Buffer<ArrayBuffer>;
  readonly digest?: string;
}
export interface ArchiveSnapshot {
  readonly summary: InspectedArchive;
  readonly entries: readonly ArchiveEntrySnapshot[];
  readonly limits: Limits;
}
const CHUNK_BYTES = 16 * 1024;
const TAR_BLOCK_BYTES = 512;
const unsafe = (message: string) => new ExtensionPackageError("UNSAFE_ARCHIVE", message);

function resolveLimits(options: ArchiveReadOptions): Limits {
  if (!isPlainJsonObject(options) || (options.limits !== undefined && !isPlainJsonObject(options.limits))) throw unsafe("invalid archive options");
  const result = { ...PACKAGE_ARCHIVE_LIMITS } as { -readonly [K in keyof Limits]: number };
  for (const [key, value] of Object.entries(options.limits ?? {})) {
    if (!Object.hasOwn(result, key)) throw unsafe("unknown archive limit");
    const name = key as keyof Limits;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > PACKAGE_ARCHIVE_LIMITS[name]) throw unsafe("archive limits may only reduce positive hard bounds");
    result[name] = value;
  }
  return Object.freeze(result);
}

export function verifyArchiveBytes(bytes: Uint8Array, integrity: string): void {
  const match = typeof integrity === "string" && integrity.length <= 100 ? /^(sha512|sha256)-([A-Za-z0-9+/]+={0,2})$/.exec(integrity) : null;
  if (!match) throw new ExtensionPackageError("INTEGRITY_MISMATCH", "package integrity must be canonical sha512 or sha256 SRI");
  const expected = Buffer.from(match[2]!, "base64");
  const actual = createHash(match[1]).update(bytes).digest();
  if (expected.toString("base64") !== match[2] || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new ExtensionPackageError("INTEGRITY_MISMATCH", "package snapshot does not match canonical registry integrity");
  }
}
export function readArchiveBytes(path: string, maximumBytes = PACKAGE_ARCHIVE_LIMITS.maxArchiveBytes): Buffer<ArrayBuffer> {
  try { return readBoundedRegularFile(path, maximumBytes); }
  catch { throw unsafe("package archive must be a bounded regular no-follow file"); }
}

/** A second fresh instance is used before filesystem extraction. */
export class ArchiveEntryPolicy {
  files = 0;
  unpackedBytes = 0;
  entries = 0;
  private readonly paths = new Map<string, { path: string; type: "File" | "Directory"; explicit: boolean }>();
  constructor(private readonly limits: Limits) {}
  add(rawPath: string, type: string, size: number, linkpath = ""): string {
    if (++this.entries > this.limits.maxEntries) throw unsafe("archive exceeds entry count limit");
    if (type !== "File" && type !== "Directory") throw unsafe("archive contains a non-regular entry");
    if (!Number.isSafeInteger(size) || size < 0 || (type === "Directory" && size !== 0) || linkpath) throw unsafe("archive entry has invalid size or link metadata");
    if (typeof rawPath !== "string") throw unsafe("archive entry lacks a path");
    const path = type === "Directory" && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
    if (path !== "package" && !path.startsWith("package/")) throw unsafe("archive entries must remain under package/");
    if (path === "package") {
      if (type !== "Directory") throw unsafe("package root must be a directory");
    } else assertPortablePackagePath(path.slice("package/".length));
    const parts = path.split("/");
    for (let length = 1; length <= parts.length; length++) {
      const current = parts.slice(0, length).join("/");
      const key = current.toLowerCase();
      const leaf = length === parts.length;
      const nextType = leaf ? type : "Directory";
      const old = this.paths.get(key);
      if (old && (old.path !== current || old.type !== nextType || (leaf && old.explicit))) throw unsafe("archive contains aliases, duplicates or file/directory conflicts");
      this.paths.set(key, { path: current, type: nextType, explicit: leaf || old?.explicit === true });
      if (this.paths.size > this.limits.maxEntries) throw unsafe("archive exceeds directory inventory limit");
    }
    if (type === "File") {
      this.files++;
      this.unpackedBytes += size;
      if (this.files > this.limits.maxFiles || this.unpackedBytes > Math.min(this.limits.maxUnpackedBytes, this.limits.maxExpandedBytes)) throw unsafe("archive exceeds file or payload byte limit");
    }
    return path;
  }
  metadata(): void { if (++this.entries > this.limits.maxEntries) throw unsafe("archive exceeds metadata/entry count limit"); }
}

/**
 * Capture bytes before the first await. Decompress outside tar's auto-unzip path
 * so bytes after EOF, metadata, padding and nested compression cannot evade the
 * expanded-byte cap. tar decodes all headers, PAX records and file data.
 * No archive pathname is reopened after this snapshot, including for extraction.
 */
export async function snapshotArchive(path: string, options: ArchiveReadOptions = {}, collect = false): Promise<ArchiveSnapshot> {
  const limits = resolveLimits(options);
  const bytes = readArchiveBytes(path, limits.maxArchiveBytes);
  if (options.integrity !== undefined) verifyArchiveBytes(bytes, options.integrity);
  const policy = new ArchiveEntryPolicy(limits);
  const entries: ArchiveEntrySnapshot[] = [];
  const parser = new tar.Parser({ strict: true, maxMetaEntrySize: limits.maxMetaEntryBytes });
  let current: ArchiveEntrySnapshot | undefined;
  let written = 0;
  let expandedBytes = 0;
  let metadataBytes = 0;
  let ended = false;

  function drain(event = parser.next()): void {
    for (; event; event = parser.next()) {
      switch (event.type) {
        case "entry": {
          const entry = event.entry;
          if (entry.ignore || (entry.type !== "File" && entry.type !== "Directory")) throw unsafe("archive contains a non-regular entry");
          // EntryData omits linkpath on non-links. Our policy rejects it even there.
          const path = policy.add(entry.path, entry.type, entry.size, entry.header.linkpath || entry.extended?.linkpath);
          const content = collect && entry.type === "File" ? Buffer.alloc(entry.size) : undefined;
          current = { path, type: entry.type, size: entry.size, ...(content && { content }) };
          written = 0;
          break;
        }
        case "body":
          if (!current || written + event.data.length > current.size) throw unsafe("archive payload exceeds its declared size");
          current.content?.set(event.data, written);
          written += event.data.length;
          break;
        case "entryEnd":
          if (!current || written !== current.size) throw unsafe("archive payload was truncated");
          entries.push(Object.freeze({ ...current, ...(current.content && { digest: createHash("sha256").update(current.content).digest("hex") }) }));
          current = undefined;
          break;
        case "end":
          ended = true;
          break;
      }
    }
  }

  // v8 consumes metadata internally without emitting an event. Offer one
  // header at a time: with strict parsing, only a metadata header yields no
  // event. Decode its size with tar.Header; leave all PAX/GNU interpretation
  // to Parser. For ordinary bodies Parser reports the padded span itself.
  let bodyRemaining = 0;
  let partial = Buffer.alloc(0);
  function feed(input: Buffer): void {
    if (ended) return;
    const chunk = partial.length ? Buffer.concat([partial, input]) : input;
    let offset = 0;
    const whole = chunk.length - chunk.length % TAR_BLOCK_BYTES;
    while (!ended && offset < whole) {
      const length = bodyRemaining ? Math.min(bodyRemaining, whole - offset) : TAR_BLOCK_BYTES;
      const block = chunk.subarray(offset, offset + length);
      offset += length;
      if (parser.offset === 0 && block[0] === 0x1f && block[1] === 0x8b) throw unsafe("nested archive compression is not supported");
      parser.push(block);
      if (bodyRemaining) {
        bodyRemaining -= length;
        drain();
      } else {
        const event = parser.next();
        if (event) {
          drain(event);
          bodyRemaining = parser.bodyRemain;
        } else {
          const { size } = new tar.Header(block);
          if (size === undefined || !Number.isSafeInteger(size) || size < 0 || size > limits.maxMetaEntryBytes) throw unsafe("invalid archive metadata size");
          policy.metadata();
          metadataBytes += size;
          if (metadataBytes > limits.maxMetadataBytes) throw unsafe("archive exceeds metadata byte limit");
          bodyRemaining = Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
        }
      }
    }
    partial = Buffer.from(chunk.subarray(whole));
  }
  function* chunks() { for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) yield bytes.subarray(offset, offset + CHUNK_BYTES); }
  const source = Readable.from(chunks(), { objectMode: false, highWaterMark: CHUNK_BYTES });
  const unzipOptions: ZlibOptions & TransformOptions = { chunkSize: CHUNK_BYTES, highWaterMark: CHUNK_BYTES };
  const expanded = bytes[0] === 0x1f && bytes[1] === 0x8b ? source.pipe(createGunzip(unzipOptions)) : source;
  const expired = () => unsafe("archive inspection deadline exceeded");
  const until = performance.now() + limits.maxInspectionMs;
  const deadline = setTimeout(() => expanded.destroy(expired()), limits.maxInspectionMs);
  try {
    for await (const chunk of expanded) {
      if (performance.now() >= until) throw expired();
      if (!Buffer.isBuffer(chunk)) throw unsafe("archive source did not provide bytes");
      expandedBytes += chunk.length;
      if (expandedBytes > limits.maxExpandedBytes) throw unsafe("archive exceeds expanded tar byte limit");
      feed(chunk); // count expansion even after the tar end event
    }
    if (!ended && partial.length) throw unsafe("archive ended inside a tar block");
    parser.end();
    drain();
    if (performance.now() >= until) throw expired();
    if (!ended || current || bodyRemaining) throw unsafe("archive payload was truncated");
    if (entries.length === 0) throw unsafe("archive contains no regular package entries");
    return { summary: Object.freeze({ files: policy.files, unpackedBytes: policy.unpackedBytes }), entries: Object.freeze(entries), limits };
  } catch (error) {
    throw new ExtensionPackageError("UNSAFE_ARCHIVE", error instanceof ExtensionPackageError ? error.message : "archive parser rejected unsafe or malformed data", { inspection: { expandedBytes, entries: policy.entries } });
  } finally {
    clearTimeout(deadline); expanded.destroy(); source.destroy();
  }
}
