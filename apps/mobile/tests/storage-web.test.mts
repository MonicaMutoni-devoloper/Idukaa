/**
 * The browser store behind every unsynced sale: which backend is used, what survives a reload, and
 * what happens when the browser refuses to write.
 *   npm run test:compat -w @sms/mobile
 *
 * These run the real `local.web.ts` against a mocked localStorage / IndexedDB, so the rules below are
 * pinned rather than assumed:
 *   - a save is only reported when it was actually persisted;
 *   - a queued operation is never deleted, only given a verdict;
 *   - a verdict cannot be undone by a later retry mark;
 *   - losing IndexedDB keeps the queue by continuing in localStorage;
 *   - with no store at all, writes fail and the caller is told, instead of the app pretending.
 *
 * A fresh module instance per scenario (`?case=…`) is how a browser reload is simulated: the module
 * keeps a read cache, and only a new instance can prove the data came from storage.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMIT_UNCERTAIN, SERVER_ERROR_ATTEMPT_LIMIT } from "../src/synchronization/failure.ts";

// Node exposes a real BroadcastChannel, which the adapter would open and which keeps the test
// process alive for ever. The adapter already treats a missing one as optional.
Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: undefined });

const KEY = "sms.localdb.v1";
let store = new Map<string, string>();
let failWrites = false;

function installLocalStorage() {
  store = new Map();
  failWrites = false;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => {
        if (failWrites) throw Object.assign(new Error("The quota has been exceeded."), { name: "QuotaExceededError" });
        store.set(k, String(v));
      },
      removeItem: (k: string) => { store.delete(k); },
    },
  });
}

function removeIndexedDb() { delete (globalThis as any).indexedDB; }

/** An IndexedDB that exists but cannot open — private mode, or a database the browser has locked. */
function installBrokenIndexedDb() {
  (globalThis as any).indexedDB = {
    open() {
      const req: any = {};
      setTimeout(() => { req.error = new Error("indexeddb open failed"); req.onerror?.(); }, 0);
      return req;
    },
  };
}

async function freshDb(caseName: string) {
  return import(`../src/database/local.web.ts?case=${caseName}`) as Promise<typeof import("../src/database/local.web.ts")>;
}

test("a queued sale survives a reload and is only given a verdict, never deleted", async () => {
  installLocalStorage();
  removeIndexedDb();
  const db = await freshDb("ls");
  await db.initDb();
  assert.equal(db.storageBackend(), "localstorage");
  assert.deepEqual(db.storageStatus(), { backend: "localstorage", usable: true, reason: null });

  await db.kvSet("local.shop", "shop-1");
  await db.upsertLocalProduct({ id: "p1", code: "P1", name: "Sugar", unit: "kg", sellingPrice: 1_000, lowStockThreshold: 1, initialQty: 0 });
  await db.enqueue("u1", "op-1", "sale.create", { saleId: "s1" }, { p1: -1_000 });

  assert.equal((await db.listOutbox("u1", "shop-1")).length, 1);
  const persisted = JSON.parse(store.get(KEY)!);
  assert.equal(persisted.outbox.length, 1, "the row is on disk, not only in the read cache");
  assert.equal(persisted.outbox[0].op_id, "op-1");
  assert.equal(persisted.outbox[0].status, "pending");

  // Reload: a new module instance can only see what was actually stored.
  const reloaded = await freshDb("ls-reload");
  const pending = await reloaded.listOutbox("u1", "shop-1");
  assert.equal(pending.length, 1, "pending work is still there after a restart");
  assert.equal((await reloaded.outboxCounts("u1", "shop-1")).pending, 1);

  await reloaded.applyResults([{ opId: "op-1", status: "applied", stock: { p1: 0 } }]);
  const after = await reloaded.listOutbox("u1", "shop-1");
  assert.equal(after.length, 1, "a confirmed operation is kept as its record, not removed");
  assert.equal(after[0].status, "synced");
  assert.equal((await reloaded.outboxCounts("u1", "shop-1")).pending, 0);
});

test("a reconnect clears a pending retry delay so the queue is pushed at once", async () => {
  installLocalStorage();
  removeIndexedDb();
  const db = await freshDb("reconnect");
  await db.initDb();
  await db.kvSet("local.shop", "shop-1");
  await db.enqueue("u1", "op-1", "sale.create", { saleId: "s1" });
  await db.enqueue("u1", "op-2", "expense.create", { expenseId: "e1" });

  // A push that timed out parks both rows behind their own backoff.
  await db.markRetry(["op-1", "op-2"], "timeout");
  assert.equal((await db.dueOps("u1", "shop-1")).length, 0, "nothing is due while the delay runs");

  // Internet returns before that delay expires; the engine's reconnect path forces `retryNow`.
  await db.retryNow("u1", "shop-1");
  assert.deepEqual(
    (await db.dueOps("u1", "shop-1")).map((r) => r.op_id),
    ["op-1", "op-2"],
    "both become due immediately, in their original order",
  );

  // The server confirms only the first: the confirmed one leaves the queue, the other stays.
  await db.applyResults([{ opId: "op-1", status: "applied" }]);
  assert.deepEqual((await db.dueOps("u1", "shop-1")).map((r) => r.op_id), ["op-2"]);
  assert.equal((await db.listOutbox("u1", "shop-1")).length, 2, "the confirmed row is kept as its record");
});

test("a late retry mark cannot resurrect an operation the server already confirmed", async () => {
  installLocalStorage();
  removeIndexedDb();
  const db = await freshDb("resurrect");
  await db.initDb();
  await db.kvSet("local.shop", "shop-1");
  await db.enqueue("u1", "op-a", "sale.create", { saleId: "s1" });
  await db.enqueue("u1", "op-b", "sale.create", { saleId: "s2" });

  // What a split 413 batch does: the first half is applied, then the request for the second half
  // fails, and the caller marks every row it sent. op-a must stay confirmed.
  await db.applyResults([{ opId: "op-a", status: "applied" }]);
  await db.markRetry(["op-a", "op-b"], "network");

  const rows = await db.listOutbox("u1", "shop-1");
  assert.equal(rows.find((r) => r.op_id === "op-a")?.status, "synced");
  assert.equal(rows.find((r) => r.op_id === "op-b")?.status, "retry");
  assert.equal((await db.outboxCounts("u1", "shop-1")).pending, 1, "only the unconfirmed operation is pending");
});

test("a duplicate verdict releases the optimistic stock delta exactly once", async () => {
  installLocalStorage();
  removeIndexedDb();
  const db = await freshDb("duplicate");
  await db.initDb();
  await db.kvSet("local.shop", "shop-1");
  await db.upsertLocalProduct({ id: "p1", code: "P1", name: "Sugar", unit: "kg", sellingPrice: 1_000, lowStockThreshold: 1, initialQty: 0 });
  await db.enqueue("u1", "op-dup", "sale.create", { saleId: "s1" }, { p1: -1_000 });
  assert.equal((await db.listProducts())[0]?.pending_delta, -1_000);

  // A lost response is retried; the server answers "duplicate" and the same row is applied again.
  await db.applyResults([{ opId: "op-dup", status: "applied", stock: { p1: 0 } }]);
  await db.applyResults([{ opId: "op-dup", status: "duplicate", stock: { p1: 0 } }]);
  assert.equal((await db.listProducts())[0]?.pending_delta, 0, "the delta is not released twice");
  assert.equal((await db.listOutbox("u1", "shop-1"))[0]?.status, "synced");
});

test("a refused write is reported and leaves no phantom sale in memory", async () => {
  installLocalStorage();
  removeIndexedDb();
  const db = await freshDb("quota");
  await db.initDb();
  await db.kvSet("local.shop", "shop-1");

  failWrites = true;
  await assert.rejects(
    db.enqueue("u1", "op-quota", "sale.create", { saleId: "s-quota" }),
    (e: any) => e?.name === "QuotaExceededError",
    "the screen must be able to say the sale was not saved",
  );
  failWrites = false;

  assert.equal((await db.listOutbox("u1", "shop-1")).length, 0, "the failed sale is not shown as saved");
  assert.equal(JSON.parse(store.get(KEY)!).outbox.length, 0, "and it is not on disk either");
  // The store is still usable for the next attempt.
  await db.enqueue("u1", "op-next", "sale.create", { saleId: "s-next" });
  assert.equal((await db.listOutbox("u1", "shop-1")).length, 1);
});

test("an IndexedDB that cannot open degrades to localStorage and keeps the queue", async () => {
  installLocalStorage();
  installBrokenIndexedDb();
  const db = await freshDb("idb-broken");
  await db.initDb();
  assert.equal(db.storageBackend(), "localstorage", "the sync screen must name the store really in use");
  assert.equal(db.storageStatus().usable, true);
  await db.kvSet("local.shop", "shop-1");
  await db.enqueue("u1", "op-idb", "expense.create", { expenseId: "e1" });
  assert.equal(JSON.parse(store.get(KEY)!).outbox.length, 1);
});

test("localStorage that exists but refuses writes is not treated as usable", async () => {
  delete (globalThis as any).indexedDB;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("denied"); },
      removeItem: () => { throw new Error("denied"); },
    },
  });
  const db = await freshDb("ls-blocked");
  const status = db.storageStatus();
  assert.equal(status.usable, false);
  assert.equal(status.reason, "localstorage_blocked");
  await assert.rejects(db.initDb(), (e: any) => e?.name === "StorageUnavailableError");
});

test("a lost commit acknowledgement holds the queue without releasing or escalating anything", async () => {
  installLocalStorage();
  removeIndexedDb();
  const db = await freshDb("commit-uncertain");
  await db.initDb();
  await db.kvSet("local.shop", "shop-1");
  await db.upsertLocalProduct({ id: "p1", code: "P1", name: "Sugar", unit: "kg", sellingPrice: 1_000, lowStockThreshold: 1, initialQty: 0 });
  await db.enqueue("u1", "op-unc", "sale.create", { saleId: "s1" }, { p1: -1_000 });
  await db.enqueue("u1", "op-after", "credit.payment.create", { paymentId: "pay1" });

  // The server posted the sale but never got its COMMIT back — far more often than the limit that
  // escalates a proven rollback. Nothing here may be released, counted or filed under review.
  for (let i = 0; i < SERVER_ERROR_ATTEMPT_LIMIT + 4; i++) {
    await db.applyResults([{ opId: "op-unc", status: "conflict", message: COMMIT_UNCERTAIN }]);
  }

  const rows = await db.listOutbox("u1", "shop-1");
  const unc = rows.find((r) => r.op_id === "op-unc")!;
  const after = rows.find((r) => r.op_id === "op-after")!;
  assert.equal(unc.status, "retry", "still queued: the outcome is unknown, not a refusal");
  assert.equal(unc.attempts, 0, "no attempt is counted, so it can never escalate");
  assert.equal(unc.message, COMMIT_UNCERTAIN, "the row says why it is waiting");
  assert.notEqual(unc.deltas, "{}", "the optimistic figure is kept until the server decides");
  assert.equal((await db.listProducts())[0]?.pending_delta, -1_000, "stock is neither confirmed nor released");
  assert.equal(after.next_attempt_at, unc.next_attempt_at, "later work waits at the same moment, in order");
  assert.ok(unc.next_attempt_at > Date.now(), "the retry is scheduled, not an immediate hot loop");
  assert.equal((await db.outboxCounts("u1", "shop-1")).issues, 0, "nothing is filed under review");

  // The replay settles it: the server had committed, so the same op_id answers duplicate.
  await db.applyResults([{ opId: "op-unc", status: "duplicate", stock: { p1: 0 } }]);
  assert.equal((await db.listOutbox("u1", "shop-1")).find((r) => r.op_id === "op-unc")?.status, "synced");
  assert.equal((await db.listProducts())[0]?.pending_delta, 0, "released exactly once, on the confirmed verdict");
});

test("with no local store at all, startup fails loudly instead of pretending to work offline", async () => {
  delete (globalThis as any).indexedDB;
  delete (globalThis as any).localStorage;
  const db = await freshDb("none");
  assert.deepEqual(db.storageStatus(), { backend: "none", usable: false, reason: "no_storage" });
  await assert.rejects(db.initDb(), (e: any) => e?.name === "StorageUnavailableError");
  await assert.rejects(db.kvSet("k", "v"), (e: any) => e?.name === "StorageUnavailableError");
  await assert.rejects(db.enqueue("u1", "op-none", "sale.create", {}), (e: any) => e?.name === "StorageUnavailableError");
});
