import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { Operation, currentAverageCost, lineAmount, normalizeRwandaPhone, priceBelowCost, replayLedger, toBaseQty, type Movement, type OperationT, type OpResult } from "@sms/shared";
import { Db, isCommitUncertain } from "../db/db.service";
import { audit } from "../audits/audit";
import { canRunOp } from "./op-permissions";
import { AlertConflictError, AlertsService } from "../alerts/alerts.service";
import { ReturnsService } from "../returns/returns.service";
import { PriceConflictError, PricingService } from "../returns/pricing.service";
import { SalesReversalService } from "../sales/reversal.service";
import { SalePostingError, SalePostingService } from "../sales/sale-posting.service";
import { CorrectionsService } from "../corrections/corrections.service";
import { emitShopChange } from "../realtime/hub";
import type { AuthUser } from "../common/auth";

type Kind = "conflict" | "rejected" | "pending_approval";
class BizError extends Error { constructor(public kind: Kind, message: string) { super(message); } }

// Operation roles live in `op-permissions.ts`: OWNER = every manager operation + owner-only routes.
// (The owner used to be refused `sale.create`, `count.submit` and `adjustment.request` here, which
// let a manager do things the shop owner could not.)
/** Adjustment reason → ledger movement type. Loss categories all land in `adjustment`, which the
 *  valuation counts as stock-loss value (supplier returns are excluded: they reverse a purchase). */
const ADJ_TYPE = {
  damage: "damage", expiry: "expiry", correction: "adjustment", supplier_return: "supplier_return", sale_return: "sale_return",
  theft: "adjustment", disposal: "adjustment", supplier_shortage: "adjustment", other: "adjustment",
} as const;
/** Reasons that may only move stock DOWNWARD; `sale_return` only upward; `correction` either way. */
const NEG_ONLY = ["damage", "expiry", "supplier_return", "theft", "disposal", "supplier_shortage", "other"];

@Injectable()
export class SyncService {
  private returns: ReturnsService;
  private pricing: PricingService;
  private posting: SalePostingService;
  private corrections: CorrectionsService;
  constructor(private db: Db, private alerts: AlertsService, returns?: ReturnsService, pricing?: PricingService, posting?: SalePostingService, corrections?: CorrectionsService) {
    // The optional services keep the service constructible in narrow tests; Nest always injects them.
    this.returns = returns ?? new ReturnsService(db);
    this.pricing = pricing ?? new PricingService(db);
    this.posting = posting ?? new SalePostingService(this.pricing);
    this.corrections = corrections ?? new CorrectionsService(db, this.posting, new SalesReversalService());
  }

  /**
   * Product operations queued by an older build used the separate `openingQty`/`openingUnitCost`
   * names. They are mapped onto the current single-contract (`initialQty`/`initialUnitCost`) before
   * validation, so work saved offline on a device that has not updated yet is never silently
   * dropped. New operations must only ever send the current names.
   */
  private static normalize(raw: unknown): unknown {
    const o = raw as { type?: string; payload?: Record<string, unknown> } | null;
    if (o?.type !== "product.upsert" || !o.payload) return raw;
    const p = o.payload;
    if (!("openingQty" in p) && !("openingUnitCost" in p)) return raw;
    return { ...o, payload: { ...p, initialQty: p.initialQty ?? p.openingQty, initialUnitCost: p.initialUnitCost ?? p.openingUnitCost } };
  }

  /**
   * One operation the server cannot process must not take the whole queue with it.
   *
   * `pushOne` only maps the failures it understands; anything else (a database blip, an unmapped
   * constraint, a bug on an operation type) used to propagate and fail the ENTIRE request. The
   * client then retried the same batch, hit the same operation first, and failed again — so one
   * poisonous operation stopped every sale, expense and delivery behind it, on that device, for
   * as long as the row stayed in the outbox. The verdict below is deliberately `conflict` with a
   * named message: the client keeps the operation queued (see `applyResults`), holds the ones
   * behind it so ordering survives, and retries everything with backoff — nothing is discarded.
   * Operations after the failure are simply not answered here; the next pass includes them.
   */
  private unexpected(opId: string, raw: unknown, e: unknown): OpResult {
    const err = e as { name?: string; message?: string; code?: string; detail?: string } | null;
    console.error(JSON.stringify({
      t: new Date().toISOString(),
      evt: "sync.op.failed",
      opId,
      type: (raw as { type?: unknown } | null)?.type,
      error: err?.name ?? "Error",
      pgCode: err?.code,
      message: err?.message?.slice(0, 300),
      pgDetail: err?.detail?.slice(0, 300),
    }));
    return { opId, status: "conflict", message: "server_error" };
  }

  /**
   * A lost `COMMIT` acknowledgement is the one failure that says nothing about the write: the
   * operation may be durable even though the server never heard its own success. It is therefore
   * reported as `conflict` with the message `commit_uncertain` instead of the generic
   * `server_error` (which means "proven rollback, nothing applied").
   *
   * The client treats the two differently on purpose: `server_error` is retried and, after a bounded
   * number of attempts, escalated so the queue behind it keeps moving; `commit_uncertain` is held
   * without counting attempts and releases nothing behind it, because releasing would let dependent
   * work (a repayment before its sale, a sale after the delivery it depends on) be applied against
   * an outcome nobody knows yet. The idempotent replay decides the truth on a later pass: the same
   * `op_id` returns `duplicate` if it committed, or is applied normally if it did not.
   */
  private commitUncertain(opId: string, raw: unknown, e: unknown): OpResult {
    console.error(JSON.stringify({
      t: new Date().toISOString(),
      evt: "sync.op.commit_uncertain",
      opId,
      type: (raw as { type?: unknown } | null)?.type,
      error: ((e as { original?: { message?: string } } | null)?.original?.message ?? (e as { message?: string } | null)?.message)?.slice(0, 300),
    }));
    return { opId, status: "conflict", message: "commit_uncertain" };
  }

  async push(user: AuthUser, device: string, raws: unknown[]): Promise<OpResult[]> {
    // A suspended shop cannot write anything: the whole batch is refused with the reason, and the
    // client keeps its queued work visible instead of it being silently applied or dropped.
    if (user.shopId) {
      const [sh] = await this.db.query("SELECT status FROM shops WHERE id=$1", [user.shopId]);
      if (sh?.status === "suspended") return raws.map((raw) => ({ opId: String((raw as any)?.opId ?? ""), status: "rejected" as const, message: "shop_suspended" }));
    }
    const out: OpResult[] = [];
    // Something actually happened in this push. A replay of an operation the server is still
    // holding is NOT a change: the client re-reads it on every pass (as often as once a minute for
    // a waiting adjustment), and treating each replay as news woke every device in the shop once a
    // minute per waiting operation, for ever, without anything having changed.
    let changed = false;
    for (const raw of raws) { // sequential: preserves client order
      try {
        const pushed = await this.pushOne(user, raw);
        out.push(pushed.result);
        if (pushed.result.status === "applied" || (pushed.fresh && pushed.result.status === "pending_approval")) changed = true;
      }
      catch (e) {
        const opId = String((raw as { opId?: unknown } | null)?.opId ?? "");
        // Unknown outcome: answer for this operation only, with the verdict that keeps it (and every
        // operation behind it) held without being counted as a rollback. Nothing after it is answered
        // or applied here, so ordering survives until the replay settles what really happened.
        if (isCommitUncertain(e)) { out.push(this.commitUncertain(opId, raw, e)); break; }
        out.push(this.unexpected(opId, raw, e));
        break; // keep ordering: later operations wait for a pass that can get past this one
      }
    }
    // One push = one notification for the shop, after the transactions have committed. A
    // pending_approval result is a visible change too (the owner's approvals desk must wake up),
    // even though no stock or money moved yet. Clients answer with their normal pull, so nobody
    // is told what the change was before they may see it.
    if (changed) {
      emitShopChange(user.shopId, raws.map((raw) => String((raw as { type?: unknown })?.type ?? "")));
    }
    return out;
  }

  /** `fresh` means this call created the operation and ran it; a replay of an existing row returns
   *  the stored verdict with `fresh: false`, so callers can tell news from a reminder. */
  private async pushOne(user: AuthUser, raw: unknown): Promise<{ result: OpResult; fresh: boolean }> {
    const opId = String((raw as any)?.opId ?? "");
    const parsed = Operation.safeParse(SyncService.normalize(raw));
    if (!parsed.success) return { result: { opId, status: "rejected", message: `invalid_operation: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}` }, fresh: false };
    const op = parsed.data;
    if (!user.shopId || !canRunOp(user.role, op.type)) return { result: { opId, status: "rejected", message: "role_not_allowed" }, fresh: false };
    const shopId = user.shopId;

    return this.db.tx(async (c) => {
      const ins = await c.query(
        `INSERT INTO operations(op_id,shop_id,user_id,device_id,type,payload,status,client_created_at) VALUES ($1,$2,$3,$4,$5,$6,'applied',$7) ON CONFLICT (op_id) DO NOTHING RETURNING op_id`,
        [op.opId, shopId, user.id, op.deviceId, op.type, JSON.stringify(op.payload), op.createdAt]);
      if (!ins.rowCount) { // idempotent replay: return the ORIGINAL outcome
        const { rows: [ex] } = await c.query("SELECT shop_id,status,message FROM operations WHERE op_id=$1", [op.opId]);
        if (ex.shop_id !== shopId) return { result: { opId, status: "rejected", message: "op_id_in_use" } as OpResult, fresh: false };
        // A replay is still the client's first confirmed answer: it carries the authoritative figure.
        const replayStock = await this.stockFor(c, shopId, op.payload);
        // A credit sale waiting for the owner can be approved between two sync passes. The client
        // keeps retrying this operation, so resolve the verdict from the sale instead of returning
        // "pending" forever and leaving the manager's outbox permanently stuck.
        if (ex.status === "pending_approval" && op.type === "sale.create") {
          const { rows: [sale] } = await c.query("SELECT status FROM sales WHERE shop_id=$1 AND op_id=$2", [shopId, op.opId]);
          if (sale?.status === "posted") {
            await c.query("UPDATE operations SET status='applied', message='approved_after_review' WHERE op_id=$1", [op.opId]);
            return { result: { opId, status: "duplicate", message: "approved_after_review", stock: replayStock } as OpResult, fresh: false };
          }
          if (sale?.status === "rejected") {
            await c.query("UPDATE operations SET status='rejected', message='credit_rejected' WHERE op_id=$1", [op.opId]);
            return { result: { opId, status: "rejected", message: "credit_rejected" } as OpResult, fresh: false };
          }
        }
        return { result: { opId, status: ex.status === "applied" ? "duplicate" : ex.status, message: ex.message ?? undefined, stock: replayStock } as OpResult, fresh: false };
      }
      await c.query("SAVEPOINT op");
      let status: OpResult["status"] = "applied"; let message: string | undefined;
      // Only an operation that committed reads the ledger: after a rollback to the savepoint the
      // figure would describe work that never happened.
      let stock: Record<string, number> | undefined;
      try { const r = await this.apply(c, user, shopId, op); if (r) status = r; stock = await this.stockFor(c, shopId, op.payload); }
      catch (e: any) {
        await c.query("ROLLBACK TO SAVEPOINT op");
        if (e instanceof BizError) { status = e.kind; message = e.message; }
        else if (e?.code === "23505") { status = "conflict"; message = "duplicate_value"; }
        else if (e?.code === "23503" || e?.code === "23514") { status = "rejected"; message = "constraint_violation"; }
        else throw e;
      }
      if (status !== "applied") await c.query("UPDATE operations SET status=$2, message=$3 WHERE op_id=$1", [op.opId, status, message ?? null]);
      await audit(c, { shopId, actorId: user.id, action: `op.${op.type}`, entity: "operation", entityId: op.opId, newValue: { status, ...(op.payload as object) }, reason: message });
      return { result: { opId, status, message, stock }, fresh: true };
    });
  }

  private async policy(c: PoolClient, shopId: string) {
    const { rows: [s] } = await c.query("SELECT below_cost_policy, max_discount_percent, credit_limit_policy FROM shops WHERE id=$1", [shopId]);
    return s as { below_cost_policy: "acknowledge" | "block"; max_discount_percent: number; credit_limit_policy: "block" | "owner_approval" | "reason_override" };
  }

  /** Customer balance derived from posted credit sales, repayments and signed adjustments. */
  private async creditOutstanding(c: PoolClient, shopId: string, customerId: string): Promise<number> {
    const { rows: [r] } = await c.query(
      `SELECT
         COALESCE((SELECT SUM(gross_amount-discount-amount_paid) FROM sales
                    WHERE shop_id=$1 AND customer_id=$2 AND status='posted'),0)
         - COALESCE((SELECT SUM(amount) FROM credit_payments WHERE shop_id=$1 AND customer_id=$2),0)
         + COALESCE((SELECT SUM(amount) FROM credit_adjustments WHERE shop_id=$1 AND customer_id=$2),0) AS owing`,
      [shopId, customerId]);
    return Number(r?.owing ?? 0);
  }
  private async lock(c: PoolClient, shopId: string, ids: string[]): Promise<Map<string, { unitsPerPurchase: number; unitsPerSelling: number }>> {
    const uniq = [...new Set(ids)].sort();
    const { rows } = await c.query("SELECT id, units_per_purchase, units_per_selling FROM products WHERE id = ANY($1::uuid[]) AND shop_id=$2 ORDER BY id FOR UPDATE", [uniq, shopId]);
    if (rows.length !== uniq.length) throw new BizError("rejected", "unknown_product");
    // The unit configuration rides along with the row lock: every quantity conversion below is
    // validated against this authoritative server-side config, never against a client claim.
    return new Map(rows.map((r: any) => [r.id, { unitsPerPurchase: Number(r.units_per_purchase), unitsPerSelling: Number(r.units_per_selling) }]));
  }
  private async onHand(c: PoolClient, productId: string): Promise<number> {
    const { rows: [r] } = await c.query("SELECT COALESCE(SUM(qty),0)::bigint AS q FROM stock_movements WHERE product_id=$1", [productId]); return Number(r.q);
  }
  /**
   * Authoritative on-hand for every product an operation referenced, read inside the operation's
   * transaction. It rides back with the verdict so the device can replace its optimistic figure at
   * the moment the write is confirmed: correctness must not depend on the following pull, which can
   * fail (offline, cold start, server restart) and used to leave a recorded delivery showing zero.
   */
  private async stockFor(c: PoolClient, shopId: string, payload: unknown): Promise<Record<string, number> | undefined> {
    const p = payload as { productId?: string; lines?: { productId?: string }[] } | null;
    const ids = [...new Set([
      ...(p?.productId ? [p.productId] : []),
      ...(Array.isArray(p?.lines) ? p.lines.map((l) => l?.productId).filter((x): x is string => !!x) : []),
    ])];
    if (!ids.length) return undefined;
    const { rows } = await c.query(
      `SELECT product_id, COALESCE(SUM(qty),0)::bigint AS q
         FROM stock_movements WHERE shop_id=$1 AND product_id = ANY($2::uuid[]) GROUP BY product_id`,
      [shopId, ids]);
    const byId = new Map(rows.map((r: { product_id: string; q: string }) => [r.product_id, Number(r.q)]));
    // A product with no movements yet is reported as 0 rather than omitted.
    return Object.fromEntries(ids.map((id) => [id, byId.get(id) ?? 0]));
  }
  /**
   * Perpetual moving weighted average cost per product for the movements already posted, read
   * inside the caller's transaction after `lock()` has taken the product row locks. Posting order
   * (`seq`) is authoritative, not the document timestamp: a delivery entered at 09:22 must be in
   * the average of a sale at 09:30 even though the delivery date is stored at noon.
   */
  private async costsNow(c: PoolClient, shopId: string, productIds: string[]): Promise<Map<string, number>> {
    const ids = [...new Set(productIds)].sort();
    const { rows } = await c.query(
      `SELECT product_id, type, qty, unit_cost,
              to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at, seq
         FROM stock_movements WHERE shop_id=$1 AND product_id = ANY($2::uuid[])
        ORDER BY seq`, [shopId, ids]);
    const by = new Map<string, Movement[]>();
    for (const r of rows) {
      const list = by.get(r.product_id) ?? [];
      list.push({ type: r.type, qty: Number(r.qty), unitCost: r.unit_cost === null ? undefined : Number(r.unit_cost), occurredAt: r.at, seq: Number(r.seq) });
      by.set(r.product_id, list);
    }
    return new Map(ids.map((id) => [id, currentAverageCost(by.get(id) ?? [])]));
  }
  /**
   * The product's ledger state (quantity, moving-average cost and inventory value) inside the
   * caller's transaction, after the product row lock. Used by an owner's stock/cost correction so
   * the movement it posts is the exact difference — never a re-invented balance.
   */
  private async ledgerNow(c: PoolClient, shopId: string, productId: string) {
    const { rows } = await c.query(
      `SELECT type, qty, unit_cost,
              to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at, seq
         FROM stock_movements WHERE shop_id=$1 AND product_id=$2 ORDER BY seq`, [shopId, productId]);
    return replayLedger(rows.map((r: any) => ({
      type: r.type, qty: Number(r.qty), unitCost: r.unit_cost === null ? undefined : Number(r.unit_cost),
      occurredAt: r.at, seq: Number(r.seq),
    })));
  }
  private async mv(c: PoolClient, shopId: string, userId: string, productId: string, type: string, qty: number, unitCost: number | null, src: string, srcId: string, at: string, reason?: string, actedAt?: string) {
    await c.query("INSERT INTO stock_movements(shop_id,product_id,type,qty,unit_cost,source_type,source_id,user_id,reason,occurred_at,acted_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", [shopId, productId, type, qty, unitCost, src, srcId, userId, reason ?? null, at, actedAt ?? new Date().toISOString()]);
    await c.query("UPDATE products SET updated_at=now() WHERE id=$1", [productId]); // drives incremental pull
  }

  /** The selling price entered on a received purchase line becomes the product's current price (audited). */
  private async applySellingPrice(c: PoolClient, shopId: string, userId: string, productId: string, sellingPrice: number | undefined | null, purchaseId: string) {
    if (sellingPrice === undefined || sellingPrice === null) return;
    const { rows: [p] } = await c.query("SELECT selling_price FROM products WHERE id=$1 AND shop_id=$2", [productId, shopId]);
    if (!p || Number(p.selling_price) === sellingPrice) return;
    await c.query("UPDATE products SET selling_price=$2, pending_selling_price=NULL, pending_price_at=NULL, updated_at=now() WHERE id=$1", [productId, sellingPrice]);
    // Same ledger as an explicit price change: the owner's price history shows every price move,
    // including one carried in by a received purchase.
    await this.pricing.recordImpliedChange(c, shopId, userId, productId, Number(p.selling_price), sellingPrice, `purchase ${purchaseId}`);
    await audit(c, { shopId, actorId: userId, action: "product.price_from_purchase", entity: "product", entityId: productId, oldValue: { sellingPrice: Number(p.selling_price) }, newValue: { sellingPrice, purchaseId } });
  }

  private async apply(c: PoolClient, u: AuthUser, shopId: string, op: OperationT): Promise<OpResult["status"] | void> {
    switch (op.type) {
      case "sale.create": {
        // Posting lives in SalePostingService so a correction re-uses the exact same stock locks,
        // unit checks, discount policy, credit rules and cost snapshots as an ordinary sale.
        try {
          const posted = await this.posting.postInTx(c, u, shopId, op.opId, op.payload, { applyDuePrices: true });
          return posted.status === "pending_approval" ? "pending_approval" : undefined;
        } catch (e: any) {
          if (e instanceof SalePostingError) throw new BizError(e.kind, e.message);
          throw e;
        }
      }
      case "purchase.create": {
        const p = op.payload; const cfg = await this.lock(c, shopId, p.lines.map(l => l.productId));
        if (p.supplierId) { const { rowCount } = await c.query("SELECT 1 FROM suppliers WHERE id=$1 AND shop_id=$2", [p.supplierId, shopId]); if (!rowCount) throw new BizError("rejected", "unknown_supplier"); }
        // Conversion validation against the authoritative product config: the natural quantity the
        // buyer entered must convert back to the base quantity, and the advertised factor must be
        // the product's configured one (required, not optional, when the product uses conversion).
        for (const l of p.lines) {
          const units = cfg.get(l.productId)!.unitsPerPurchase;
          if (l.unitFactor !== undefined && l.unitFactor !== units) throw new BizError("rejected", `unit_factor_mismatch:${l.productId}`);
          if (units !== 1) {
            if (l.unitFactor === undefined) throw new BizError("rejected", `unit_factor_required:${l.productId}`);
            if (l.purchaseQty === undefined) throw new BizError("rejected", `purchase_qty_required:${l.productId}`);
          }
          if (l.purchaseQty !== undefined && toBaseQty(l.purchaseQty, units) !== l.qty) throw new BizError("rejected", `unit_conversion_mismatch:${l.productId}`);
        }
        const total = p.lines.reduce((s, l) => s + lineAmount(l.qty, l.unitCost), 0);
        if (p.amountPaid > total) throw new BizError("rejected", "paid_exceeds_total");
        // Below-cost selling prices are an explicit, auditable decision - never silently accepted.
        // unitCost is per BASE unit while sellingPrice is per SELLING unit, so the comparison is
        // cross-multiplied across unit bases (reduces to sellingPrice < unitCost when 1:1).
        const below = p.lines.filter(l => l.sellingPrice !== undefined && priceBelowCost(l.sellingPrice, cfg.get(l.productId)!.unitsPerSelling, l.unitCost));
        if (below.length) {
          const { below_cost_policy } = await this.policy(c, shopId);
          if (below_cost_policy === "block" && u.role !== "owner") throw new BizError("rejected", "below_cost_blocked_by_shop_policy");
          if (!p.belowCostAcknowledged || (p.belowCostReason?.trim().length ?? 0) < 3) throw new BizError("rejected", "below_cost_acknowledgement_required");
        }
        await c.query("INSERT INTO purchases(id,shop_id,op_id,user_id,supplier_id,ordered_at,total_amount,amount_paid,reference,notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [p.purchaseId, shopId, op.opId, u.id, p.supplierId, p.orderedAt, total, p.amountPaid, p.reference ?? null, p.notes ?? null]);
        for (const l of p.lines) await c.query("INSERT INTO purchase_lines(purchase_id,product_id,qty_ordered,unit_cost,selling_price,purchase_unit,unit_factor,qty_entered) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [p.purchaseId, l.productId, l.qty, l.unitCost, l.sellingPrice ?? null, l.purchaseUnit ?? null, l.unitFactor ?? null, l.purchaseQty ?? null]);
        if (below.length) await audit(c, { shopId, actorId: u.id, action: "purchase.below_cost", entity: "purchase", entityId: p.purchaseId, oldValue: { accepted: false }, newValue: { lines: below.map(l => ({ productId: l.productId, unitCost: l.unitCost, sellingPrice: l.sellingPrice })), purchaseTotal: total }, reason: p.belowCostReason });
        if (p.receiveNow) { // full delivery at once; the receipt shares the purchase op id (unique per receipt row)
          await c.query("INSERT INTO goods_receipts(id,shop_id,purchase_id,op_id,user_id,received_at) VALUES (gen_random_uuid(),$1,$2,$3,$4,$5)", [shopId, p.purchaseId, op.opId, u.id, p.orderedAt]);
          for (const l of p.lines) {
            await c.query("UPDATE purchase_lines SET qty_received=qty_ordered WHERE purchase_id=$1 AND product_id=$2", [p.purchaseId, l.productId]);
            await this.mv(c, shopId, u.id, l.productId, "receipt", l.qty, l.unitCost, "purchase", p.purchaseId, p.orderedAt, undefined, op.createdAt);
            await this.applySellingPrice(c, shopId, u.id, l.productId, l.sellingPrice, p.purchaseId);
          }
        }
        return;
      }
      case "receipt.create": { // partial deliveries: cumulative received may never exceed ordered
        const p = op.payload;
        const { rows: [pur] } = await c.query("SELECT id FROM purchases WHERE id=$1 AND shop_id=$2", [p.purchaseId, shopId]);
        if (!pur) throw new BizError("conflict", "purchase_not_found_yet"); // may arrive in a later sync batch
        await this.lock(c, shopId, p.lines.map(l => l.productId));
        await c.query("INSERT INTO goods_receipts(id,shop_id,purchase_id,op_id,user_id,received_at) VALUES ($1,$2,$3,$4,$5,$6)", [p.receiptId, shopId, p.purchaseId, op.opId, u.id, p.receivedAt]);
        for (const l of p.lines) {
          const { rows: [pl] } = await c.query("SELECT id,qty_ordered,qty_received,unit_cost,selling_price FROM purchase_lines WHERE purchase_id=$1 AND product_id=$2 FOR UPDATE", [p.purchaseId, l.productId]);
          if (!pl) throw new BizError("rejected", "product_not_on_purchase");
          if (pl.qty_received + l.qty > pl.qty_ordered) throw new BizError("conflict", `over_receipt:${l.productId}:ordered=${pl.qty_ordered}:received=${pl.qty_received}:now=${l.qty}`);
          await c.query("UPDATE purchase_lines SET qty_received=qty_received+$1 WHERE id=$2", [l.qty, pl.id]);
          await this.mv(c, shopId, u.id, l.productId, "receipt", l.qty, pl.unit_cost, "receipt", p.receiptId, p.receivedAt, undefined, op.createdAt);
          await this.applySellingPrice(c, shopId, u.id, l.productId, pl.selling_price ?? undefined, p.purchaseId);
        }
        return;
      }
      case "expense.create": {
        const p = op.payload;
        await c.query("INSERT INTO expenses(id,shop_id,op_id,user_id,category,amount,paid,incurred_at,note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [p.expenseId, shopId, op.opId, u.id, p.category, p.amount, p.paid, p.incurredAt, p.note ?? null]);
        return;
      }
      /** Correcting an expense never rewrites history: the old and new values are audited, and a
       *  manager may only correct expenses they recorded themselves (owners may correct any). */
      case "expense.update": {
        const p = op.payload;
        const { rows: [old] } = await c.query("SELECT * FROM expenses WHERE id=$1 AND shop_id=$2 FOR UPDATE", [p.expenseId, shopId]);
        if (!old) throw new BizError("conflict", "expense_not_found");
        if (u.role !== "owner" && old.user_id !== u.id) throw new BizError("rejected", "not_your_expense");
        const next = {
          category: p.category ?? old.category,
          amount: p.amount ?? Number(old.amount),
          paid: p.paid ?? old.paid,
          incurredAt: p.incurredAt ?? new Date(old.incurred_at).toISOString(),
          note: p.note === undefined ? old.note : p.note,
        };
        await c.query("UPDATE expenses SET category=$2, amount=$3, paid=$4, incurred_at=$5, note=$6 WHERE id=$1",
          [p.expenseId, next.category, next.amount, next.paid, next.incurredAt, next.note ?? null]);
        await audit(c, {
          shopId, actorId: u.id, action: "expense.updated", entity: "expense", entityId: p.expenseId,
          oldValue: { category: old.category, amount: Number(old.amount), paid: old.paid, incurredAt: new Date(old.incurred_at).toISOString(), note: old.note },
          newValue: next,
        });
        return;
      }
      case "count.submit": { // records expected vs counted. NEVER silently corrects stock; discrepancies open investigations.
        const p = op.payload; await this.lock(c, shopId, p.lines.map(l => l.productId));
        await c.query("INSERT INTO stock_counts(id,shop_id,op_id,user_id,counted_at) VALUES ($1,$2,$3,$4,$5)", [p.countId, shopId, op.opId, u.id, p.countedAt]);
        for (const l of p.lines) {
          const expected = await this.onHand(c, l.productId); const diff = l.counted - expected;
          await c.query("INSERT INTO stock_count_lines(count_id,product_id,expected,counted,difference) VALUES ($1,$2,$3,$4,$5)", [p.countId, l.productId, expected, l.counted, diff]);
          if (diff !== 0) await c.query("INSERT INTO investigations(reference,shop_id,count_id,product_id,difference) VALUES ('INV-'||to_char(now(),'YYYY')||'-'||lpad(nextval('investigation_ref_seq')::text,5,'0'),$1,$2,$3,$4)", [shopId, p.countId, l.productId, diff]);
        }
        return;
      }
      case "adjustment.request": {
        const p = op.payload; await this.lock(c, shopId, [p.productId]);
        const neg = NEG_ONLY.includes(p.reason);
        if ((neg && p.qty > 0) || (p.reason === "sale_return" && p.qty < 0)) throw new BizError("rejected", "wrong_sign_for_reason");
        await c.query("INSERT INTO adjustments(id,shop_id,op_id,product_id,qty,reason,note,refund_amount,requested_by,status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending')", [p.adjustmentId, shopId, op.opId, p.productId, p.qty, p.reason, p.note, p.refundAmount ?? null, u.id]);
        return "pending_approval"; // owner must approve before any stock movement is posted
      }
      /**
       * Register the person taking goods on credit. The phone is normalised first, because it is
       * the identity of the debtor: two spellings of one number must not become two accounts.
       * A manager may register the customer but cannot open a credit line (stored 0), matching
       * `POST /customers`; the owner can. Re-registering the same customer id is an update.
       */
      case "customer.upsert": {
        const p = op.payload;
        const phone = normalizeRwandaPhone(p.phone);
        if (!phone) throw new BizError("rejected", "invalid_phone");
        const { rows: [dupe] } = await c.query(
          "SELECT id FROM customers WHERE shop_id=$1 AND lower(phone)=lower($2) AND id<>$3",
          [shopId, phone, p.customerId]);
        if (dupe) throw new BizError("rejected", `customer_phone_in_use:${dupe.id}`);
        const limit = u.role === "owner" ? Math.max(0, p.creditLimit ?? 0) : 0;
        try {
          await c.query(
            `INSERT INTO customers(id,shop_id,name,phone,address,credit_limit) VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (shop_id,id) DO UPDATE SET name=EXCLUDED.name, phone=EXCLUDED.phone,
               address=COALESCE(EXCLUDED.address,customers.address), updated_at=now()`,
            [p.customerId, shopId, p.name, phone, p.address ?? null, limit]);
        } catch (e: any) {
          // The unique (shop, lower(phone)) index is the race-safe version of the check above.
          if (e?.code === "23505") throw new BizError("rejected", "customer_phone_in_use");
          throw e;
        }
        await audit(c, { shopId, actorId: u.id, action: "customer.create", entity: "customer", entityId: p.customerId,
          newValue: { name: p.name, phone, creditLimit: limit } });
        return;
      }
      case "credit.payment.create": {
        const p = op.payload;
        const { rows: [customer] } = await c.query(
          "SELECT id FROM customers WHERE id=$1 AND shop_id=$2 FOR UPDATE", [p.customerId, shopId]);
        if (!customer) throw new BizError("rejected", "unknown_customer");
        const owing = await this.creditOutstanding(c, shopId, p.customerId);
        if (p.amount > owing) throw new BizError("rejected", `payment_exceeds_balance:${owing}`);
        try {
          await c.query(
            "INSERT INTO credit_payments(id,shop_id,customer_id,op_id,user_id,amount,method,paid_at,reference) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
            [p.paymentId, shopId, p.customerId, op.opId, u.id, p.amount, p.method, p.paidAt, p.reference]);
        } catch (e: any) {
          if (e?.code === "23505") throw new BizError("rejected", "payment_reference_already_used");
          throw e;
        }
        await audit(c, { shopId, actorId: u.id, action: "credit.payment.create", entity: "customer", entityId: p.customerId,
          newValue: { paymentId: p.paymentId, amount: p.amount, method: p.method, reference: p.reference, balanceBefore: owing } });
        return;
      }
      case "product.upsert": {
        const p = op.payload;
        // One product row = one initial-stock registration. The advisory lock serialises two create
        // operations carrying the same product id (double submit, retried sync), so the second one
        // sees the existing row and can never post a second `opening` movement: stock is
        // initialized exactly once, and only the first creation is audited as a creation.
        await c.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext('product.upsert'))", [p.productId]);
        const { rows: [ex] } = await c.query("SELECT * FROM products WHERE id=$1", [p.productId]);
        if (ex && ex.shop_id !== shopId) throw new BizError("rejected", "unknown_product");
        // The unit configuration is set at creation and locked afterwards: changing conversion on
        // a product that already has stock would reinterpret every historical quantity.
        if (ex) {
          const stored = {
            purchaseUnit: ex.purchase_unit ?? ex.unit, sellingUnit: ex.selling_unit ?? ex.unit,
            unitsPerPurchase: Number(ex.units_per_purchase), unitsPerSelling: Number(ex.units_per_selling),
          };
          const given = {
            purchaseUnit: p.purchaseUnit, sellingUnit: p.sellingUnit,
            unitsPerPurchase: p.unitsPerPurchase, unitsPerSelling: p.unitsPerSelling,
          };
          if ((given.purchaseUnit !== undefined && given.purchaseUnit !== stored.purchaseUnit)
            || (given.sellingUnit !== undefined && given.sellingUnit !== stored.sellingUnit)
            || (given.unitsPerPurchase !== undefined && given.unitsPerPurchase !== stored.unitsPerPurchase)
            || (given.unitsPerSelling !== undefined && given.unitsPerSelling !== stored.unitsPerSelling)) {
            throw new BizError("rejected", "unit_config_locked");
          }
        }
        await c.query(`INSERT INTO products(id,shop_id,code,barcode,name,category,unit,selling_price,low_stock_threshold,purchase_unit,selling_unit,units_per_purchase,units_per_selling)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
          ON CONFLICT (id) DO UPDATE SET code=$3,barcode=$4,name=$5,category=$6,unit=$7,selling_price=$8,low_stock_threshold=$9,updated_at=now()`,
          [p.productId, shopId, p.code, p.barcode ?? null, p.name, p.category ?? null, p.unit, p.sellingPrice, p.lowStockThreshold,
           p.purchaseUnit ?? null, p.sellingUnit ?? null, p.unitsPerPurchase ?? 1, p.unitsPerSelling ?? 1]);
        const stock = { initialQty: p.initialQty ?? null, initialUnitCost: p.initialUnitCost ?? null, initialStockValue: p.initialQty ? lineAmount(p.initialQty, p.initialUnitCost ?? 0) : 0 };
        if (ex) {
          await this.pricing.recordImpliedChange(c, shopId, u.id, p.productId, Number(ex.selling_price), p.sellingPrice, "product edit");
          await audit(c, { shopId, actorId: u.id, action: "product.update", entity: "product", entityId: p.productId, oldValue: { name: ex.name, selling_price: ex.selling_price, code: ex.code }, newValue: { name: p.name, sellingPrice: p.sellingPrice, code: p.code } });
        } else {
          // Product creation is always audited; initial stock, when supplied, is audited with it
          // (the ledger movement it produced is visible through the stock history).
          if (p.initialQty) await this.mv(c, shopId, u.id, p.productId, "opening", p.initialQty, p.initialUnitCost ?? 0, "product", p.productId, op.createdAt, "initial stock", op.createdAt);
          await audit(c, { shopId, actorId: u.id, action: "product.create", entity: "product", entityId: p.productId,
            newValue: { code: p.code, name: p.name, unit: p.unit, sellingPrice: p.sellingPrice, lowStockThreshold: p.lowStockThreshold, barcode: p.barcode ?? null,
              purchaseUnit: p.purchaseUnit ?? p.unit, sellingUnit: p.sellingUnit ?? p.unit,
              unitsPerPurchase: p.unitsPerPurchase ?? 1, unitsPerSelling: p.unitsPerSelling ?? 1, ...stock } });
        }
        return;
      }
      /**
       * Remove a product from the catalogue (owner). Soft delete, always: the row stays so every past
       * sale, purchase and movement still resolves its name, unit and cost. Repeating the operation
       * is harmless, which is what a retried sync needs.
       */
      case "product.delete": {
        const p = op.payload;
        const { rows: [ex] } = await c.query("SELECT id, name, code, active FROM products WHERE id=$1 AND shop_id=$2 FOR UPDATE", [p.productId, shopId]);
        if (!ex) throw new BizError("rejected", "unknown_product");
        if (ex.active) {
          // Inventory reports value the active catalogue, so a product may only leave the list once
          // the ledger holds none of it. Otherwise its stock value would vanish from the books with
          // no movement explaining it. The owner corrects the figure to 0 first (one screen), then
          // deletes — or keeps the product and its remaining stock.
          const state = await this.ledgerNow(c, shopId, p.productId);
          if (state.onHand !== 0) throw new BizError("rejected", `stock_remaining:${state.onHand}`);
          await c.query("UPDATE products SET active=false, updated_at=now() WHERE id=$1", [p.productId]);
          await audit(c, { shopId, actorId: u.id, action: "product.delete", entity: "product", entityId: p.productId,
            oldValue: { active: true, name: ex.name, code: ex.code }, newValue: { active: false }, reason: p.reason });
        }
        return;
      }
      /**
       * Owner correction of the stock figure and/or the cost basis of an existing product.
       *
       * The device sends the quantity it displayed (`expectedOnHand`); if another device already
       * changed the quantity, this is a conflict and the owner re-reads the figure — an absolute
       * number is never silently applied over work the owner has not seen. The quantity difference
       * is posted as a `count_correction` movement (the existing loss/correction ledger type) and a
       * cost change is a value-only `revaluation` row, so both stay auditable and neither invents
       * a purchase or a sale.
       */
      case "product.correct": {
        const p = op.payload;
        // Same advisory lock as product.upsert: a correction and an edit of the same product can
        // never interleave, and the ledger read below is the state the movement is computed from.
        await c.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext('product.upsert'))", [p.productId]);
        const { rows: [ex] } = await c.query("SELECT id, name, code, active FROM products WHERE id=$1 AND shop_id=$2 FOR UPDATE", [p.productId, shopId]);
        if (!ex) throw new BizError("rejected", "unknown_product");
        if (!ex.active) throw new BizError("rejected", "product_deleted");
        const before = await this.ledgerNow(c, shopId, p.productId);
        if (p.expectedOnHand !== undefined && p.expectedOnHand !== before.onHand) {
          throw new BizError("conflict", `stock_changed_since_seen:${before.onHand}`);
        }
        let onHand = before.onHand;
        if (p.qty !== undefined && p.qty !== onHand) {
          const diff = p.qty - onHand;
          await this.mv(c, shopId, u.id, p.productId, "count_correction", diff, before.avgCost, "product", p.productId, op.createdAt, p.reason, op.createdAt);
          onHand = p.qty;
        }
        let revalued: number | null = null;
        if (p.unitCost !== undefined && onHand > 0) {
          // Re-read: a quantity correction just relieved or added value at the average cost.
          const after = await this.ledgerNow(c, shopId, p.productId);
          const target = lineAmount(onHand, p.unitCost);
          const delta = target - after.value;
          if (delta !== 0) {
            await c.query(
              `INSERT INTO stock_movements(shop_id,product_id,type,qty,unit_cost,source_type,source_id,user_id,reason,occurred_at,acted_at)
               VALUES ($1,$2,'revaluation',0,$3,'product',$4,$5,$6,$7,$8)`,
              [shopId, p.productId, delta, p.productId, u.id, p.reason, op.createdAt, op.createdAt]);
            await c.query("UPDATE products SET updated_at=now() WHERE id=$1", [p.productId]);
            await audit(c, { shopId, actorId: u.id, action: "product.revalue", entity: "product", entityId: p.productId,
              oldValue: { onHand, avgCost: after.avgCost, value: after.value }, newValue: { unitCost: p.unitCost, value: target }, reason: p.reason });
            revalued = delta;
          }
        }
        await audit(c, { shopId, actorId: u.id, action: "product.correct", entity: "product", entityId: p.productId,
          oldValue: { onHand: before.onHand, avgCost: before.avgCost, value: before.value },
          newValue: { onHand, unitCost: p.unitCost ?? null, valueDelta: revalued }, reason: p.reason });
        return;
      }
      /**
       * A correction request recorded offline. It freezes the reason, evidence and proposed values
       * and posts no stock or money movement. Owner approval is a separate online route.
       */
      case "correction.request": {
        try {
          await this.corrections.createInTx(c, u, shopId, op.payload, op.opId);
        } catch (e: any) {
          if (e instanceof ConflictException) throw new BizError("conflict", String(e.message));
          if (e instanceof BadRequestException || e instanceof ForbiddenException || e instanceof NotFoundException) {
            throw new BizError("rejected", String(e.message));
          }
          throw e;
        }
        return;
      }
      /**
       * A product return recorded offline. The service re-validates everything against the server's
       * sale and earlier returns inside this transaction; a stale device can therefore never return
       * more than was sold, and two devices returning the same line cannot both win (the DB quantity
       * trigger and the row locks serialize them). The document id is the idempotency key.
       */
      case "sale.return": {
        try {
          await this.returns.applyInTx(c, u, shopId, op.payload, op.opId);
        } catch (e: any) {
          if (e instanceof BizError) throw e;
          if (e instanceof BadRequestException || e instanceof NotFoundException) throw new BizError("rejected", String(e.message));
          throw e;
        }
        return;
      }
      /**
       * An explicit selling-price change, online or queued offline. A price the device expected but
       * that is no longer current is a conflict: the server's newer price wins and the client is told,
       * instead of the stale change silently overwriting it.
       */
      case "product.price.set": {
        const p = op.payload;
        try {
          await this.pricing.applyInTx(c, u, shopId, p, op.opId);
        } catch (e: any) {
          if (e instanceof PriceConflictError) throw new BizError("conflict", e.code);
          if (e instanceof BizError) throw e;
          if (e instanceof ForbiddenException || e instanceof BadRequestException) throw new BizError("rejected", String(e.message));
          if (e instanceof NotFoundException) throw new BizError("rejected", "unknown_product");
          throw e;
        }
        return;
      }
      case "supplier.upsert": {
        const p = op.payload;
        const { rows: [ex] } = await c.query("SELECT shop_id FROM suppliers WHERE id=$1", [p.supplierId]);
        if (ex && ex.shop_id !== shopId) throw new BizError("rejected", "unknown_supplier");
        await c.query("INSERT INTO suppliers(id,shop_id,name,phone) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO UPDATE SET name=$3, phone=$4, updated_at=now()", [p.supplierId, shopId, p.name, p.phone ?? null]);
        return;
      }
      /**
       * An investigation step taken offline. It goes through the same workflow rules as the HTTP
       * route, inside this operation's transaction, and is refused rather than applied when the
       * alert changed on the server after the reviewer opened it (another device's decision wins).
       */
      case "alert.action": {
        const p = op.payload;
        try {
          await this.alerts.actInTx(c, u, p.alertId, {
            action: p.action, note: p.note, assignedTo: p.assignedTo ?? null,
            category: p.category ?? null, correctiveAction: p.correctiveAction ?? null,
            escalateTo: p.escalateTo ?? null, approvedBy: p.approvedBy ?? null,
            expectedUpdatedAt: p.expectedUpdatedAt ?? null,
          });
        } catch (e: any) {
          if (e instanceof AlertConflictError) throw new BizError("conflict", e.code);
          if (e instanceof ForbiddenException || e instanceof BadRequestException) throw new BizError("rejected", String(e.message));
          if (e instanceof NotFoundException) throw new BizError("rejected", "alert_not_found");
          throw e;
        }
        return;
      }
    }
  }

  /**
   * A cheap, monotonic marker for data the dashboard actually renders.
   *
   * The incremental pull only carries products and suppliers, so an expense, approval or sale
   * recorded by another device does not necessarily add a row to `changes`. Without this marker the
   * only way to notice it was to reload the dashboard on every successful sync pass, even when
   * nothing had changed. Audit rows are appended for every business mutation; irrelevant account
   * events (login, staff, admin, profile) and supplier-only edits are excluded so they cannot
   * invalidate a dashboard. The value is compared, never interpreted, by the client.
   */
  private async dashboardRevision(shopId: string): Promise<string> {
    const rows = await this.db.query<{ revision: string }>(
      `SELECT COALESCE(MAX(id),0)::text AS revision
         FROM audit_log
        WHERE shop_id=$1
          AND action NOT LIKE 'auth.%'
          AND action NOT LIKE 'staff.%'
          AND action NOT LIKE 'admin.%'
          AND action NOT LIKE 'user.%'
          AND action NOT LIKE 'application.%'
          AND action NOT IN ('shop.profile.update','op.supplier.upsert')`,
      [shopId]);
    return rows[0]?.revision ?? "0";
  }

  /**
   * Decode a pull cursor, falling back to "start from the beginning".
   *
   * The cursor is opaque to the client and saved verbatim, so a device can present a value written
   * by an older build, a truncated write, or a hand-edited one. Parsing that used to throw (or reach
   * PostgreSQL as an invalid timestamp/uuid), which made EVERY pull from that device answer 500 —
   * a device could never catch up again, and the only cure was clearing its storage, the one
   * recovery this app must never require. Starting over is always safe: the pull upserts by id and
   * the outbox is untouched.
   */
  private static cursor(raw?: string) {
    const epoch = "1970-01-01T00:00:00.000000Z", nil = "00000000-0000-0000-0000-000000000000";
    const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
    const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const pair = (v: unknown): [string, string] => Array.isArray(v) && typeof v[0] === "string" && typeof v[1] === "string"
      && TS.test(v[0]) && ID.test(v[1]) ? [v[0], v[1]] : [epoch, nil];
    let parsed: unknown = {};
    try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = {}; }
    const c = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}) as Record<string, unknown>;
    return { p: pair(c.p), s: pair(c.s), c: pair(c.c) };
  }

  /** Incremental pull. Checkpoint is an opaque JSON cursor: {p:[ts,id], s:[ts,id]} using (updated_at,id) row comparison. */
  async pull(user: AuthUser, checkpoint?: string, limit = 200) {
    // Scheduled prices that have come due are promoted here too: an idle shop that only pulls still
    // sees the price it must charge from today, without waiting for the next sale.
    if (user.shopId) await this.db.tx((c) => this.pricing.applyDuePrices(c, user.shopId!));
    const cur = SyncService.cursor(checkpoint);
    const [pt, pid] = cur.p; const [st, sid] = cur.s; const [ct, cid] = cur.c;
    const ts = `to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
    const products = await this.db.query(`SELECT p.*, ${ts} AS ts, COALESCE((SELECT SUM(qty) FROM stock_movements m WHERE m.product_id=p.id),0)::bigint AS on_hand
      FROM products p WHERE shop_id=$1 AND (updated_at,id) > ($2::timestamptz,$3::uuid) ORDER BY updated_at,id LIMIT $4`, [user.shopId, pt, pid, limit]);
    const suppliers = await this.db.query(`SELECT s.*, ${ts} AS ts FROM suppliers s WHERE shop_id=$1 AND (updated_at,id) > ($2::timestamptz,$3::uuid) ORDER BY updated_at,id LIMIT $4`, [user.shopId, st, sid, limit]);
    const customers = await this.db.query(`SELECT c.*, ${ts} AS ts FROM customers c WHERE shop_id=$1 AND (updated_at,id) > ($2::timestamptz,$3::uuid) ORDER BY updated_at,id LIMIT $4`, [user.shopId, ct, cid, limit]);
    const lp = products.at(-1), ls = suppliers.at(-1), lc = customers.at(-1);
    const next = { p: lp ? [lp.ts, lp.id] : [pt, pid], s: ls ? [ls.ts, ls.id] : [st, sid], c: lc ? [lc.ts, lc.id] : [ct, cid] };
    return {
      checkpoint: JSON.stringify(next), hasMore: products.length === limit || suppliers.length === limit || customers.length === limit,
      revision: await this.dashboardRevision(user.shopId!),
      changes: [
        ...products.map(p => ({ entity: "product", id: p.id, data: { id: p.id, code: p.code, barcode: p.barcode, name: p.name, category: p.category, unit: p.unit, sellingPrice: p.selling_price, lowStockThreshold: p.low_stock_threshold, onHand: p.on_hand, active: p.active,
          purchaseUnit: p.purchase_unit, sellingUnit: p.selling_unit, unitsPerPurchase: p.units_per_purchase, unitsPerSelling: p.units_per_selling } })),
        ...suppliers.map(s => ({ entity: "supplier", id: s.id, data: { id: s.id, name: s.name, phone: s.phone } })),
        ...customers.map(c => ({ entity: "customer", id: c.id, data: { id: c.id, name: c.name, phone: c.phone, address: c.address, notes: c.notes, creditLimit: Number(c.credit_limit), status: c.status } })),
      ],
    };
  }
}
