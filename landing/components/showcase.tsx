import { Plus, Search } from "lucide-react";
import type { Dict } from "@/lib/i18n";
import { formatRwf } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { Reveal } from "./reveal";
import { SectionHeading } from "./section-heading";

const products = [
  { name: "Rice", qty: "112 kg", value: 106400, low: false },
  { name: "Sugar", qty: "18 kg", value: 25200, low: true },
  { name: "Cooking oil 3 L", qty: "26", value: 156000, low: false },
  { name: "Soap bar", qty: "64", value: 25600, low: false },
  { name: "Maize flour", qty: "9 kg", value: 7200, low: true },
];

export function Showcase({ t, dash }: { t: Dict["showcase"]; dash: Dict["dash"] }) {
  return (
    <section aria-labelledby="showcase-title" className="ledger-grid-light border-y border-border bg-muted py-20 md:py-28">
      <div className="mx-auto flex max-w-6xl flex-col gap-12 px-5">
        <SectionHeading id="showcase-title" eyebrow={t.eyebrow} title={t.title} body={t.body} />

        <div className="flex flex-col items-center gap-8 lg:flex-row lg:items-end">
          <Reveal className="w-full min-w-0 flex-1">
            <figure className="flex flex-col gap-3">
              <div className="overflow-hidden rounded-xl border border-border bg-card shadow-xl shadow-navy/10" aria-hidden>
                <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
                  <p className="font-display text-base font-bold text-navy">{t.inventory}</p>
                  <span className="flex items-center gap-2 rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground">
                    <Search className="size-3.5" />
                    <span className="hidden sm:inline">Search…</span>
                  </span>
                </div>
                <table className="w-full text-left text-sm">
                  <thead className="bg-muted text-xs text-muted-foreground">
                    <tr>
                      <th className="px-5 py-2.5 font-medium">{t.product}</th>
                      <th className="px-5 py-2.5 font-medium">{t.qty}</th>
                      <th className="hidden px-5 py-2.5 font-medium sm:table-cell">{t.value}</th>
                      <th className="px-5 py-2.5 font-medium">{t.status}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {products.map((p) => (
                      <tr key={p.name} className="border-t border-border">
                        <td className="px-5 py-3 font-medium text-navy">{p.name}</td>
                        <td className="px-5 py-3 tabular-nums text-foreground">{p.qty}</td>
                        <td className="hidden px-5 py-3 tabular-nums text-foreground sm:table-cell">{formatRwf(p.value)}</td>
                        <td className="px-5 py-3">
                          <span
                            className={cn(
                              "rounded-full px-2 py-0.5 text-xs font-semibold",
                              p.low ? "bg-accent-soft text-accent" : "bg-primary-soft text-primary",
                            )}
                          >
                            {p.low ? t.low : t.ok}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <figcaption className="text-center text-sm font-medium text-muted-foreground">{t.desktop}</figcaption>
            </figure>
          </Reveal>

          <Reveal delay={0.1} className="shrink-0">
            <figure className="flex flex-col items-center gap-3">
              <div
                className="w-64 overflow-hidden rounded-[2rem] border-8 border-navy bg-card shadow-2xl shadow-navy/25"
                aria-hidden
              >
                <div className="flex items-center justify-between bg-navy px-4 pb-3 pt-2 text-navy-foreground">
                  <span className="text-[10px]">9:41</span>
                  <span className="rounded-full bg-accent px-2 py-0.5 text-[10px] font-semibold text-primary-foreground">
                    {dash.offline}
                  </span>
                </div>
                <div className="flex flex-col gap-3 p-4">
                  <p className="font-display text-sm font-bold text-navy">{t.cart}</p>
                  {dash.tx
                    .filter((x) => x.kind === "sale")
                    .map((x) => (
                      <div key={x.name} className="flex items-center justify-between gap-2 rounded-lg border border-border p-2.5">
                        <span className="min-w-0 truncate text-xs text-foreground">{x.name}</span>
                        <span className="shrink-0 text-xs font-semibold tabular-nums text-navy">{formatRwf(x.amount)}</span>
                      </div>
                    ))}
                  <div className="flex items-center justify-between border-t border-dashed border-border pt-3">
                    <span className="text-xs text-muted-foreground">{t.total}</span>
                    <span className="font-display text-base font-bold tabular-nums text-navy">{formatRwf(19400)}</span>
                  </div>
                  <span className="flex items-center justify-center gap-1.5 rounded-lg bg-primary py-2.5 text-xs font-bold text-primary-foreground">
                    <Plus className="size-3.5" />
                    {t.charge}
                  </span>
                  <p className="text-center text-[10px] text-muted-foreground">{dash.waiting}</p>
                </div>
              </div>
              <figcaption className="text-sm font-medium text-muted-foreground">{t.mobile}</figcaption>
            </figure>
          </Reveal>
        </div>
      </div>
    </section>
  );
}
