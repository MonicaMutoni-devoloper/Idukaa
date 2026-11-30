/**
 * Operation ids that must exist before anything can be queued for sync.
 *
 * `crypto.randomUUID()` is only exposed in a secure context (https, localhost). A shop that opens
 * the web app over plain `http://` on a LAN address, or an older iOS Safari / Chromium WebView, has
 * `crypto.getRandomValues()` but no `randomUUID()` — calling it throws, and every sale, expense,
 * stock count and the boot device id used to fail with it. The fallbacks here keep the id valid:
 *   1. `randomUUID()` when the platform has it;
 *   2. 16 bytes from `getRandomValues()` (available in insecure contexts too), formatted as v4;
 *   3. `Math.random()` only when both are unavailable, reported through `onInsecure` so it can never
 *      quietly become the normal path.
 *
 * Kept free of Expo/React Native imports so it runs on plain Node in the test suite.
 */

/** The subset of `crypto` this module needs; `expo-crypto` and `globalThis.crypto` both satisfy it. */
export interface CryptoSource {
  randomUUID?: () => string;
  getRandomValues?: (bytes: Uint8Array) => unknown;
}

const SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Format 16 bytes as an RFC 4122 version 4 UUID, forcing the version and variant bits even if the
 * source filled them with something else. Exported so the bit layout is testable on its own.
 */
export function formatUuidV4(bytes: Uint8Array): string {
  if (bytes.length !== 16) throw new RangeError("a UUID needs exactly 16 bytes");
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40; // version 4
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // RFC 4122 variant (10xx)
  let hex = "";
  for (let i = 0; i < 16; i++) hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Entropy mixed into the `Math.random` path so two devices (or two app launches) that start from a
 * weak/identical PRNG still produce different ids. A duplicate op id is not a cosmetic problem: the
 * server answers `duplicate`, so the second real sale would never be recorded.
 */
let sequence = 0;

export interface UuidOptions {
  /** Called once per insecure id, so the caller can warn without logging on every sale. */
  onInsecure?: () => void;
  random?: () => number;
  now?: () => number;
}

/** Build one id, using the strongest source the environment offers. */
export function createUuid(source: CryptoSource | null | undefined, options: UuidOptions = {}): string {
  if (source && typeof source.randomUUID === "function") {
    try {
      const native = source.randomUUID();
      // A polyfill returning junk must not become an op id: fall through to the byte path instead.
      if (typeof native === "string" && SHAPE.test(native)) return native.toLowerCase();
    } catch { /* insecure context, or a browser whose randomUUID needs a permission it lacks */ }
  }

  const bytes = new Uint8Array(16);
  if (source && typeof source.getRandomValues === "function") {
    try {
      source.getRandomValues(bytes);
      // An all-zero buffer means the API exists but did nothing (a broken shim); ids would repeat.
      if (bytes.some((byte) => byte !== 0)) return formatUuidV4(bytes);
    } catch { /* no WebCrypto: fall through to the last resort */ }
  }

  options.onInsecure?.();
  const random = options.random ?? Math.random;
  for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(random() * 256) & 0xff;
  // Mix in time and a per-process counter without discarding the random bytes.
  let stamp = options.now?.() ?? Date.now();
  for (let i = 0; i < 6; i++) { bytes[i] = (bytes[i] ?? 0) ^ (stamp % 256); stamp = Math.floor(stamp / 256); }
  const counter = (++sequence) >>> 0;
  bytes[0] = (bytes[0] ?? 0) ^ (counter & 0xff);
  bytes[1] = (bytes[1] ?? 0) ^ ((counter >>> 8) & 0xff);
  bytes[2] = (bytes[2] ?? 0) ^ ((counter >>> 16) & 0xff);
  bytes[3] = (bytes[3] ?? 0) ^ ((counter >>> 24) & 0xff);
  return formatUuidV4(bytes);
}
