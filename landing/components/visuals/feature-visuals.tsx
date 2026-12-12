import { ArrowRight, CheckCircle2, CircleDashed, Clock, Package, Plus, ShieldCheck, Smartphone, Undo2 } from "lucide-react";
import type { Dict } from "@/lib/i18n";
import { formatRwf } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export function InventoryVisual({ dash }: { dash: Dict["dash"] }) {
  return (
    <div className="flex flex-col gap-3" aria-hidden>
      <div className="flex items-center gap-2 rounded-lg border border-border bg-background p-3 text-xs">
        <span className="flex items-center gap-1.5 rounded-md bg-card px-2 py-1 font-semibold text-navy shadow-sm">
          <Package className="size-3.5 text-primary" /> 1 × 25 kg
        </span>
        <ArrowRight className="size-3.5 text-muted-foreground" />
        <span className="rounded-md bg-primary-soft px-2 py-1 font-semibold text-primary">+25 kg</span>
        <span className="ml-auto tabular-nums text-muted-foreground">{formatRwf(950)}/kg</span>
      </div>
      <ul className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3">
        {dash.stockRows.map((row) => (
          <li key={row.name} className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-navy">{row.name}</span>
              <span className={cn("tabular-nums", row.level < 0.25 ? "font-semibold text-accent" : "text-muted-foreground")}>
                {row.qty}
              </span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div
                className={cn("h-full rounded-full", row.level < 0.25 ? "bg-accent" : "bg-primary")}
                style={{ width: `${row.level * 100}%` }}
              />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function SalesVisual({ t }: { t: Dict["showcase"] }) {
  const lines = [
    { name: "Sugar 1 kg", qty: 4, price: 1600 },
    { name: "Soap bar", qty: 3, price: 500 },
  ];
  const total = lines.reduce((s, l) => s + l.qty * l.price, 0);
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3" aria-hidden>
      <p className="text-xs font-semibold text-navy">{t.cart}</p>
      {lines.map((l) => (
        <div key={l.name} className="flex items-center justify-between text-xs">
          <span className="text-foreground">
            {l.name} <span className="text-muted-foreground">× {l.qty}</span>
          </span>
          <span className="tabular-nums text-navy">{formatRwf(l.qty * l.price)}</span>
        </div>
      ))}
      <div className="mt-1 flex items-center justify-between border-t border-dashed border-border pt-2 text-sm font-bold text-navy">
        <span>{t.total}</span>
        <span className="tabular-nums">{formatRwf(total)}</span>
      </div>
      <div className="flex gap-2">
        <span className="flex flex-1 items-center justify-center gap-1 rounded-md bg-primary py-1.5 text-xs font-semibold text-primary-foreground">
          <Plus className="size-3" /> {t.charge}
        </span>
        <span className="flex items-center justify-center rounded-md border border-border px-2 text-muted-foreground">
          <Undo2 className="size-3.5" />
        </span>
      </div>
    </div>
  );
}

export function ExpenseVisual() {
  const rows = [
    { label: "Rent", amount: 150000, w: 100 },
    { label: "Transport", amount: 24000, w: 16 },
    { label: "Electricity", amount: 18500, w: 12 },
  ];
  return (
    <ul className="flex flex-col gap-2" aria-hidden>
      {rows.map((r) => (
        <li key={r.label} className="flex items-center gap-3 rounded-lg border border-border bg-card px-3 py-2 text-xs">
          <span className="w-20 shrink-0 text-foreground">{r.label}</span>
          <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
            <span className="block h-full rounded-full bg-accent/70" style={{ width: `${r.w}%` }} />
          </span>
          <span className="shrink-0 tabular-nums font-semibold text-navy">{formatRwf(r.amount)}</span>
        </li>
      ))}
    </ul>
  );
}

export function ProfitVisual({ t, periods }: { t: Dict["showcase"]; periods: string[] }) {
  const net = 1245500;
  const cogs = 868300;
  return (
    <div className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4" aria-hidden>
      <div className="flex gap-1 rounded-md bg-muted p-0.5 text-xs">
        {periods.map((p, i) => (
          <span
            key={p}
            className={cn(
              "flex-1 rounded px-2 py-1 text-center font-medium",
              i === 2 ? "bg-card text-navy shadow-sm" : "text-muted-foreground",
            )}
          >
            {p}
          </span>
        ))}
      </div>
      <div className="grid grid-cols-3 gap-3 text-xs">
        <div className="flex flex-col gap-0.5">
          <span className="text-muted-foreground">{t.net}</span>
          <span className="font-display text-sm font-bold tabular-nums text-navy">{formatRwf(net)}</span>
        </div>
        <div className="flex flex-col gap-0.5">
          <span className="text-muted-foreground">{t.cogs}</span>
          <span className="font-display text-sm font-bold tabular-nums text-navy">{formatRwf(cogs)}</span>
        </div>
        <div className="flex flex-col gap-0.5">
          <span className="text-muted-foreground">{t.gross}</span>
          <span className="font-display text-sm font-bold tabular-nums text-primary">{formatRwf(net - cogs)}</span>
        </div>
      </div>
      <div className="flex h-3 overflow-hidden rounded-full">
        <span className="bg-navy-2" style={{ width: `${(cogs / net) * 100}%` }} />
        <span className="flex-1 bg-primary" />
      </div>
    </div>
  );
}

export function OfflineMiniVisual({ t }: { t: Dict["offline"] }) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-navy-line bg-navy-2 p-3 text-xs" aria-hidden>
      <Smartphone className="size-5 shrink-0 text-primary-bright" />
      <div className="flex flex-1 flex-col gap-1.5">
        {[0, 1, 2].map((i) => (
          <span key={i} className="flex items-center gap-2 text-navy-muted">
            {i < 2 ? (
              <CheckCircle2 className="size-3.5 text-primary-bright" />
            ) : (
              <CircleDashed className="size-3.5 animate-spin text-navy-muted [animation-duration:3s]" />
            )}
            <span className="h-1.5 flex-1 rounded-full bg-navy-line" />
          </span>
        ))}
      </div>
      <span className="shrink-0 rounded-full bg-primary-bright/15 px-2 py-0.5 font-semibold text-primary-bright">
        {t.queue}
      </span>
    </div>
  );
}

export function AccountabilityVisual({ t }: { t: Dict["features"]["items"]["accountability"] }) {
  return (
    <div className="flex flex-col gap-3" aria-hidden>
      <div className="grid grid-cols-2 gap-2">
        {t.roles.map((r, i) => (
          <div key={r.role} className="flex flex-col gap-1 rounded-lg border border-border bg-card p-3">
            <span className="flex items-center gap-1.5 text-xs font-bold text-navy">
              <ShieldCheck className={cn("size-3.5", i === 0 ? "text-primary" : "text-muted-foreground")} />
              {r.role}
            </span>
            <span className="text-[11px] leading-snug text-muted-foreground">{r.detail}</span>
          </div>
        ))}
      </div>
      <ol className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3">
        {t.log.map((entry, i) => (
          <li key={entry} className="flex items-center gap-2 text-xs">
            <Clock className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="flex-1 text-foreground">{entry}</span>
            <span className="tabular-nums text-muted-foreground">{`1${4 - i}:0${i * 3}`}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
