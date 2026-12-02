import { types } from "pg";
types.setTypeParser(20, (v) => Number(v)); // BIGINT -> number (RWF and milli-units stay far below 2^53)
import { Injectable, OnModuleDestroy } from "@nestjs/common";
import { Pool, PoolClient } from "pg";

/**
 * A Neon/Render connection can be dropped while idle (pooler restart, instance wake-up). Those are
 * transient: one retry on a fresh pool connection succeeds, where before the caller saw a 500 on a
 * perfectly healthy database. Only read-only statements are retried, so a write is never replayed.
 */
const TRANSIENT = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|Connection terminated|terminating connection|timeout exceeded when trying to connect|Client has encountered a connection error/i;
const TRANSIENT_CODES = new Set(["57P01", "57P02", "57P03", "08000", "08001", "08003", "08004", "08006", "53300"]);
const isTransient = (e: unknown) => {
  const err = e as { code?: string; message?: string };
  return !!err && (TRANSIENT_CODES.has(String(err.code ?? "")) || TRANSIENT.test(String(err.message ?? "")));
};
const isReadOnly = (sql: string) => /^\s*(select|with)\b/i.test(sql);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The `COMMIT` was sent but its acknowledgement never came back (connection dropped by a proxy or
 * an instance restart, socket reset, timeout). The write MAY be durable: PostgreSQL applies a
 * transaction when it receives COMMIT, so a lost reply is not evidence of a rollback.
 *
 * It must therefore never be reported to a client as "the operation rolled back". Doing that made
 * the device keep retrying a sale the server had already posted — and, worse, let the retry limit
 * eventually escalate it and release the operations queued behind it, so a repayment could be
 * applied before the sale that created the debt and stock could leave twice. This is its own error
 * with its own verdict (`commit_uncertain`), which the client holds without escalating.
 */
export class CommitUncertainError extends Error {
  /** Checked structurally, so the flag survives two copies of this module (src and dist). */
  readonly commitUncertain = true;
  constructor(readonly original: unknown) {
    super(`commit acknowledgement lost: ${(original as Error)?.message ?? String(original)}`);
    this.name = "CommitUncertainError";
  }
}
/** Whether `e` means "the server may have committed this, and we cannot know yet". */
export const isCommitUncertain = (e: unknown): boolean =>
  (e as { commitUncertain?: boolean } | null)?.commitUncertain === true;
@Injectable()
export class Db implements OnModuleDestroy {
  readonly pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  async query<T = any>(text: string, params: unknown[] = []): Promise<T[]> {
    try {
      return (await this.pool.query(text, params)).rows as T[];
    } catch (e) {
      if (!isReadOnly(text) || !isTransient(e)) throw e;
      await sleep(120);
      console.warn(JSON.stringify({ t: new Date().toISOString(), evt: "db.retry", code: (e as any)?.code ?? null }));
      return (await this.pool.query(text, params)).rows as T[];
    }
  }
  /**
   * Run fn inside one transaction (ledger + financial rows commit or roll back together).
   *
   * The failure points are deliberately not the same thing:
   *  - `BEGIN` failed: no transaction exists, so the caller's error is the truth.
   *  - `fn` threw: the transaction is rolled back, so the caller's error is the truth — that is what
   *    the sync verdict is built from, and a business rejection must stay a rejection. A failing
   *    ROLLBACK (the connection died) must not replace it with a connection error: PostgreSQL ends
   *    the transaction with the connection either way.
   *  - `COMMIT` failed: "was it applied?" has no answer here. The transaction may be durable, so it
   *    is reported as `CommitUncertainError` and never as a rollback.
   */
  async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try { await c.query("BEGIN"); }
    catch (e) { c.release(true); throw e; } // nothing began: destroy a broken connection, undo nothing
    let result: T;
    try { result = await fn(c); }
    catch (e) {
      try { await c.query("ROLLBACK"); c.release(); }
      catch { c.release(true); } // the connection is gone; the server discards the transaction
      throw e;
    }
    try { await c.query("COMMIT"); }
    catch (e) { c.release(true); throw new CommitUncertainError(e); }
    c.release();
    return result;
  }
  onModuleDestroy() { return this.pool.end(); }
}
