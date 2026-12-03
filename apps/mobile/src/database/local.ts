import * as SQLite from "expo-sqlite";
import { Paths } from "expo-file-system";
import { lineAmount } from "@sms/shared";
import { retryDelay } from "../synchronization/backoff";
import { AWAITING_OWNER, COMMIT_UNCERTAIN, SERVER_ERROR_PERSISTENT, SERVER_OP_ERROR, escalateServerError } from "../synchronization/failure";

/**
 * Local persistent store. Every operation is saved here in ONE SQLite transaction (with its optimistic stock delta)
 * before the UI reports success, so it survives app kills and restarts. Rows are only marked synced after the server confirms.
 * Platform note: this file is the native (Android) adapter. The web build bundles `local.web.ts`
 * (IndexedDB) instead — Metro resolves the `.web.ts` extension. See docs/OFFLINE.md.
 */
let _db: SQLite.SQLiteDatabase | null = null;
const db = async () => (_db ??= await SQLite.openDatabaseAsync("shop.db"));

export type StorageBackend = "sqlite" | "indexeddb" | "localstorage" | "none";
/** Native builds keep business data in SQLite; the web adapter overrides this. */
export const storageBackend = (): StorageBackend => "sqlite";
/** SQLite is always writable; the web adapter reports a browser that blocks all local storage. */
export const storageStatus = (): { backend: StorageBackend; usable: boolean; reason: string | null } =>
  ({ backend: "sqlite", usable: true, reason: null });

export type OutboxStatus = "pending" | "retry" | "synced" | "conflict" | "rejected" | "pending_approval";
export interface OutboxRow { seq: number; op_id: string; user_id: string; shop_id: string | null; type: string; payload: string; deltas: string; status: OutboxStatus; attempts: number; next_attempt_at: number; message: string | null; created_at: string; synced_at?: string | null }
export interface LocalRecord { op_id: string; shop_id?: string | null; type: string; at: string; data: string; actor: string | null; created_at: string; status: string }

export interface StorageUsageEntry { key: string; bytes: number; savedAt: string | null; lastAccessAt: string | null; period?: string | null }
export interface StorageUsageSnapshot {
  backend: StorageBackend;
  /** Size of this app's database file, or null when the platform cannot measure it. */
  totalBytes: number | null;
  /** Free space on the device, or null when the platform does not expose it reliably. */
  availableBytes: number | null;
  /** Capacity of the device volume, or null when unknown. */
  deviceTotalBytes: number | null;
  /** KV entries without their values: enough to measure and classify caches without loading them. */
  kvEntries: StorageUsageEntry[];
  recordsBytes: number;
  outboxBytes: number;
  pendingOutboxBytes: number;
  productsBytes: number;
  suppliersBytes: number;
}

export interface LocalCustomer {
  id: string; shop_id?: string | null; name: string; phone: string | null; address: string | null; notes: string | null;
  credit_limit: number; status: "active" | "blocked"; updated_at?: string | null;
  /** Last server-confirmed balance, so an offline repayment can start from a real figure. */
  balance?: number; overdue?: number;
}

export interface LocalProduct {
  id: string; code: string; barcode: string | null; name: string; unit: string; category: string | null;
  selling_price: number; low_threshold: number; on_hand: number; pending_delta: number;
  // Unit configuration (nullable labels fall back to `unit`; factors default to 1 = simple setup).
  purchase_unit?: string | null; selling_unit?: string | null;
  units_per_purchase?: number; units_per_selling?: number;
}

export async function initDb() {
  const d = await db();
  await d.execAsync(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, code TEXT, barcode TEXT, name TEXT NOT NULL, category TEXT, unit TEXT, selling_price INTEGER NOT NULL DEFAULT 0, low_threshold INTEGER NOT NULL DEFAULT 0, on_hand INTEGER NOT NULL DEFAULT 0, pending_delta INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS suppliers (id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT);
    CREATE TABLE IF NOT EXISTS customers (id TEXT PRIMARY KEY, shop_id TEXT, name TEXT NOT NULL, phone TEXT, address TEXT, notes TEXT,
      credit_limit INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', updated_at TEXT,
      balance INTEGER NOT NULL DEFAULT 0, overdue INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS customers_shop ON customers(shop_id, name);
    CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, op_id TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, shop_id TEXT, type TEXT NOT NULL, payload TEXT NOT NULL, deltas TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0, message TEXT, created_at TEXT NOT NULL, synced_at TEXT);
    CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status, next_attempt_at);
    -- Business records saved on this device, keyed by the operation id that will sync them.
    -- The dashboard and every offline figure are calculated from THESE rows, never from a network
    -- response, so a sale, expense or delivery is reportable the moment it is saved. One row per
    -- operation means moving pending -> synced cannot be counted twice (the row is never duplicated).
    CREATE TABLE IF NOT EXISTS records (op_id TEXT PRIMARY KEY, shop_id TEXT, type TEXT NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL, actor TEXT, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS records_at ON records(at);`);
  // Incremental local migrations (SQLite has no ADD COLUMN IF NOT EXISTS): the unit-configuration
  // columns added with the purchase/base/selling-unit feature. No existing rows are touched.
  const cols = (await d.getAllAsync<{ name: string }>("PRAGMA table_info(products)")).map((r) => r.name);
  if (!cols.includes("purchase_unit")) await d.runAsync("ALTER TABLE products ADD COLUMN purchase_unit TEXT");
  if (!cols.includes("selling_unit")) await d.runAsync("ALTER TABLE products ADD COLUMN selling_unit TEXT");
  if (!cols.includes("units_per_purchase")) await d.runAsync("ALTER TABLE products ADD COLUMN units_per_purchase INTEGER NOT NULL DEFAULT 1");
  if (!cols.includes("units_per_selling")) await d.runAsync("ALTER TABLE products ADD COLUMN units_per_selling INTEGER NOT NULL DEFAULT 1");
  // Shop-scoping arrived after the first offline installs. These columns let a device keep the
  // records and queued work it already holds when a different account/shop signs in, instead of
  // deleting them. Existing rows are attributed to the shop currently bound to this device, which
  // is exactly the only shop the previous code allowed them to belong to.
  const obCols = (await d.getAllAsync<{ name: string }>("PRAGMA table_info(outbox)")).map((r) => r.name);
  if (!obCols.includes("shop_id")) await d.runAsync("ALTER TABLE outbox ADD COLUMN shop_id TEXT");
  const recCols = (await d.getAllAsync<{ name: string }>("PRAGMA table_info(records)")).map((r) => r.name);
  if (!recCols.includes("shop_id")) await d.runAsync("ALTER TABLE records ADD COLUMN shop_id TEXT");
  // Credit balances arrived after the first offline installs. Keeping the last server-confirmed
  // figure on the device is what makes the repayment form usable when the network is down; the
  // server remains authoritative when the queued payment is pushed.
  const cuCols = (await d.getAllAsync<{ name: string }>("PRAGMA table_info(customers)")).map((r) => r.name);
  if (!cuCols.includes("balance")) await d.runAsync("ALTER TABLE customers ADD COLUMN balance INTEGER NOT NULL DEFAULT 0");
  if (!cuCols.includes("overdue")) await d.runAsync("ALTER TABLE customers ADD COLUMN overdue INTEGER NOT NULL DEFAULT 0");
  await d.runAsync("CREATE INDEX IF NOT EXISTS outbox_shop ON outbox(shop_id, status, next_attempt_at)");
  await d.runAsync("CREATE INDEX IF NOT EXISTS records_shop_at ON records(shop_id, at)");
  const bound = (await d.getFirstAsync<{ v: string }>("SELECT v FROM kv WHERE k='local.shop'"))?.v ?? null;
  if (bound) {
    await d.runAsync("UPDATE outbox SET shop_id=? WHERE shop_id IS NULL", [bound]);
    await d.runAsync("UPDATE records SET shop_id=? WHERE shop_id IS NULL", [bound]);
  }
}
export const kvGet = async (k: string) => (await (await db()).getFirstAsync<{ v: string }>("SELECT v FROM kv WHERE k=?", [k]))?.v ?? null;

/**
 * Measured storage for the Offline Center. Values are never returned, only their byte lengths,
 * so opening the screen cannot load the whole report archive into memory on a low-end phone.
 */
export async function storageUsage(): Promise<StorageUsageSnapshot> {
  const d = await db();
  const pages = await d.getFirstAsync<{ page_count: number }>("PRAGMA page_count");
  const pageSize = await d.getFirstAsync<{ page_size: number }>("PRAGMA page_size");
  const totalBytes = pages?.page_count && pageSize?.page_size ? pages.page_count * pageSize.page_size : null;

  let availableBytes: number | null = null;
  let deviceTotalBytes: number | null = null;
  try {
    const free = Number(Paths.availableDiskSpace);
    const total = Number(Paths.totalDiskSpace);
    if (Number.isFinite(free) && free > 0) availableBytes = free;
    if (Number.isFinite(total) && total > 0) deviceTotalBytes = total;
  } catch { /* not exposed on this platform */ }

  let kvEntries: StorageUsageEntry[] = [];
  try {
    const rows = await d.getAllAsync<{ k: string; bytes: number; savedAt: string | null; lastAccessAt: string | null; period: string | null }>(
      `SELECT k, LENGTH(v) AS bytes,
         CASE WHEN json_valid(v) THEN json_extract(v, '$.savedAt') END AS savedAt,
         CASE WHEN json_valid(v) THEN json_extract(v, '$.lastAccessAt') END AS lastAccessAt,
         CASE WHEN json_valid(v) THEN json_extract(v, '$.period') END AS period
       FROM kv`);
    kvEntries = rows.map((r) => ({ key: r.k, bytes: Number(r.bytes) || 0, savedAt: r.savedAt ?? null, lastAccessAt: r.lastAccessAt ?? null, period: r.period ?? null }));
  } catch {
    // Older SQLite builds without JSON1 still get measured sizes, just no cache timestamps.
    const rows = await d.getAllAsync<{ k: string; bytes: number }>("SELECT k, LENGTH(v) AS bytes FROM kv");
    kvEntries = rows.map((r) => ({ key: r.k, bytes: Number(r.bytes) || 0, savedAt: null, lastAccessAt: null }));
  }

  const sizes = await d.getFirstAsync<{
    recordsBytes: number; outboxBytes: number; pendingOutboxBytes: number; productsBytes: number; suppliersBytes: number;
  }>(`SELECT
    COALESCE((SELECT SUM(LENGTH(op_id)+LENGTH(COALESCE(shop_id,''))+LENGTH(type)+LENGTH(at)+LENGTH(data)+LENGTH(COALESCE(actor,''))+LENGTH(created_at)) FROM records), 0) AS recordsBytes,
    COALESCE((SELECT SUM(LENGTH(op_id)+LENGTH(user_id)+LENGTH(COALESCE(shop_id,''))+LENGTH(type)+LENGTH(payload)+LENGTH(deltas)+LENGTH(COALESCE(message,''))+LENGTH(created_at)) FROM outbox), 0) AS outboxBytes,
    COALESCE((SELECT SUM(LENGTH(op_id)+LENGTH(user_id)+LENGTH(COALESCE(shop_id,''))+LENGTH(type)+LENGTH(payload)+LENGTH(deltas)+LENGTH(COALESCE(message,''))+LENGTH(created_at)) FROM outbox WHERE status <> 'synced'), 0) AS pendingOutboxBytes,
    COALESCE((SELECT SUM(LENGTH(id)+LENGTH(COALESCE(code,''))+LENGTH(COALESCE(barcode,''))+LENGTH(name)+LENGTH(COALESCE(category,''))+LENGTH(unit)+LENGTH(COALESCE(purchase_unit,''))+LENGTH(COALESCE(selling_unit,''))) FROM products), 0) AS productsBytes,
    COALESCE((SELECT SUM(LENGTH(id)+LENGTH(name)+LENGTH(COALESCE(phone,''))) FROM suppliers), 0) AS suppliersBytes`);

  return {
    backend: "sqlite",
    totalBytes,
    availableBytes,
    deviceTotalBytes,
    kvEntries,
    recordsBytes: Number(sizes?.recordsBytes) || 0,
    outboxBytes: Number(sizes?.outboxBytes) || 0,
    pendingOutboxBytes: Number(sizes?.pendingOutboxBytes) || 0,
    productsBytes: Number(sizes?.productsBytes) || 0,
    suppliersBytes: Number(sizes?.suppliersBytes) || 0,
  };
}
export const kvSet = async (k: string, v: string) => { await (await db()).runAsync("INSERT INTO kv(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", [k, v]); };
export const kvDelete = async (k: string) => { await (await db()).runAsync("DELETE FROM kv WHERE k=?", [k]); };
/** Keys (and raw values) under a prefix, used by the bounded offline-cache cleanup. */
export const kvList = async (prefix: string) => (await db()).getAllAsync<{ k: string; v: string }>("SELECT k, v FROM kv WHERE k LIKE ?", [`${prefix}%`]);
/** How many products this device holds for the bound shop (empty catalogue detection). */
export const productCount = async () => ((await (await db()).getFirstAsync<{ n: number }>("SELECT COUNT(*) n FROM products"))?.n ?? 0);
/**
 * Forget this account's incremental pull cursor so the next pull starts from the beginning.
 * Only used to repair a device whose cursor says "up to date" while the catalogue is empty —
 * the outbox and every saved record are untouched, and the re-pull is an idempotent upsert.
 */
export const resetSyncCursor = async (userId: string) => (await db()).runAsync("DELETE FROM kv WHERE k=?", [`cp:${userId}`]);

/**
 * Bind the cached catalogue to exactly one shop. Products and suppliers are per-shop data, but
 * the store itself is shared by every account that signs in on this device, so on each sign-in
 * and session restore this compares the bound shop against the signed-in user's: a different shop
 * drops the other shop's cached catalogue and sync checkpoints (forcing a full re-pull).
 *
 * Records and outbox rows are NOT deleted. They carry a shop_id, so another shop can never see or
 * report them, and the original owner can still sync and report them after signing back in. This
 * is the difference between "switch account" and "throw away saved business data". Same shop =
 * no-op, so the offline cache survives.
 */
export async function bindShop(shopId: string | null) {
  if (!shopId) return; // platform administrator: no shop data to scope
  const d = await db();
  if ((await d.getFirstAsync<{ v: string }>("SELECT v FROM kv WHERE k='local.shop'"))?.v === shopId) return;
  await d.withTransactionAsync(async () => {
    await d.runAsync("DELETE FROM products");
    await d.runAsync("DELETE FROM suppliers");
    await d.runAsync("DELETE FROM kv WHERE k LIKE 'cp:%'"); // checkpoints: next pull starts from scratch for this shop
    await d.runAsync("INSERT INTO kv(k,v) VALUES ('local.shop',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", [shopId]);
  });
}

/** Persist operation + optimistic stock deltas atomically. deltas: productId -> signed milli-units. */
export async function enqueue(userId: string, opId: string, type: string, payload: unknown, deltas: Record<string, number> = {}, local?: () => Promise<unknown>, recordAt?: string, options: { record?: boolean } = {}) {
  const d = await db();
  const now = new Date().toISOString();
  const shopId = (await d.getFirstAsync<{ v: string }>("SELECT v FROM kv WHERE k='local.shop'"))?.v ?? null;
  await d.withTransactionAsync(async () => {
    await d.runAsync("INSERT INTO outbox(op_id,user_id,shop_id,type,payload,deltas,created_at) VALUES (?,?,?,?,?,?,?)", [opId, userId, shopId, type, JSON.stringify(payload), JSON.stringify(deltas), now]);
    for (const [pid, q] of Object.entries(deltas)) await d.runAsync("UPDATE products SET pending_delta = pending_delta + ? WHERE id=?", [q, pid]);
    // The reportable record is committed in the same transaction as the outbox row: if the app dies
    // now, either both exist or neither does — a sale can never be shown as saved without being countable.
    // An alert investigation step is queued work, not a sale or expense: it stays out of the
    // local reportable records so the dashboard and report figures never count a decision as trade.
    if (options.record !== false) await d.runAsync("INSERT OR IGNORE INTO records(op_id,shop_id,type,at,data,actor,created_at) VALUES (?,?,?,?,?,NULL,?)",
      [opId, shopId, type, recordAt ?? now, JSON.stringify(payload), now]);
    await local?.();
  });
}

/** Earliest business record for a shop, used as a history boundary when the API omits its creation date. */
export async function earliestRecordAt(shopId: string | null): Promise<string | null> {
  const row = await (await db()).getFirstAsync<{ at: string | null }>(
    "SELECT MIN(at) AS at FROM records WHERE COALESCE(shop_id,'')=?", [shopId ?? ""]);
  return row?.at && !Number.isNaN(Date.parse(row.at)) ? row.at : null;
}

/** Every record saved on this device for the bound shop, with its sync verdict. */
export const listRecords = async () =>
  (await db()).getAllAsync<LocalRecord>(
    `SELECT r.op_id, r.type, r.at, r.data, r.actor, r.created_at, COALESCE(o.status, 'pending') AS status
       FROM records r LEFT JOIN outbox o ON o.op_id = r.op_id
      WHERE r.shop_id = (SELECT v FROM kv WHERE k='local.shop')
      ORDER BY r.at, r.op_id`);
export const upsertLocalProduct = async (p: { id: string; code: string; barcode?: string | null; name: string; category?: string | null; unit: string; sellingPrice: number; lowStockThreshold: number; initialQty?: number; purchaseUnit?: string | null; sellingUnit?: string | null; unitsPerPurchase?: number; unitsPerSelling?: number }) => {
  const d = await db();
  // Conversion config is part of the local product so offline sales/receipts convert on-device
  // exactly like the server will verify them. In SQLite, NOT NULL columns must not receive explicit
  // NULL values, so factors default to 1 for standard 1:1 products. COALESCE keeps an edit that
  // omits the config from wiping it (mirrors the server's unit_config_locked behaviour).
  await d.runAsync(`INSERT INTO products(id,code,barcode,name,category,unit,selling_price,low_threshold,pending_delta,purchase_unit,selling_unit,units_per_purchase,units_per_selling)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET code=excluded.code,barcode=excluded.barcode,name=excluded.name,category=COALESCE(excluded.category,products.category),unit=excluded.unit,
      selling_price=excluded.selling_price,low_threshold=excluded.low_threshold,
      purchase_unit=COALESCE(excluded.purchase_unit,products.purchase_unit),selling_unit=COALESCE(excluded.selling_unit,products.selling_unit),
      units_per_purchase=COALESCE(excluded.units_per_purchase,products.units_per_purchase),units_per_selling=COALESCE(excluded.units_per_selling,products.units_per_selling)`,
    [p.id, p.code, p.barcode ?? null, p.name, p.category ?? null, p.unit, p.sellingPrice, p.lowStockThreshold, p.initialQty ?? 0,
     p.purchaseUnit ?? null, p.sellingUnit ?? null, p.unitsPerPurchase ?? 1, p.unitsPerSelling ?? 1]);
};
export const upsertLocalSupplier = async (s: { id: string; name: string; phone?: string }) => (await db()).runAsync("INSERT INTO suppliers(id,name,phone) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name", [s.id, s.name, s.phone ?? null]);

export const dueOps = async (userId: string, shopId: string | null, limit = 50) => (await db()).getAllAsync<OutboxRow>(
  // pending_approval is polled slowly: the owner may approve on another device, and the next pass
  // reconciles this outbox row without the manager re-entering the sale.
  "SELECT * FROM outbox WHERE user_id=? AND COALESCE(shop_id,'')=? AND status IN ('pending','retry','pending_approval') AND next_attempt_at<=? ORDER BY seq LIMIT ?",
  [userId, shopId ?? "", Date.now(), limit]);
/** Queued alert investigation steps, oldest first — the source of the offline optimistic state. */
export const alertOps = async (userId: string, shopId: string | null) => (await db()).getAllAsync<OutboxRow>(
  "SELECT * FROM outbox WHERE user_id=? AND COALESCE(shop_id,'')=? AND type='alert.action' ORDER BY seq", [userId, shopId ?? ""]);
export const listOutbox = async (userId: string, shopId: string | null) => (await db()).getAllAsync<OutboxRow>(
  "SELECT * FROM outbox WHERE user_id=? AND COALESCE(shop_id,'')=? ORDER BY seq DESC LIMIT 200", [userId, shopId ?? ""]);
export const outboxCounts = async (userId: string, shopId: string | null) => {
  const rows = await (await db()).getAllAsync<{ status: string; n: number }>(
    "SELECT status, COUNT(*) n FROM outbox WHERE user_id=? AND COALESCE(shop_id,'')=? GROUP BY status", [userId, shopId ?? ""]);
  const g = (s: string) => rows.find(r => r.status === s)?.n ?? 0;
  return { pending: g("pending") + g("retry"), issues: g("conflict") + g("rejected"), awaitingApproval: g("pending_approval") };
};

/**
 * Apply server verdicts. Whatever the verdict, the optimistic delta is released, and an
 * applied/duplicate verdict carries the server's authoritative on-hand for the products the
 * operation touched. Writing it here (not only on the next pull) is what keeps a recorded delivery
 * or sale correct when the follow-up pull cannot run; the pull still reconciles everything else.
 */
export async function applyResults(results: { opId: string; status: string; message?: string; stock?: Record<string, number> }[]) {
  const d = await db();
  await d.withTransactionAsync(async () => {
    for (const r of results) {
      const row = await d.getFirstAsync<OutboxRow & { type: string; payload: string; seq: number }>("SELECT deltas, type, payload, status, seq, attempts FROM outbox WHERE op_id=?", [r.opId]); if (!row) continue;
      // The commit acknowledgement was lost: the server may or may not have applied this operation.
      // Nothing is known, so nothing is settled — the optimistic figure stays (releasing it would
      // claim a sale the server may have posted), the row stays queued, and everything behind it is
      // held to the same retry time so order survives. Unlike `server_error` no attempt is counted
      // and nothing is ever escalated: the idempotent replay decides on a later pass.
      if (r.status === "conflict" && r.message === COMMIT_UNCERTAIN) {
        const at = Date.now() + retryDelay(1);
        await d.runAsync("UPDATE outbox SET status='retry', message=?, next_attempt_at=? WHERE op_id=?", [COMMIT_UNCERTAIN, at, row.op_id]);
        await d.runAsync(
          "UPDATE outbox SET next_attempt_at=?, status=CASE WHEN status='pending' THEN 'retry' ELSE status END WHERE seq>? AND status IN ('pending','retry')",
          [at, row.seq]);
        continue;
      }
      // The server failed on this operation (not a business rule): nothing was applied, so the
      // optimistic figure stays and the operation AND everything queued behind it are held for a
      // later retry. Work is never turned into a conflict just because the server had a bad moment.
      if (r.status === "conflict" && r.message === SERVER_OP_ERROR) {
        const attempts = (row.attempts ?? 0) + 1;
        // A defect that fails on the same operation every time makes that hold permanent: every
        // later sale waits behind it for ever. Past the limit this operation alone is filed under
        // "Needs review" (kept, never deleted, with its optimistic figure released because the
        // server rolled it back) and the work behind it is released in its original order.
        if (escalateServerError(attempts)) {
          for (const [pid, q] of Object.entries(JSON.parse(row.deltas) as Record<string, number>)) {
            await d.runAsync("UPDATE products SET pending_delta = pending_delta - ? WHERE id=?", [q, pid]);
          }
          await d.runAsync("UPDATE outbox SET status='conflict', attempts=?, message=?, deltas='{}' WHERE op_id=?",
            [attempts, SERVER_ERROR_PERSISTENT, row.op_id]);
          await d.runAsync("UPDATE outbox SET next_attempt_at=0 WHERE seq>? AND status IN ('pending','retry')", [row.seq]);
          continue;
        }
        const held = await d.getAllAsync<{ op_id: string; attempts: number }>(
          "SELECT op_id, attempts FROM outbox WHERE seq>=? AND status IN ('pending','retry','pending_approval') ORDER BY seq", [row.seq]);
        // One shared retry time: the held operation and everything behind it become due together,
        // so they are pushed in their original order rather than racing each other.
        const at = Date.now() + retryDelay(attempts);
        for (const h of held) {
          await d.runAsync("UPDATE outbox SET status='retry', attempts=?, next_attempt_at=?, message=? WHERE op_id=?",
            [(h.attempts ?? 0) + 1, at, SERVER_OP_ERROR, h.op_id]);
        }
        continue;
      }
      for (const [pid, q] of Object.entries(JSON.parse(row.deltas) as Record<string, number>)) await d.runAsync("UPDATE products SET pending_delta = pending_delta - ? WHERE id=?", [q, pid]);
      if (r.status === "applied" || r.status === "duplicate") {
        for (const [pid, onHand] of Object.entries(r.stock ?? {})) {
          if (typeof onHand === "number" && Number.isFinite(onHand)) await d.runAsync("UPDATE products SET on_hand=? WHERE id=?", [onHand, pid]);
        }
      }
      // A refused repayment never reached the ledger: put the optimistic local balance back so the
      // screen does not keep claiming money was received. Only restore once, on the first verdict.
      if ((r.status === "rejected" || r.status === "conflict") && row.type === "credit.payment.create"
        && row.status !== "rejected" && row.status !== "conflict") {
        try {
          const p = JSON.parse(row.payload) as { customerId?: string; amount?: number };
          if (p.customerId && p.amount) await d.runAsync(
            "UPDATE customers SET balance=COALESCE(balance,0)+? WHERE id=? AND shop_id=(SELECT v FROM kv WHERE k='local.shop')",
            [Math.max(0, Math.round(p.amount)), p.customerId]);
        } catch { /* a malformed legacy payload must not block the verdict */ }
      }
      // A refused credit sale never created a debt: take the optimistic balance back off once.
      if ((r.status === "rejected" || r.status === "conflict") && row.type === "sale.create"
        && row.status !== "rejected" && row.status !== "conflict") {
        try {
          const p = JSON.parse(row.payload) as { customerId?: string; amountPaid?: number; discount?: number; lines?: { qty: number; unitPrice: number }[] };
          const credit = p.customerId && p.lines
            ? p.lines.reduce((s, l) => s + lineAmount(l.qty, l.unitPrice), 0) - (p.discount ?? 0) - (p.amountPaid ?? 0)
            : 0;
          if (credit > 0 && p.customerId) await d.runAsync(
            "UPDATE customers SET balance=MAX(0, COALESCE(balance,0)-?) WHERE id=? AND shop_id=(SELECT v FROM kv WHERE k='local.shop')",
            [Math.round(credit), p.customerId]);
        } catch { /* a malformed legacy payload must not block the verdict */ }
      }
      // A refused delete never removed the product: put it back in the catalogue once, so it is not
      // hidden on this device for ever by an operation the server declined.
      if ((r.status === "rejected" || r.status === "conflict") && row.type === "product.delete"
        && row.status !== "rejected" && row.status !== "conflict") {
        try {
          const p = JSON.parse(row.payload) as { productId?: string };
          if (p.productId) await d.runAsync("UPDATE products SET active=1 WHERE id=?", [p.productId]);
        } catch { /* a malformed legacy payload must not block the verdict */ }
      }
      const st = r.status === "applied" || r.status === "duplicate" ? "synced" : r.status;
      const next = st === "pending_approval" ? Date.now() + 60_000 : 0;
      // A held operation says WHY it is held: an empty detail made "waiting for the owner" look
      // identical to a record that had failed to leave this device.
      const message = st === "pending_approval" ? r.message ?? AWAITING_OWNER : r.message ?? null;
      await d.runAsync("UPDATE outbox SET status=?, message=?, deltas='{}', synced_at=?, next_attempt_at=? WHERE op_id=?", [st, message, new Date().toISOString(), next, r.opId]);
    }
  });
}
export async function markRetry(opIds: string[], message: string) {
  const d = await db();
  await d.withTransactionAsync(async () => {
    for (const id of opIds) {
      // A batch can be applied and then fail midway (a 413 split, a dropped second half), and the
      // caller marks every row it sent. An operation the server already confirmed must never be
      // turned back into 'retry': it would show as pending work and be pushed a second time.
      const r = await d.getFirstAsync<{ attempts: number }>(
        "SELECT attempts FROM outbox WHERE op_id=? AND status IN ('pending','retry','pending_approval')", [id]);
      if (!r) continue;
      const n = (r.attempts ?? 0) + 1;
      const delay = Math.min(5000 * 2 ** n, 15 * 60_000) * (0.8 + Math.random() * 0.4); // exponential backoff + jitter
      await d.runAsync("UPDATE outbox SET status='retry', attempts=?, next_attempt_at=?, message=? WHERE op_id=?", [n, Date.now() + delay, message, id]);
    }
  });
}
export const retryNow = async (userId: string, shopId: string | null) => (await db()).runAsync(
  "UPDATE outbox SET next_attempt_at=0 WHERE user_id=? AND COALESCE(shop_id,'')=? AND status='retry'", [userId, shopId ?? ""]);

/** Delete only a queued operation that never reached the server as an applied record. */
export const discardOutboxOp = async (userId: string, shopId: string | null, opId: string) => (await db()).runAsync(
  "DELETE FROM outbox WHERE op_id=? AND user_id=? AND COALESCE(shop_id,'')=? AND status IN ('retry','conflict','rejected')",
  [opId, userId, shopId ?? ""]);

export async function applyPull(changes: { entity: string; id: string; data: any }[]) {
  const d = await db();
  await d.withTransactionAsync(async () => {
    for (const c of changes) {
      if (c.entity === "product") { const p = c.data; await d.runAsync("INSERT INTO products(id,code,barcode,name,category,unit,selling_price,low_threshold,on_hand,active,purchase_unit,selling_unit,units_per_purchase,units_per_selling) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET code=excluded.code,barcode=excluded.barcode,name=excluded.name,category=excluded.category,unit=excluded.unit,selling_price=excluded.selling_price,low_threshold=excluded.low_threshold,on_hand=excluded.on_hand,active=excluded.active,purchase_unit=excluded.purchase_unit,selling_unit=excluded.selling_unit,units_per_purchase=excluded.units_per_purchase,units_per_selling=excluded.units_per_selling", [p.id, p.code, p.barcode ?? null, p.name, p.category ?? null, p.unit, p.sellingPrice, p.lowStockThreshold, p.onHand, p.active ? 1 : 0, p.purchaseUnit ?? null, p.sellingUnit ?? null, p.unitsPerPurchase ?? 1, p.unitsPerSelling ?? 1]); }
      if (c.entity === "supplier") await d.runAsync("INSERT INTO suppliers(id,name,phone) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, phone=excluded.phone", [c.data.id, c.data.name, c.data.phone ?? null]);
      if (c.entity === "customer") { const x = c.data; await d.runAsync(
        "INSERT INTO customers(id,shop_id,name,phone,address,notes,credit_limit,status,updated_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,phone=excluded.phone,address=excluded.address,notes=excluded.notes,credit_limit=excluded.credit_limit,status=excluded.status,updated_at=excluded.updated_at",
        [x.id, (await d.getFirstAsync<{ v: string }>("SELECT v FROM kv WHERE k='local.shop'"))?.v ?? null, x.name, x.phone ?? null, x.address ?? null, x.notes ?? null, x.creditLimit ?? 0, x.status ?? "active", new Date().toISOString()]);
        // Balance is not part of the customer sync row; only overwrite it when the server sent one.
        if (x.balance != null || x.overdue != null) await d.runAsync(
          "UPDATE customers SET balance=COALESCE(?,balance), overdue=COALESCE(?,overdue) WHERE id=?", [x.balance ?? null, x.overdue ?? null, x.id]); }
    }
  });
}
/**
 * Hide (or, after a refused delete, restore) a product in this device's catalogue. The row and its
 * history are kept: deletion is soft everywhere, so an offline sale line can still name it.
 */
export async function setLocalProductActive(id: string, active: boolean) {
  const d = await db();
  await d.runAsync("UPDATE products SET active=? WHERE id=?", [active ? 1 : 0, id]);
}

export const listProducts = async (q = "") => (await db()).getAllAsync<LocalProduct>("SELECT * FROM products WHERE active=1 AND (name LIKE ? OR code LIKE ? OR COALESCE(barcode,'') LIKE ?) ORDER BY name LIMIT 300", [`%${q}%`, `%${q}%`, `%${q}%`]);
export const listSuppliers = async () => (await db()).getAllAsync<{ id: string; name: string }>("SELECT id,name FROM suppliers ORDER BY name");
export const listCustomers = async (q = "") => (await db()).getAllAsync<LocalCustomer>(
  "SELECT * FROM customers WHERE shop_id=(SELECT v FROM kv WHERE k='local.shop') AND (name LIKE ? OR COALESCE(phone,'') LIKE ?) ORDER BY name LIMIT 500", [`%${q}%`, `%${q}%`]);
/** Store the server's authoritative balances for the bound shop's cached customers. */
export async function cacheCustomerBalances(rows: { id: string; balance?: number; overdue?: number }[]) {
  const d = await db();
  await d.withTransactionAsync(async () => {
    for (const r of rows) {
      await d.runAsync(
        "UPDATE customers SET balance=?, overdue=?, updated_at=? WHERE id=? AND shop_id=(SELECT v FROM kv WHERE k='local.shop')",
        [Math.max(0, Math.round(Number(r.balance) || 0)), Math.max(0, Math.round(Number(r.overdue) || 0)), new Date().toISOString(), r.id]);
    }
  });
}
/** Apply a queued repayment optimistically so a second offline payment cannot reuse the old balance. */
export const applyLocalCreditPayment = async (customerId: string, amount: number) =>
  (await db()).runAsync(
    "UPDATE customers SET balance=MAX(0, COALESCE(balance,0)-?) WHERE id=? AND shop_id=(SELECT v FROM kv WHERE k='local.shop')",
    [Math.max(0, Math.round(amount)), customerId]);

/**
 * Apply a queued credit sale optimistically, so the next sale in the same session already sees the
 * debt this one created and the limit check on the device is not working from a stale balance.
 */
export const applyLocalCreditSale = async (customerId: string, amount: number) =>
  (await db()).runAsync(
    "UPDATE customers SET balance=COALESCE(balance,0)+? WHERE id=? AND shop_id=(SELECT v FROM kv WHERE k='local.shop')",
    [Math.max(0, Math.round(amount)), customerId]);

/**
 * Store a customer captured at the counter straight away: the credit sale that follows references
 * this id, and the person must be visible in the picker and on the statement before it syncs.
 */
export async function upsertLocalCustomer(c: {
  id: string; name: string; phone: string; address?: string | null; creditLimit?: number;
}) {
  const d = await db();
  const shop = (await d.getFirstAsync<{ v: string }>("SELECT v FROM kv WHERE k='local.shop'"))?.v ?? null;
  await d.runAsync(
    `INSERT INTO customers(id,shop_id,name,phone,address,notes,credit_limit,status,updated_at,balance,overdue)
     VALUES (?,?,?,?,?,NULL,?, 'active', ?, 0, 0)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, phone=excluded.phone,
       address=excluded.address, credit_limit=excluded.credit_limit, updated_at=excluded.updated_at`,
    [c.id, shop, c.name, c.phone, c.address ?? null, Math.max(0, Math.round(c.creditLimit ?? 0)), new Date().toISOString()]);
}
