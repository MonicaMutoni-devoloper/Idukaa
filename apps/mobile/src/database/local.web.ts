// Web (PC/PWA) implementation of the local store. expo-sqlite 15 has no web backend, so the
// browser keeps business data in IndexedDB (durable, larger quota than localStorage) behind the
// same API as local.ts. One IndexedDB record holds the whole state, so an outbox row and its
// optimistic stock delta are committed by a single transaction: the UI never reports "saved"
// before both are durable.
//
// Migration: the previous adapter stored the same state shape under localStorage["sms.localdb.v1"].
// On first open we import it into IndexedDB and leave the old key untouched as a recovery copy.
//
// Concurrency: writes are serialized with the Web Locks API when available and re-read the latest
// state under the lock, so two tabs cannot clobber each other's queued operations. Other tabs are
// notified through BroadcastChannel and drop their read cache.
import { lineAmount } from "@sms/shared";
import { retryDelay } from "../synchronization/backoff.ts";
import { AWAITING_OWNER, COMMIT_UNCERTAIN, SERVER_ERROR_PERSISTENT, SERVER_OP_ERROR, escalateServerError } from "../synchronization/failure.ts";
import type { LocalProduct, LocalRecord, OutboxRow, OutboxStatus, StorageBackend, StorageUsageEntry, StorageUsageSnapshot } from "./local";

export type { LocalProduct, LocalRecord, OutboxRow, OutboxStatus, StorageBackend, StorageUsageEntry, StorageUsageSnapshot };

interface LocalSupplier { id: string; name: string; phone?: string | null }
interface WebCustomer { id: string; shop_id: string | null; name: string; phone: string | null; address: string | null; notes: string | null; credit_limit: number; status: "active" | "blocked"; updated_at?: string | null; balance?: number; overdue?: number }
interface WebProduct extends LocalProduct { barcode: string | null; active: number; purchase_unit: string | null; selling_unit: string | null; units_per_purchase: number; units_per_selling: number }
interface State { kv: Record<string, string>; products: WebProduct[]; suppliers: LocalSupplier[]; customers: WebCustomer[]; outbox: OutboxRow[]; records: LocalRecord[]; seq: number }

const IDB_NAME = "sms-local";
const IDB_STORE = "state";
const IDB_KEY = "state";
const LEGACY_KEY = "sms.localdb.v1";
const CHANNEL = "sms-local";

const empty = (): State => ({ kv: {}, products: [], suppliers: [], customers: [], outbox: [], records: [], seq: 0 });

/** Accessing either global can itself throw when the browser blocks site data. */
const detect = (name: "indexedDB" | "localStorage"): boolean => {
  try { return typeof (globalThis as any)[name] !== "undefined" && !!(globalThis as any)[name]; } catch { return false; }
};
const hasIDB = detect("indexedDB");
const hasLS = detect("localStorage");

/** A browser with no usable store: saving would only pretend, so every write fails loudly. */
export class StorageUnavailableError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`local_storage_unavailable:${reason}`);
    this.name = "StorageUnavailableError";
    this.reason = reason;
  }
}

let cache: State | null = null;
let dbPromise: Promise<IDBDatabase | null> | null = null;
let writeChain: Promise<unknown> = Promise.resolve();
/** Resolved lazily: a store can exist and still refuse to open (private mode, corrupt DB). */
let backend: StorageBackend = hasIDB ? "indexeddb" : "none";
let backendReason: string | null = hasIDB ? null : "indexeddb_missing";
let backendResolved = false;

/** Writing one byte is the only honest test: Safari private mode exposes localStorage and throws. */
function localStorageUsable(): boolean {
  if (!hasLS) return false;
  try {
    const probe = "__idukaa_storage_probe__";
    localStorage.setItem(probe, "1");
    localStorage.removeItem(probe);
    return true;
  } catch { return false; }
}

function resolveBackend(): StorageBackend {
  if (backendResolved) return backend;
  backendResolved = true;
  if (hasIDB) { backend = "indexeddb"; backendReason = null; }
  else if (localStorageUsable()) { backend = "localstorage"; backendReason = "indexeddb_missing"; }
  else { backend = "none"; backendReason = hasLS ? "localstorage_blocked" : "no_storage"; }
  return backend;
}

/** Which backend the current browser actually uses (shown on the Sync screen). */
export const storageBackend = (): StorageBackend => resolveBackend();

/** Whether unsynced work can be kept here at all, and the reason when it cannot. */
export const storageStatus = (): { backend: StorageBackend; usable: boolean; reason: string | null } => {
  const resolved = resolveBackend();
  return { backend: resolved, usable: resolved !== "none", reason: resolved === "none" ? backendReason : null };
};

/**
 * Open IndexedDB, degrading to localStorage when the database cannot be opened. Losing the browser's
 * preferred store must not lose the queue: the same state is then written to localStorage, which
 * still holds every pending operation. Returning null means "use the fallback".
 */
function openDb(): Promise<IDBDatabase | null> {
  if (resolveBackend() !== "indexeddb") return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase | null>((resolve, reject) => {
      let settled = false;
      const degrade = (reason: string) => {
        if (settled) return;
        settled = true;
        dbPromise = null;
        if (localStorageUsable()) {
          backend = "localstorage"; backendReason = reason;
          console.warn(`[storage] IndexedDB unavailable (${reason}); continuing in localStorage`);
          resolve(null);
          return;
        }
        backend = "none"; backendReason = reason;
        reject(new StorageUnavailableError(reason));
      };
      let req: IDBOpenDBRequest;
      try { req = indexedDB.open(IDB_NAME, 1); } catch { degrade("indexeddb_open_threw"); return; }
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(IDB_STORE)) req.result.createObjectStore(IDB_STORE); };
      req.onsuccess = () => { if (settled) { req.result.close(); return; } settled = true; resolve(req.result); };
      req.onerror = () => degrade("indexeddb_open_failed");
      // `blocked` is another tab holding an older version. Silently switching store here would split
      // one shop's queue across two backends, so it stays an error until that tab goes away.
      req.onblocked = () => {
        if (settled) return;
        settled = true; dbPromise = null;
        reject(new StorageUnavailableError("indexeddb_blocked"));
      };
    });
  }
  return dbPromise;
}

function idbRead(db: IDBDatabase): Promise<State | null> {
  return new Promise<State | null>((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readonly");
    const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
    req.onsuccess = () => resolve((req.result as State | undefined) ?? null);
    req.onerror = () => reject(req.error ?? new Error("indexeddb_read_failed"));
  });
}

function idbWrite(db: IDBDatabase, s: State): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).put(s, IDB_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("indexeddb_write_failed"));
    tx.onabort = () => reject(tx.error ?? new Error("indexeddb_write_aborted"));
  });
}

function normalize(raw: unknown): State {
  const s = (raw ?? {}) as Partial<State>;
  return {
    kv: s.kv && typeof s.kv === "object" ? s.kv : {},
    products: Array.isArray(s.products) ? s.products.map(normalizeProduct) : [],
    suppliers: Array.isArray(s.suppliers) ? s.suppliers : [],
    customers: Array.isArray(s.customers) ? s.customers : [],
    outbox: Array.isArray(s.outbox) ? s.outbox.map((r) => ({ ...r, shop_id: r.shop_id ?? null })) : [],
    records: Array.isArray(s.records) ? s.records.map((r) => ({ ...r, shop_id: r.shop_id ?? null })) : [],
    seq: typeof s.seq === "number" ? s.seq : (Array.isArray(s.outbox) ? s.outbox.reduce((m, r) => Math.max(m, r.seq ?? 0), 0) : 0),
  };
}

/** Products stored before the unit-conversion feature gain identity conversion (1:1, base labels). */
function normalizeProduct(p: WebProduct): WebProduct {
  return {
    ...p,
    purchase_unit: p.purchase_unit ?? null,
    selling_unit: p.selling_unit ?? null,
    units_per_purchase: Number.isInteger(p.units_per_purchase) && p.units_per_purchase > 0 ? p.units_per_purchase : 1,
    units_per_selling: Number.isInteger(p.units_per_selling) && p.units_per_selling > 0 ? p.units_per_selling : 1,
  };
}

function readLegacy(): State | null {
  if (!hasLS) return null;
  try { const raw = localStorage.getItem(LEGACY_KEY); return raw ? normalize(JSON.parse(raw)) : null; }
  catch (e) {
    // An unreadable stored payload is not the same as an empty store; say so instead of starting
    // fresh, because writing over it would discard the only copy of queued work.
    if (e instanceof SyntaxError) { console.warn("[storage] stored data is not valid JSON; ignoring it", e); return null; }
    throw new StorageUnavailableError("localstorage_read_failed");
  }
}
function writeLegacy(s: State) {
  if (!hasLS) throw new StorageUnavailableError("no_storage");
  try { localStorage.setItem(LEGACY_KEY, JSON.stringify(s)); }
  catch (e) {
    // Quota keeps its own name so the screen can say "storage full"; a browser that blocks site
    // data is a different problem and is named as one. Either way the write is never called saved.
    if ((e as { name?: string } | null)?.name === "QuotaExceededError") throw e;
    throw new StorageUnavailableError("localstorage_write_failed");
  }
}

const channel: BroadcastChannel | null = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(CHANNEL) : null;
channel?.addEventListener("message", () => { cache = null; }); // another tab changed state

async function readState(): Promise<State> {
  if (cache) return cache;
  const db = await openDb();
  // No usable backend: start empty in memory and let the first write fail loudly, instead of
  // reading a store the browser has already refused to open.
  if (!db) return (cache = resolveBackend() === "localstorage" ? readLegacy() ?? empty() : empty());
  const stored = await idbRead(db);
  if (stored) return (cache = normalize(stored));
  const legacy = readLegacy(); // one-time import from the previous web adapter
  const initial = legacy ?? empty();
  await idbWrite(db, initial);
  return (cache = initial);
}

async function persist(s: State) {
  const db = await openDb();
  if (db) await idbWrite(db, s);
  else if (resolveBackend() === "localstorage") writeLegacy(s);
  else throw new StorageUnavailableError(backendReason ?? "no_storage");
  cache = s;
  channel?.postMessage("changed");
}

/** Serialize a read-modify-write so concurrent tabs and screens cannot lose each other's rows. */
function mutate<T>(fn: (s: State) => T): Promise<T> {
  const run = async (): Promise<T> => {
    const work = async () => {
      cache = null; // re-read under the lock: another tab may have written
      const s = await readState();
      const result = fn(s);
      try { await persist(s); }
      // The mutation was applied to an object the cache now holds. If it could not be written, that
      // cache would make an unsaved sale look saved (reports, counters, even a later push); drop it
      // so the next read reflects the durable state, and let the caller report the failure.
      catch (e) { cache = null; throw e; }
      return result;
    };
    const locks = typeof navigator !== "undefined" ? (navigator as any).locks : undefined;
    return locks?.request ? (locks.request("sms-local-write", work) as Promise<T>) : work();
  };
  const p = writeChain.then(run, run);
  writeChain = p.catch(() => undefined);
  return p;
}

export async function initDb() {
  resolveBackend();
  const initial = await readState();
  const bound = initial.kv["local.shop"] ?? null;
  // Migrate rows written before shop-scoping existed. The previous adapter deleted another
  // shop's records on every switch, so everything still present belongs to the bound shop.
  if (bound && (initial.records.some((r) => !r.shop_id) || initial.outbox.some((r) => !r.shop_id))) {
    await mutate((s) => {
      for (const r of s.records) if (!r.shop_id) r.shop_id = bound;
      for (const o of s.outbox) if (!o.shop_id) o.shop_id = bound;
    });
  }
  // A store that just degraded to localStorage must exist before the first read of the day.
  if (resolveBackend() !== "indexeddb") writeLegacy(cache ?? empty());
}

export const kvGet = async (k: string) => (await readState()).kv[k] ?? null;

/**
 * Measured browser storage. `totalBytes` is this app's serialized IndexedDB state; the available
 * figure is the browser's origin estimate, because a web page cannot inspect the whole device.
 */
export async function storageUsage(): Promise<StorageUsageSnapshot> {
  const s = await readState();
  const enc = new TextEncoder();
  const bytes = (v: unknown) => enc.encode(typeof v === "string" ? v : JSON.stringify(v)).length;
  const timestamps = (raw: string): { savedAt: string | null; lastAccessAt: string | null; period: string | null } => {
    try {
      const p = JSON.parse(raw);
      return {
        savedAt: typeof p?.savedAt === "string" ? p.savedAt : null,
        lastAccessAt: typeof p?.lastAccessAt === "string" ? p.lastAccessAt : null,
        period: typeof p?.period === "string" ? p.period : null,
      };
    } catch { return { savedAt: null, lastAccessAt: null, period: null }; }
  };
  const kvEntries: StorageUsageEntry[] = Object.entries(s.kv).map(([key, value]) => ({
    key, bytes: bytes(key) + bytes(value), ...timestamps(value),
  }));
  let availableBytes: number | null = null;
  let deviceTotalBytes: number | null = null;
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (estimate?.quota) {
      deviceTotalBytes = estimate.quota;
      availableBytes = Math.max(0, estimate.quota - (estimate.usage ?? 0));
    }
  } catch { /* the browser does not expose an estimate */ }
  return {
    backend: resolveBackend(),
    totalBytes: bytes(s),
    availableBytes,
    deviceTotalBytes,
    kvEntries,
    recordsBytes: s.records.reduce((n, r) => n + bytes(r), 0),
    outboxBytes: s.outbox.reduce((n, r) => n + bytes(r), 0),
    pendingOutboxBytes: s.outbox.filter((r) => r.status !== "synced").reduce((n, r) => n + bytes(r), 0),
    productsBytes: s.products.reduce((n, p) => n + bytes(p), 0),
    suppliersBytes: s.suppliers.reduce((n, x) => n + bytes(x), 0),
  };
}
export const kvSet = async (k: string, v: string) => mutate((s) => { s.kv[k] = v; });
export const kvDelete = async (k: string) => mutate((s) => { delete s.kv[k]; });
/** Keys (and raw values) under a prefix, used by the bounded offline-cache cleanup. */
export const kvList = async (prefix: string) => Object.entries((await readState()).kv)
  .filter(([k]) => k.startsWith(prefix)).map(([k, v]) => ({ k, v }));
/** How many products this browser holds for the bound shop (empty catalogue detection). */
export const productCount = async () => (await readState()).products.length;
/**
 * Forget this account's incremental pull cursor so the next pull starts from the beginning.
 * Only used to repair a browser whose cursor says "up to date" while the catalogue is empty —
 * the outbox and every saved record are untouched, and the re-pull is an idempotent upsert.
 */
export const resetSyncCursor = async (userId: string) => mutate((s) => { delete s.kv[`cp:${userId}`]; });

/**
 * Bind the cached catalogue to exactly one shop (web counterpart of local.ts#bindShop).
 * Products and suppliers are per-shop data, but the IndexedDB store is shared by every account
 * that signs in on this browser. On sign-in/session restore a different shop drops the previous
 * shop's cached catalogue and sync checkpoints (forcing a full re-pull).
 *
 * Records and outbox rows are retained and scoped by shop_id: the old shop can never read them,
 * and its owner can still recover and sync them after signing back in. Same shop = no-op.
 */
export async function bindShop(shopId: string | null) {
  if (!shopId) return; // platform administrator: no shop data to scope
  if ((await kvGet("local.shop")) === shopId) return;
  await mutate((s) => {
    if (s.kv["local.shop"] === shopId) return; // another tab may have bound it already
    s.products = [];
    s.suppliers = [];
    for (const k of Object.keys(s.kv)) if (k.startsWith("cp:")) delete s.kv[k]; // full re-pull
    s.kv["local.shop"] = shopId;
  });
}

/** Persist operation + optimistic stock deltas atomically. deltas: productId -> signed milli-units. */
export async function enqueue(userId: string, opId: string, type: string, payload: unknown, deltas: Record<string, number> = {}, local?: () => Promise<unknown>, recordAt?: string, options: { record?: boolean } = {}) {
  const now = new Date().toISOString();
  await mutate((s) => {
    const shopId = s.kv["local.shop"] ?? null;
    s.seq += 1;
    s.outbox.push({
      seq: s.seq, op_id: opId, user_id: userId, shop_id: shopId, type, payload: JSON.stringify(payload), deltas: JSON.stringify(deltas),
      status: "pending", attempts: 0, next_attempt_at: 0, message: null, created_at: now, synced_at: null,
    });
    for (const [pid, q] of Object.entries(deltas)) { const p = s.products.find((p) => p.id === pid); if (p) p.pending_delta += q; }
    // Same single write as the outbox row: the reportable record and the queued operation commit together.
    // An alert investigation step is queued work, not a sale/expense, so it never enters the reports.
    if (options.record !== false && !s.records.some((r) => r.op_id === opId)) {
      s.records.push({ op_id: opId, shop_id: shopId, type, at: recordAt ?? now, data: JSON.stringify(payload), actor: null, created_at: now, status: "pending" });
    }
  });
  await local?.();
}

/** Earliest business record for a shop, used as a history boundary when the API omits its creation date. */
export async function earliestRecordAt(shopId: string | null): Promise<string | null> {
  const s = await readState();
  const rows = s.records.filter((r) => (r.shop_id ?? null) === shopId && !Number.isNaN(Date.parse(r.at)));
  if (!rows.length) return null;
  return rows.reduce((first, r) => (r.at < first ? r.at : first), rows[0]!.at);
}

/** Every record saved in this browser, with its sync verdict (the dashboard's only data source offline). */
export async function listRecords() {
  const s = await readState();
  const shop = s.kv["local.shop"] ?? null;
  return s.records.filter((r) => (r.shop_id ?? null) === shop)
    .sort((a, b) => a.at.localeCompare(b.at) || a.op_id.localeCompare(b.op_id)).map((r) => ({
      ...r,
      status: s.outbox.find((o) => o.op_id === r.op_id)?.status ?? "pending",
    }));
}

export async function upsertLocalProduct(p: { id: string; code: string; barcode?: string | null; name: string; category?: string | null; unit: string; sellingPrice: number; lowStockThreshold: number; initialQty?: number; purchaseUnit?: string | null; sellingUnit?: string | null; unitsPerPurchase?: number; unitsPerSelling?: number }) {
  await mutate((s) => {
    const ex = s.products.find((x) => x.id === p.id);
    // COALESCE-like: an edit that omits the conversion config keeps the stored one (the server
    // locks unit configuration on existing products, so local state must not drift from it).
    const cfg = (cur: WebProduct | undefined) => ({
      purchase_unit: p.purchaseUnit ?? cur?.purchase_unit ?? null,
      selling_unit: p.sellingUnit ?? cur?.selling_unit ?? null,
      units_per_purchase: p.unitsPerPurchase ?? cur?.units_per_purchase ?? 1,
      units_per_selling: p.unitsPerSelling ?? cur?.units_per_selling ?? 1,
    });
    if (ex) {
      ex.code = p.code; ex.barcode = p.barcode ?? null; ex.name = p.name; ex.unit = p.unit;
      ex.selling_price = p.sellingPrice; ex.low_threshold = p.lowStockThreshold;
      if (p.category) ex.category = p.category;
      Object.assign(ex, cfg(ex));
    }
    // Opening stock is shown optimistically through pending_delta; the matching delta on the
    // product.upsert operation is released when the server verdict arrives.
    else s.products.push(normalizeProduct({ id: p.id, code: p.code, barcode: p.barcode ?? null, name: p.name, category: p.category ?? null, unit: p.unit, selling_price: p.sellingPrice, low_threshold: p.lowStockThreshold, on_hand: 0, pending_delta: p.initialQty ?? 0, active: 1, ...cfg(undefined) }));
  });
}

/**
 * Hide (or, after a refused delete, restore) a product in this browser's catalogue. The row and its
 * history are kept: deletion is soft everywhere, so a queued sale line can still name it.
 */
export async function setLocalProductActive(id: string, active: boolean) {
  await mutate((s) => {
    const p = s.products.find((x) => x.id === id);
    if (p) p.active = active ? 1 : 0;
  });
}

export async function upsertLocalSupplier(x: { id: string; name: string; phone?: string }) {
  await mutate((s) => {
    const ex = s.suppliers.find((v) => v.id === x.id);
    if (ex) ex.name = x.name; else s.suppliers.push({ id: x.id, name: x.name, phone: x.phone ?? null });
  });
}

export const dueOps = async (userId: string, shopId: string | null, limit = 50) =>
  (await readState()).outbox
    .filter((r) => r.user_id === userId && (r.shop_id ?? null) === shopId && (r.status === "pending" || r.status === "retry" || r.status === "pending_approval") && r.next_attempt_at <= Date.now())
    .sort((a, b) => a.seq - b.seq)
    .slice(0, limit)
    .map((r) => ({ ...r }));

/** Queued alert investigation steps, oldest first — the source of the offline optimistic state. */
export const alertOps = async (userId: string, shopId: string | null) =>
  (await readState()).outbox
    .filter((r) => r.type === "alert.action" && r.user_id === userId && (r.shop_id ?? null) === shopId)
    .sort((a, b) => a.seq - b.seq).map((r) => ({ ...r }));

export const listOutbox = async (userId: string, shopId: string | null) =>
  (await readState()).outbox.filter((r) => r.user_id === userId && (r.shop_id ?? null) === shopId)
    .sort((a, b) => b.seq - a.seq).slice(0, 200).map((r) => ({ ...r }));

export const outboxCounts = async (userId: string, shopId: string | null) => {
  const rows = (await readState()).outbox.filter((r) => r.user_id === userId && (r.shop_id ?? null) === shopId);
  const g = (s: string) => rows.filter((r) => r.status === s).length;
  return { pending: g("pending") + g("retry"), issues: g("conflict") + g("rejected"), awaitingApproval: g("pending_approval") };
};

/**
 * Apply server verdicts. Whatever the verdict, the optimistic delta is released, and an
 * applied/duplicate verdict carries the server's authoritative on-hand for the products the
 * operation touched. Writing it here (not only on the next pull) is what keeps a recorded delivery
 * or sale correct when the follow-up pull cannot run; the pull still reconciles everything else.
 */
export async function applyResults(results: { opId: string; status: string; message?: string; stock?: Record<string, number> }[]) {
  await mutate((s) => {
    for (const r of results) {
      const row = s.outbox.find((x) => x.op_id === r.opId); if (!row) continue;
      // The commit acknowledgement was lost: the server may or may not have applied this operation.
      // Nothing is known, so nothing is settled — the optimistic figure stays, the row stays queued,
      // and everything behind it is held to the same retry time so order survives. Unlike
      // `server_error` no attempt is counted and nothing is ever escalated: the idempotent replay
      // decides on a later pass.
      if (r.status === "conflict" && r.message === COMMIT_UNCERTAIN) {
        const at = Date.now() + retryDelay(1);
        row.status = "retry";
        row.message = COMMIT_UNCERTAIN;
        row.next_attempt_at = at;
        for (const h of s.outbox) {
          if (h.seq <= row.seq || (h.status !== "pending" && h.status !== "retry")) continue;
          h.status = "retry";
          h.next_attempt_at = at;
        }
        continue;
      }
      // The server failed on this operation (not a business rule): nothing was applied, so the
      // optimistic figure stays and the operation AND everything queued behind it are held for a
      // later retry. Work is never turned into a conflict just because the server had a bad moment.
      if (r.status === "conflict" && r.message === SERVER_OP_ERROR) {
        const attempts = row.attempts + 1;
        // A defect that fails on the same operation every time makes that hold permanent: every
        // later sale waits behind it for ever. Past the limit this operation alone is filed under
        // "Needs review" (kept, never deleted, with its optimistic figure released because the
        // server rolled it back) and the work behind it is released in its original order.
        if (escalateServerError(attempts)) {
          for (const [pid, q] of Object.entries(JSON.parse(row.deltas) as Record<string, number>)) {
            const p = s.products.find((x) => x.id === pid); if (p) p.pending_delta -= q;
          }
          row.status = "conflict";
          row.message = SERVER_ERROR_PERSISTENT;
          row.attempts = attempts;
          row.deltas = "{}";
          for (const h of s.outbox) {
            if (h.seq > row.seq && (h.status === "pending" || h.status === "retry")) h.next_attempt_at = 0;
          }
          continue;
        }
        // One shared retry time: the held operation and everything behind it become due together,
        // so they are pushed in their original order rather than racing each other.
        const at = Date.now() + retryDelay(attempts);
        for (const h of s.outbox) {
          if (h.seq < row.seq || (h.status !== "pending" && h.status !== "retry" && h.status !== "pending_approval")) continue;
          h.attempts += 1;
          h.status = "retry";
          h.next_attempt_at = at;
          h.message = SERVER_OP_ERROR;
        }
        continue;
      }
      for (const [pid, q] of Object.entries(JSON.parse(row.deltas) as Record<string, number>)) { const p = s.products.find((p) => p.id === pid); if (p) p.pending_delta -= q; }
      if (r.status === "applied" || r.status === "duplicate") {
        for (const [pid, onHand] of Object.entries(r.stock ?? {})) {
          const p = s.products.find((x) => x.id === pid);
          if (p && typeof onHand === "number" && Number.isFinite(onHand)) p.on_hand = onHand;
        }
      }
      // A refused repayment never reached the ledger: restore the optimistic local balance once.
      if ((r.status === "rejected" || r.status === "conflict") && row.type === "credit.payment.create"
        && row.status !== "rejected" && row.status !== "conflict") {
        try {
          const p = JSON.parse(row.payload) as { customerId?: string; amount?: number };
          const cu = p.customerId ? s.customers.find((x) => x.id === p.customerId) : undefined;
          if (cu && p.amount) cu.balance = Math.max(0, Number(cu.balance ?? 0)) + Math.max(0, Math.round(p.amount));
        } catch { /* malformed legacy payload must not block the verdict */ }
      }
      // A refused credit sale never created a debt: take the optimistic balance back off once.
      if ((r.status === "rejected" || r.status === "conflict") && row.type === "sale.create"
        && row.status !== "rejected" && row.status !== "conflict") {
        try {
          const p = JSON.parse(row.payload) as { customerId?: string; amountPaid?: number; discount?: number; lines?: { qty: number; unitPrice: number }[] };
          const credit = p.customerId && p.lines
            ? p.lines.reduce((sum, l) => sum + lineAmount(l.qty, l.unitPrice), 0) - (p.discount ?? 0) - (p.amountPaid ?? 0)
            : 0;
          const cu = p.customerId ? s.customers.find((x) => x.id === p.customerId) : undefined;
          if (cu && credit > 0) cu.balance = Math.max(0, Number(cu.balance ?? 0) - Math.round(credit));
        } catch { /* malformed legacy payload must not block the verdict */ }
      }
      // A refused delete never removed the product: put it back in the catalogue once, so it is not
      // hidden on this device for ever by an operation the server declined.
      if ((r.status === "rejected" || r.status === "conflict") && row.type === "product.delete"
        && row.status !== "rejected" && row.status !== "conflict") {
        try {
          const p = JSON.parse(row.payload) as { productId?: string };
          const prod = p.productId ? s.products.find((x) => x.id === p.productId) : undefined;
          if (prod) prod.active = 1;
        } catch { /* a malformed legacy payload must not block the verdict */ }
      }
      row.status = (r.status === "applied" || r.status === "duplicate" ? "synced" : r.status) as OutboxStatus;
      // A held operation says WHY it is held: an empty detail made "waiting for the owner" look
      // identical to a record that had failed to leave this device.
      row.message = r.status === "pending_approval" ? r.message ?? AWAITING_OWNER : r.message ?? null;
      row.deltas = "{}";
      row.synced_at = new Date().toISOString();
      row.next_attempt_at = row.status === "pending_approval" ? Date.now() + 60_000 : 0;
    }
  });
}

export async function markRetry(opIds: string[], message: string) {
  const now = Date.now();
  await mutate((s) => {
    for (const id of opIds) {
      const r = s.outbox.find((x) => x.op_id === id); if (!r) continue;
      // A batch can be applied and then fail midway (a 413 split, a dropped second half), and the
      // caller marks every row it sent. An operation the server already confirmed must never be
      // turned back into 'retry': it would show as pending work and be pushed a second time.
      if (r.status !== "pending" && r.status !== "retry" && r.status !== "pending_approval") continue;
      r.attempts += 1;
      const delay = Math.min(5000 * 2 ** r.attempts, 15 * 60_000) * (0.8 + Math.random() * 0.4); // exponential backoff + jitter
      r.status = "retry"; r.next_attempt_at = now + delay; r.message = message;
    }
  });
}

export const retryNow = async (userId: string, shopId: string | null) =>
  mutate((s) => { for (const r of s.outbox) if (r.user_id === userId && (r.shop_id ?? null) === shopId && r.status === "retry") r.next_attempt_at = 0; });

/** Delete only a queued operation that never reached the server as an applied record. */
export const discardOutboxOp = async (userId: string, shopId: string | null, opId: string) =>
  mutate((s) => {
    s.outbox = s.outbox.filter((x) => !(x.op_id === opId && x.user_id === userId
      && (x.shop_id ?? null) === shopId && ["retry", "conflict", "rejected"].includes(x.status)));
  });

export async function applyPull(changes: { entity: string; id: string; data: any }[]) {
  await mutate((s) => {
    for (const c of changes) {
      if (c.entity === "product") {
        const p = c.data; const ex = s.products.find((x) => x.id === p.id);
        const row: WebProduct = { id: p.id, code: p.code, barcode: p.barcode ?? null, name: p.name, category: p.category ?? null, unit: p.unit, selling_price: p.sellingPrice, low_threshold: p.lowStockThreshold, on_hand: p.onHand, active: p.active ? 1 : 0, pending_delta: ex?.pending_delta ?? 0,
          purchase_unit: p.purchaseUnit ?? null, selling_unit: p.sellingUnit ?? null,
          units_per_purchase: Number.isInteger(p.unitsPerPurchase) && p.unitsPerPurchase > 0 ? p.unitsPerPurchase : 1,
          units_per_selling: Number.isInteger(p.unitsPerSelling) && p.unitsPerSelling > 0 ? p.unitsPerSelling : 1 };
        if (ex) Object.assign(ex, row); else s.products.push(row);
      }
      if (c.entity === "supplier") {
        const ex = s.suppliers.find((x) => x.id === c.data.id);
        if (ex) { ex.name = c.data.name; ex.phone = c.data.phone ?? null; } else s.suppliers.push({ id: c.data.id, name: c.data.name, phone: c.data.phone ?? null });
      }
      if (c.entity === "customer") {
        const x = c.data; const ex = s.customers.find((v) => v.id === x.id);
        const row: WebCustomer = { id: x.id, shop_id: s.kv["local.shop"] ?? null, name: x.name, phone: x.phone ?? null, address: x.address ?? null, notes: x.notes ?? null,
          credit_limit: Number(x.creditLimit) || 0, status: x.status === "blocked" ? "blocked" : "active", updated_at: new Date().toISOString(),
          balance: x.balance != null ? Math.max(0, Math.round(Number(x.balance) || 0)) : ex?.balance ?? 0,
          overdue: x.overdue != null ? Math.max(0, Math.round(Number(x.overdue) || 0)) : ex?.overdue ?? 0 };
        if (ex) Object.assign(ex, row); else s.customers.push(row);
      }
    }
  });
}

export const listCustomers = async (q = "") => {
  const needle = q.trim().toLowerCase(); const s = await readState(); const shop = s.kv["local.shop"] ?? null;
  return s.customers.filter((c) => (c.shop_id ?? null) === shop && (!needle || c.name.toLowerCase().includes(needle) || (c.phone ?? "").toLowerCase().includes(needle)))
    .sort((a, b) => a.name.localeCompare(b.name)).slice(0, 500);
};

/** Store the server's authoritative balances for the bound shop's cached customers. */
export async function cacheCustomerBalances(rows: { id: string; balance?: number; overdue?: number }[]) {
  const shop = (await readState()).kv["local.shop"] ?? null;
  await mutate((s) => {
    for (const r of rows) {
      const cu = s.customers.find((x) => x.id === r.id && (x.shop_id ?? null) === shop);
      if (!cu) continue;
      cu.balance = Math.max(0, Math.round(Number(r.balance) || 0));
      cu.overdue = Math.max(0, Math.round(Number(r.overdue) || 0));
    }
  });
}
/** Apply a queued repayment optimistically so a second offline payment cannot reuse the old balance. */
export async function applyLocalCreditPayment(customerId: string, amount: number) {
  const shop = (await readState()).kv["local.shop"] ?? null;
  await mutate((s) => {
    const cu = s.customers.find((x) => x.id === customerId && (x.shop_id ?? null) === shop);
    if (cu) cu.balance = Math.max(0, Number(cu.balance ?? 0) - Math.max(0, Math.round(amount)));
  });
}

/** Apply a queued credit sale optimistically, so the next sale sees the debt this one created. */
export async function applyLocalCreditSale(customerId: string, amount: number) {
  const shop = (await readState()).kv["local.shop"] ?? null;
  await mutate((s) => {
    const cu = s.customers.find((x) => x.id === customerId && (x.shop_id ?? null) === shop);
    if (cu) cu.balance = Math.max(0, Number(cu.balance ?? 0) + Math.max(0, Math.round(amount)));
  });
}

/** Store a customer captured at the counter before the operation that creates it has synced. */
export async function upsertLocalCustomer(c: {
  id: string; name: string; phone: string; address?: string | null; creditLimit?: number;
}) {
  const shop = (await readState()).kv["local.shop"] ?? null;
  await mutate((s) => {
    const row: WebCustomer = {
      id: c.id, shop_id: shop, name: c.name, phone: c.phone, address: c.address ?? null, notes: null,
      credit_limit: Math.max(0, Math.round(c.creditLimit ?? 0)), status: "active",
      updated_at: new Date().toISOString(), balance: 0, overdue: 0,
    };
    const ex = s.customers.find((x) => x.id === c.id);
    if (ex) Object.assign(ex, { name: row.name, phone: row.phone, address: row.address, credit_limit: row.credit_limit, updated_at: row.updated_at });
    else s.customers.push(row);
  });
}

export const listProducts = async (q = "") => {
  const needle = q.trim().toLowerCase();
  return (await readState()).products
    .filter((p) => p.active === 1 && (p.name.toLowerCase().includes(needle) || (p.code ?? "").toLowerCase().includes(needle) || (p.barcode ?? "").toLowerCase().includes(needle)))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 300);
};

export const listSuppliers = async () =>
  (await readState()).suppliers.map((s) => ({ id: s.id, name: s.name })).sort((a, b) => a.name.localeCompare(b.name));
