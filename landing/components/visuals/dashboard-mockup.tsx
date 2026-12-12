"use client";

import { useEffect, useState } from "react";
import {
  ArrowDownRight,
  ArrowUpRight,
  BarChart3,
  Boxes,
  CloudOff,
  CloudCheck,
  LayoutDashboard,
  Receipt,
  RefreshCw,
  ShoppingCart,
} from "lucide-react";
import type { Dict } from "@/lib/i18n";
import { formatRwf } from "@/lib/i18n";
import { cn } from "@/lib/utils";

const navIcons = [LayoutDashboard, ShoppingCart, Boxes, Receipt, BarChart3, RefreshCw];
const week = [62, 48, 71, 58, 84, 96, 74];

export function DashboardMockup({ t }: { t: Dict["dash"] }) {
  const [online, setOnline] = useState(false);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const id = window.setInterval(() => setOnline((v) => !v), 3800);
    return () => window.clearInterval(id);
  }, []);

  const kpis = [
    { label: t.sales, value: 284500, delta: "+12%", up: true },
    { label: t.expenses, value: 41000, delta: "-4%", up: false },
    { label: t.profit, value: 68200, delta: "+9%", up: true },
    { label: t.stock, value: 3450000, delta: `128 ${t.items}`, up: null },
  ];

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-2xl shadow-navy/20">
      <div className="flex items-center gap-1.5 border-b border-border bg-muted px-4 py-2.5">
        <span className="size-2.5 rounded-full bg-border" />
        <span className="size-2.5 rounded-full bg-border" />
        <span className="size-2.5 rounded-full bg-border" />
        <span className="ml-3 truncate rounded-md bg-card px-3 py-0.5 text-xs text-muted-foreground">
          app.idukaa.rw/dashboard
        </span>
      </div>

      <div className="flex">
        <aside className="hidden w-44 shrink-0 flex-col gap-1 bg-navy-2 p-3 md:flex" aria-hidden>
          <p className="mb-3 truncate px-2 text-xs font-semibold text-navy-muted">{t.shop}</p>
          {t.nav.map((label, i) => {
            const Icon = navIcons[i];
            return (
              <span
                key={label}
                className={cn(
                  "flex items-center gap-2 rounded-md px-2 py-1.5 text-xs",
                  i === 0 ? "bg-primary text-primary-foreground" : "text-navy-muted",
                )}
              >
                <Icon className="size-3.5" />
                <span className="truncate">{label}</span>
              </span>
            );
          })}
        </aside>

        <div className="flex min-w-0 flex-1 flex-col gap-4 p-4 md:p-5">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs text-muted-foreground">{t.today}</p>
              <p className="truncate font-display text-base font-bold text-navy">{t.overview}</p>
            </div>
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold transition-colors duration-500",
                online ? "bg-primary-soft text-primary" : "bg-accent-soft text-accent",
              )}
              aria-live="polite"
            >
              {online ? <CloudCheck className="size-3.5" aria-hidden /> : <CloudOff className="size-3.5" aria-hidden />}
              {online ? t.synced : `${t.offline} · ${t.waiting}`}
            </span>
          </div>

          <dl className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
            {kpis.map((k) => (
              <div key={k.label} className="flex flex-col gap-1 rounded-lg border border-border p-3">
                <dt className="truncate text-xs text-muted-foreground">{k.label}</dt>
                <dd className="truncate font-display text-sm font-bold tabular-nums text-navy md:text-base">
                  {formatRwf(k.value)}
                </dd>
                <dd
                  className={cn(
                    "flex items-center gap-0.5 text-xs font-medium",
                    k.up === null ? "text-muted-foreground" : k.up ? "text-primary" : "text-accent",
                  )}
                >
                  {k.up === true ? <ArrowUpRight className="size-3" aria-hidden /> : null}
                  {k.up === false ? <ArrowDownRight className="size-3" aria-hidden /> : null}
                  {k.delta}
                </dd>
              </div>
            ))}
          </dl>

          <div className="grid gap-3 lg:grid-cols-5">
            <div className="rounded-lg border border-border p-3 lg:col-span-3">
              <p className="mb-3 text-xs font-semibold text-navy">{t.trend}</p>
              <div className="flex h-28 items-end gap-2" aria-hidden>
                {week.map((h, i) => (
                  <div key={i} className="flex flex-1 flex-col items-center gap-1.5">
                    <div
                      className={cn("w-full rounded-t-sm", i === 5 ? "bg-primary" : "bg-primary/25")}
                      style={{ height: `${h}%` }}
                    />
                    <span className="text-[10px] text-muted-foreground">{t.days[i]}</span>
                  </div>
                ))}
              </div>
            </div>

            <div className="hidden rounded-lg border border-border p-3 sm:block lg:col-span-2">
              <p className="mb-2 text-xs font-semibold text-navy">{t.recent}</p>
              <ul className="flex flex-col">
                {t.tx.slice(0, 3).map((tx) => (
                  <li key={tx.name} className="flex items-center justify-between gap-2 border-b border-border py-1.5 last:border-0">
                    <span className="min-w-0">
                      <span className="block truncate text-xs text-foreground">{tx.name}</span>
                      <span className="text-[10px] text-muted-foreground">{tx.time}</span>
                    </span>
                    <span
                      className={cn(
                        "shrink-0 text-xs font-semibold tabular-nums",
                        tx.amount < 0 ? "text-accent" : "text-navy",
                      )}
                    >
                      {tx.amount < 0 ? "−" : "+"}
                      {formatRwf(Math.abs(tx.amount))}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
