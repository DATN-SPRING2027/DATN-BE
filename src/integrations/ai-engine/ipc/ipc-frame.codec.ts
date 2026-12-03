import { Packr, Unpackr } from 'msgpackr';

export const MAX_IPC_FRAME_BYTES = 1_048_576; // 1 MiB hard cap

// Disable msgpackr proprietary record/undefined extensions so frames are 100%
// standards-compliant MsgPack interoperable with Python msgpack + pydantic-monty.
const packr = new Packr({
  useRecords: false,
  encodeUndefinedAsNil: true,
});
const unpackr = new Unpackr({
  useRecords: false,
});

export class IpcFrameError extends Error {
  constructor(
    public readonly code: 'IPC_FRAME_TOO_LARGE' | 'IPC_PROTOCOL_ERROR',
    message: string,
  ) {
    super(message);
    this.name = 'IpcFrameError';
  }
}

/**
 * Normalize JS values to JSON/Monty-safe primitives before MsgPack serialization:
 * - Date -> ISO-8601 UTC string (prevents msgpack.Timestamp crashing pydantic-monty)
 * - undefined object properties -> omitted
 * - BigInt -> string
 * - ObjectId / objects with toHexString() -> hex string
 */
export function sanitizeForWire(value: unknown, depth = 0): unknown {
  if (depth > 32) {
    return null;
  }
  if (value === null || value === undefined) {
    return null;
  }
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value).toString('base64');
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForWire(item, depth + 1));
  }
  if (typeof value === 'object') {
    const maybeHex = value as { toHexString?: unknown; toJSON?: unknown };
    if (typeof maybeHex.toHexString === 'function') {
      return (maybeHex.toHexString as () => string)();
    }
    if (typeof maybeHex.toJSON === 'function') {
      const jsonVal = (maybeHex.toJSON as () => unknown)();
      if (jsonVal !== value) {
        return sanitizeForWire(jsonVal, depth + 1);
      }
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) {
        continue;
      }
      out[k] = sanitizeForWire(v, depth + 1);
    }
    return out;
  }
  return null;
}

export function encodeIpcFrame(
  payload: unknown,
  maxFrameBytes = MAX_IPC_FRAME_BYTES,
): Buffer {
  const sanitized = sanitizeForWire(payload);
  const body = packr.pack(sanitized);
  if (body.length === 0 || body.length > maxFrameBytes) {
    throw new IpcFrameError(
      'IPC_FRAME_TOO_LARGE',
      `Encoded IPC frame (${body.length} bytes) exceeds limit ${maxFrameBytes}`,
    );
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

export class IpcFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(
    private readonly onFrame: (message: unknown) => void,
    private readonly maxFrameBytes = MAX_IPC_FRAME_BYTES,
  ) {}

  push(chunk: Buffer): void {
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length === 0 || length > this.maxFrameBytes) {
        this.buffer = Buffer.alloc(0);
        throw new IpcFrameError(
          'IPC_FRAME_TOO_LARGE',
          `Inbound IPC frame length ${length} exceeds limit ${this.maxFrameBytes}`,
        );
      }
      if (this.buffer.length < 4 + length) {
        return;
      }
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let decoded: unknown;
      try {
        decoded = unpackr.unpack(body);
      } catch (error) {
        throw new IpcFrameError(
          'IPC_PROTOCOL_ERROR',
          `Failed to unpack MsgPack frame: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      this.onFrame(decoded);
    }
  }
}
