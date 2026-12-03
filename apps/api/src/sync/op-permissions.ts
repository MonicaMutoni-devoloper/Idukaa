import type { OperationT, Role } from "@sms/shared";

/**
 * WHO MAY PERFORM EACH OFFLINE OPERATION.
 *
 * The rule this table exists to enforce: **OWNER = ALL MANAGER OPERATIONS + OWNER-ONLY ONES**.
 * A manager may never be able to do something the owner cannot, so every operation a manager can
 * perform is also open to the owner. Owner-*only* controls are not operations at all — voiding a
 * sale, deciding an adjustment, inviting staff, changing shop settings and reading the audit log
 * are separate routes with `@Roles("owner")`, so widening this table can never expose them.
 *
 * The table is typed as a complete `Record` over the operation union: adding a new operation type
 * without deciding its roles is a compile error, and `tests/permissions.test.ts` proves the
 * hierarchy for every entry.
 */
export const OP_ROLES: Record<OperationT["type"], Role[]> = {
  // The owner sells, buys, receives, counts, corrects, and maintains the catalogue exactly like a
  // manager. Being the owner must never mean "cannot use my own shop".
  "sale.create": ["manager", "owner"],
  // A correction begins as a request. It posts no stock or money movement; only an owner can approve
  // and execute it through the separate online route.
  "correction.request": ["manager", "owner"],
  // Returning goods is counter work. Whether a particular return needs owner authorisation is a
  // policy check inside the operation, not a blanket role gate.
  "sale.return": ["manager", "owner"],
  // A manager may reprice stock; repricing below the current cost, or overwriting a newer price
  // set by someone else, is refused by the operation itself (see returns/pricing service).
  "product.price.set": ["manager", "owner"],
  "credit.payment.create": ["manager", "owner"],
  "purchase.create": ["manager", "owner"],
  "receipt.create": ["manager", "owner"],
  "count.submit": ["manager", "owner"],
  "adjustment.request": ["manager", "owner"],
  "expense.create": ["manager", "owner"],
  "expense.update": ["manager", "owner"],
  "product.upsert": ["manager", "owner"],
  // Removing a product and rewriting its stock figure or cost basis are OWNER decisions: they change
  // what the shop's books say, not just what is on a shelf. A manager can still add stock, count it
  // and correct products through the normal operations.
  "product.delete": ["owner"],
  "product.correct": ["owner"],
  "supplier.upsert": ["manager", "owner"],
  // Registering the person taking goods on credit is part of selling, so both shop roles can do
  // it; the credit line itself stays owner-controlled (the API stores 0 for a manager).
  "customer.upsert": ["manager", "owner"],
  // Which alert steps a role may take (reopen, approving an exception) is decided by the shared
  // workflow rules inside the operation, not by this coarse gate: a manager queues an investigation
  // step, and the server still refuses an owner-only decision with `alert_action_forbidden`.
  "alert.action": ["manager", "owner"],
};

/** Does this role have this operation? Unknown roles (e.g. `system_admin`) have none. */
export function canRunOp(role: string, type: OperationT["type"]): boolean {
  return (OP_ROLES[type] ?? []).includes(role as Role);
}
