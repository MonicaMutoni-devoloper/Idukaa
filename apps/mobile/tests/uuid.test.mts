/**
 * Operation-id generation in the browser environments Idukaa actually meets.
 *   npm run test:compat -w @sms/mobile
 *
 * The regression this pins: `crypto.randomUUID()` only exists in a secure context, so a shop on
 * plain http:// (a LAN address) got a TypeError for every sale, expense, stock count and the boot
 * device id. `crypto.getRandomValues()` is available there; the Math.random path is the last resort
 * and must stay a last resort.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createUuid, formatUuidV4 } from "../src/services/uuid.ts";

/** A structurally valid v4 UUID: version nibble 4, variant bits 10xx. */
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("a platform with randomUUID uses it unchanged", () => {
  const fixed = "9f1b7e3a-2c4d-4e5f-8a9b-0c1d2e3f4a5b";
  let calls = 0;
  let insecure = 0;
  const id = createUuid({ randomUUID: () => { calls += 1; return fixed; } }, { onInsecure: () => { insecure += 1; } });
  assert.equal(id, fixed);
  assert.equal(calls, 1);
  assert.equal(insecure, 0);
});

test("an insecure context falls back to getRandomValues and still returns a valid v4 id", () => {
  // Exactly what an insecure origin does: the property exists in the polyfill, calling it throws.
  const source = {
    randomUUID: () => { throw new TypeError("crypto.randomUUID is not a function"); },
    getRandomValues: (bytes: Uint8Array) => { bytes.fill(0x07); return bytes; },
  };
  let insecure = 0;
  const id = createUuid(source, { onInsecure: () => { insecure += 1; } });
  assert.match(id, V4);
  assert.equal(id.slice(0, 8), "07070707", "the bytes came from getRandomValues");
  assert.equal(id.slice(19, 23), "8707", "the variant bits were forced, not taken from the source");
  assert.equal(insecure, 0, "a working cryptographic source is not a degraded path");
});

test("randomUUID returning junk does not become an operation id", () => {
  const source = {
    randomUUID: () => "not-a-uuid",
    getRandomValues: (bytes: Uint8Array) => { bytes.fill(0x11); return bytes; },
  };
  const id = createUuid(source);
  assert.match(id, V4);
  assert.equal(id.slice(0, 8), "11111111");
});

test("a getRandomValues that silently does nothing is rejected instead of repeating an id", () => {
  // A broken shim leaving the buffer zeroed would otherwise return the same all-zero UUID for ever.
  const source = { getRandomValues: () => new Uint8Array(16) };
  let insecure = 0;
  const a = createUuid(source, { onInsecure: () => { insecure += 1; }, random: () => 0.5 });
  const b = createUuid(source, { onInsecure: () => { insecure += 1; }, random: () => 0.5 });
  assert.match(a, V4);
  assert.notEqual(a, b);
  assert.equal(insecure, 2);
});

test("with no crypto at all it reports the degraded path and does not silently repeat ids", () => {
  const ids = new Set<string>();
  let insecure = 0;
  for (let i = 0; i < 2_000; i++) {
    // The worst case: a constant PRNG. Time and the per-process counter must still separate ids.
    ids.add(createUuid(undefined, { onInsecure: () => { insecure += 1; }, random: () => 0.5, now: () => 1_700_000_000_000 }));
  }
  assert.equal(ids.size, 2_000, "every id is distinct even from a constant random source");
  assert.equal(insecure, 2_000, "each degraded id is reported, so it can never pass as normal");
  for (const id of ids) assert.match(id, V4);
});

test("a browser exposing only getRandomValues produces unique ids", () => {
  const source = { getRandomValues: (bytes: Uint8Array) => globalThis.crypto.getRandomValues(bytes) };
  const ids = new Set<string>();
  for (let i = 0; i < 5_000; i++) ids.add(createUuid(source));
  assert.equal(ids.size, 5_000);
  for (const id of ids) assert.match(id, V4);
});

test("formatUuidV4 sets the version and variant bits without touching the rest", () => {
  const bytes = new Uint8Array(16);
  bytes[6] = 0xff;
  bytes[8] = 0xff;
  const id = formatUuidV4(bytes);
  assert.match(id, V4);
  assert.equal(id.slice(14, 16), "4f", "version nibble replaces the high nibble of byte 6");
  assert.equal(id.slice(19, 21), "bf", "variant bits keep 10xx from byte 8");
  assert.throws(() => formatUuidV4(new Uint8Array(15)), RangeError);
});
