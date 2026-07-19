import { sha256 } from "@noble/hashes/sha2.js";

const MAGIC = new TextEncoder().encode("DSABND1\n");
const HEADER_BYTES = MAGIC.length + 4;
const MAX_ENTRIES = 10_000;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

const toHex = (data: Uint8Array): string =>
  Array.from(data, (byte) => byte.toString(16).padStart(2, "0")).join("");

export interface AlexandriaBundleInput {
  name: string;
  mediaType: string;
  bytes: Uint8Array;
}

export interface AlexandriaBundleEntry {
  name: string;
  media_type: string;
  size: number;
  offset: number;
  sha256: string;
}

export interface AlexandriaBundleManifest {
  format: "deep-space-alexandria-bundle";
  version: 1;
  entries: AlexandriaBundleEntry[];
}

export interface ParsedAlexandriaBundle {
  manifest: AlexandriaBundleManifest;
  payloadOffset: number;
  bytes: Uint8Array;
}

export function createAlexandriaBundle(inputs: AlexandriaBundleInput[]): Uint8Array {
  if (inputs.length === 0) throw new Error("A bundle requires at least one file");
  if (inputs.length > MAX_ENTRIES) throw new Error(`A bundle cannot exceed ${MAX_ENTRIES} files`);

  let offset = 0;
  const entries = inputs.map((input) => {
    if (!input.name.trim()) throw new Error("Bundle filenames must not be empty");
    const entry: AlexandriaBundleEntry = {
      name: input.name,
      media_type: input.mediaType || "application/octet-stream",
      size: input.bytes.length,
      offset,
      sha256: toHex(sha256(input.bytes)),
    };
    offset += input.bytes.length;
    return entry;
  });
  const manifest: AlexandriaBundleManifest = {
    format: "deep-space-alexandria-bundle",
    version: 1,
    entries,
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  if (manifestBytes.length > MAX_MANIFEST_BYTES) throw new Error("Bundle manifest is too large");

  const output = new Uint8Array(HEADER_BYTES + manifestBytes.length + offset);
  output.set(MAGIC, 0);
  new DataView(output.buffer).setUint32(MAGIC.length, manifestBytes.length, false);
  output.set(manifestBytes, HEADER_BYTES);
  let payloadCursor = HEADER_BYTES + manifestBytes.length;
  for (const input of inputs) {
    output.set(input.bytes, payloadCursor);
    payloadCursor += input.bytes.length;
  }
  return output;
}

export function isAlexandriaBundle(bytes: Uint8Array): boolean {
  return bytes.length >= HEADER_BYTES && MAGIC.every((byte, index) => bytes[index] === byte);
}

export function parseAlexandriaBundle(bytes: Uint8Array): ParsedAlexandriaBundle {
  if (!isAlexandriaBundle(bytes)) throw new Error("Invalid Alexandria bundle header");
  const manifestLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    MAGIC.length,
    false,
  );
  if (manifestLength === 0 || manifestLength > MAX_MANIFEST_BYTES) {
    throw new Error("Invalid Alexandria bundle manifest size");
  }
  const payloadOffset = HEADER_BYTES + manifestLength;
  if (payloadOffset > bytes.length) throw new Error("Truncated Alexandria bundle manifest");
  const manifest = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(HEADER_BYTES, payloadOffset)),
  ) as AlexandriaBundleManifest;
  if (
    manifest.format !== "deep-space-alexandria-bundle" ||
    manifest.version !== 1 ||
    !Array.isArray(manifest.entries) ||
    manifest.entries.length === 0 ||
    manifest.entries.length > MAX_ENTRIES
  ) {
    throw new Error("Unsupported Alexandria bundle manifest");
  }

  let expectedOffset = 0;
  for (const entry of manifest.entries) {
    if (
      typeof entry.name !== "string" ||
      typeof entry.media_type !== "string" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      entry.offset !== expectedOffset ||
      !/^[0-9a-f]{64}$/.test(entry.sha256)
    ) {
      throw new Error("Invalid Alexandria bundle entry");
    }
    expectedOffset += entry.size;
    if (payloadOffset + expectedOffset > bytes.length) throw new Error("Truncated Alexandria bundle payload");
  }
  if (payloadOffset + expectedOffset !== bytes.length) {
    throw new Error("Alexandria bundle contains undeclared trailing bytes");
  }
  return { manifest, payloadOffset, bytes };
}

export function extractAlexandriaBundleEntry(
  bundle: ParsedAlexandriaBundle,
  entryIndex: number,
): Uint8Array {
  const entry = bundle.manifest.entries[entryIndex];
  if (!entry) throw new Error("Bundle entry index is out of range");
  const start = bundle.payloadOffset + entry.offset;
  const output = bundle.bytes.slice(start, start + entry.size);
  if (toHex(sha256(output)) !== entry.sha256) {
    throw new Error(`Bundle entry SHA-256 mismatch: ${entry.name}`);
  }
  return output;
}
