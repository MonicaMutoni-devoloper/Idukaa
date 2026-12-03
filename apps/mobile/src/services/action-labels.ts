import type { Key } from "../localization";
import type { useT } from "../localization";

/**
 * Human-readable names for audit action codes.
 *
 * The API stores stable machine codes (`op.sale.create`, `auth.login`) so history survives renames
 * and translations. The owner never has to read one: this map turns every code we know about into
 * a phrase, and anything unknown degrades to words rather than a dotted identifier.
 */
export const ACTION_LABEL_KEYS: Record<string, Key> = {
  "op.sale.create": "dash.act.sale",
  // A repayment is money received against an older credit, never a sale.
  "op.credit.payment.create": "dash.act.payment",
  "credit.payment.create": "dash.act.payment",
  "op.customer.upsert": "dash.act.customer",
  "op.customer.create": "dash.act.customer",
  "customer.upsert": "dash.act.customer",
  "shop.upsert": "dash.act.policy",
  "op.receipt.create": "dash.act.receipt",
  "op.purchase.create": "dash.act.purchase",
  "op.expense.create": "dash.act.expense",
  "op.count.submit": "dash.act.count",
  "op.adjustment.request": "dash.act.adjustment",
  "op.product.upsert": "dash.act.product",
  "product.create": "dash.act.productCreate",
  "product.update": "dash.act.product",
  // Owner catalogue decisions have their own wording: "updated" would hide that a product left the
  // stock list or that the books' stock figure/cost was corrected.
  "op.product.delete": "dash.act.productDelete", "product.delete": "dash.act.productDelete",
  "op.product.correct": "dash.act.productCorrect", "product.correct": "dash.act.productCorrect",
  "product.revalue": "dash.act.revalue",
  "op.supplier.upsert": "dash.act.supplier",
  "adjustment.approved": "dash.act.approved",
  "adjustment.rejected": "dash.act.rejected",
  "conflict.resolved": "dash.act.conflictResolved",
  "investigation.update": "dash.act.investigation",
  "purchase.below_cost": "dash.act.belowCost",
  "sale.void": "dash.act.void",
  "sale.discount": "dash.act.discount",
  "product.price_from_purchase": "dash.act.price",
  "shop.policy.update": "dash.act.policy",
  // Sign-in events share the Security screen's wording, so one event reads the same everywhere.
  "auth.login": "security.ev.login",
  "auth.logout": "security.ev.logout",
  "auth.logout_all": "security.ev.logoutAll",
  "auth.login.failed": "security.ev.failed",
  "auth.login.blocked": "security.ev.blocked",
  "auth.2fa.challenged": "security.ev.twoFactor",
  "user.password.change": "security.ev.password",
  "user.profile.update": "security.ev.profile",
};

/** A phrase for a known code; for an unknown one, the code in words instead of dots. */
export function actionLabel(t: ReturnType<typeof useT>, action: string): string {
  const key = ACTION_LABEL_KEYS[action];
  if (key) return t(key);
  return action.replace(/^op\./, "").replace(/[._]/g, " ");
}
