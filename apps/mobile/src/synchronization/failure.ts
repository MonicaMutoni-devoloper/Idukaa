/**
 * How a failed push is described on the sync screen.
 *
 * The API answers 503 `schema_out_of_date` (with the migration file to apply) when the server's
 * database is older than its code — a deployment state, not a problem with the user's record.
 * That distinction has to survive the round trip: storing `server_503` alone made an out-of-date
 * server look like a broken sale and told the user nothing. The stored outbox `message` stays a
 * stable code (`schema_out_of_date:<file>`) so the screen can translate it; only the screen renders
 * words, never the database layer.
 *
 * Kept free of React Native imports so the mapping can be tested on plain Node.
 */
export const SCHEMA_OUT_OF_DATE = "schema_out_of_date";

/**
 * Verdict for an operation the server could not process at all (an unexpected error inside its own
 * transaction, not a business rejection). The work is valid and nothing was applied, so the client
 * must keep it queued and retry it later instead of filing it under "needs review" and releasing
 * the optimistic stock figure as if the server had refused it.
 */
export const SERVER_OP_ERROR = "server_error";

/**
 * A queued operation the server has accepted and is holding for the owner's decision (an
 * `adjustment.request`, or a credit sale over the limit). Nothing is wrong with it and nothing is
 * lost: the next pass re-reads the verdict. The row says so explicitly, because an empty detail
 * column made a waiting adjustment look like a sale that had silently failed to leave the device.
 */
export const AWAITING_OWNER = "awaiting_owner";

/**
 * The verdict after too many `server_error` retries on the SAME operation.
 *
 * `server_error` means the server rolled the operation back — nothing was applied — so the client
 * keeps it queued and holds everything behind it to preserve order. That is right for a blip, but a
 * defect that always fails on one operation turns the hold into a permanent stall: every later
 * sale, purchase and repayment waits behind it for ever, with only a 60-second retry to show for it.
 * Past this many attempts the operation alone is moved to `conflict` (visible under "Needs review",
 * still stored, never deleted) and the work behind it is released in its original order.
 */
export const SERVER_ERROR_ATTEMPT_LIMIT = 8;
export const SERVER_ERROR_PERSISTENT = "server_error_unresolved";

/**
 * The server sent `COMMIT` but never got the acknowledgement back (connection dropped by a proxy or
 * an instance restart). The write MAY be durable: PostgreSQL applies a transaction when it receives
 * COMMIT, so a lost reply proves nothing either way.
 *
 * This is deliberately NOT `server_error`. `server_error` is a proven rollback: nothing was applied,
 * so the client may retry it, count the attempts, and eventually escalate it to release the queue
 * behind it. On an unknown outcome every one of those is wrong. Releasing the optimistic figure can
 * settle a sale whose stock and debt the server did apply; releasing the operations behind it can
 * apply them out of order — a repayment before the sale that created the debt, stock leaving twice.
 * So the row is held, its pending figure is kept, everything behind it stays held, and no attempt
 * is counted: only the idempotent replay decides (a `duplicate` if it committed, a normal apply if
 * not). It must never escalate, however long the server takes to say so.
 */
export const COMMIT_UNCERTAIN = "commit_uncertain";

/**
 * The server answered — and refused — because of the state of the SHOP, not because anything is
 * wrong with the network, the server, or the record.
 *
 * A 403 from the API guard (subscription unpaid, shop suspended, membership revoked) was reported by
 * the sync engine as "server temporarily unavailable", so the screen claimed the server could not be
 * reached while it was in fact answering every request. The user then retried for days against a
 * state that only an owner or an administrator can change, and the queue could never drain. The
 * refusal is now named, with the remedy, and the queued work stays untouched until it is fixed.
 */
export const SUBSCRIPTION_INACTIVE = "subscription_inactive";
export const SHOP_SUSPENDED = "shop_suspended";
export const SHOP_ACCESS_DENIED = "shop_access_denied";
export type RefusalCode = typeof SUBSCRIPTION_INACTIVE | typeof SHOP_SUSPENDED | typeof SHOP_ACCESS_DENIED;
const REFUSALS = new Set<string>([SUBSCRIPTION_INACTIVE, SHOP_SUSPENDED, SHOP_ACCESS_DENIED]);

/** The refusal a 403 body names, or null when it is some other forbidden answer. */
export function refusalCode(body: unknown): RefusalCode | null {
  // Nest puts a thrown string in `message`; a custom object response may name it in `error` or `code`.
  const b = body as { error?: unknown; message?: unknown; code?: unknown } | null | undefined;
  for (const v of [b?.message, b?.error, b?.code]) {
    if (typeof v === "string" && REFUSALS.has(v)) return v as RefusalCode;
  }
  return null;
}

/** Whether a `server_error` seen this many times should stop holding the queue behind it. */
export function escalateServerError(attempts: number): boolean {
  return attempts >= SERVER_ERROR_ATTEMPT_LIMIT;
}

/** The `message` stored on outbox rows that will be retried after this failure. */
export function failureMessage(status: number, body: unknown): string {
  // A refusal that names its cause is stored as that cause, so the row says why it is held instead
  // of a bare `server_403` that reads like a broken server.
  if (status === 403) {
    const refusal = refusalCode(body);
    if (refusal) return refusal;
  }
  const b = body as { error?: unknown; migration?: unknown } | null;
  if (status === 503 && b?.error === SCHEMA_OUT_OF_DATE) {
    const file = typeof b.migration === "string" ? b.migration.trim() : "";
    return file ? `${SCHEMA_OUT_OF_DATE}:${file}` : SCHEMA_OUT_OF_DATE;
  }
  return `server_${status}`;
}

/** Read a stored retry message: `null` unless the server database was out of date. */
export function schemaOutOfDate(message: string | null | undefined): { migration: string | null } | null {
  if (message === SCHEMA_OUT_OF_DATE) return { migration: null };
  const prefix = `${SCHEMA_OUT_OF_DATE}:`;
  if (message?.startsWith(prefix)) return { migration: message.slice(prefix.length) || null };
  return null;
}
