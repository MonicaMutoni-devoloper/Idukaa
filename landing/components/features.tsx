import { Check } from "lucide-react";
import type { ReactNode } from "react";
import type { Dict } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { Reveal } from "./reveal";
import { SectionHeading } from "./section-heading";
import {
  AccountabilityVisual,
  ExpenseVisual,
  InventoryVisual,
  OfflineMiniVisual,
  ProfitVisual,
  SalesVisual,
} from "./visuals/feature-visuals";

function Tile({
  title,
  body,
  points,
  visual,
  className,
  dark = false,
  delay = 0,
}: {
  title: string;
  body: string;
  points?: string[];
  visual: ReactNode;
  className?: string;
  dark?: boolean;
  delay?: number;
}) {
  return (
    <Reveal delay={delay} className={cn("h-full", className)}>
      <article
        className={cn(
          "flex h-full flex-col gap-6 rounded-xl border p-6 md:p-7",
          dark ? "border-navy bg-navy" : "border-border bg-card",
        )}
      >
        <div className="flex flex-col gap-2">
          <h3 className={cn("font-display text-xl font-bold", dark ? "text-navy-foreground" : "text-navy")}>{title}</h3>
          <p className={cn("text-pretty text-sm leading-relaxed", dark ? "text-navy-muted" : "text-muted-foreground")}>
            {body}
          </p>
          {points ? (
            <ul className="mt-2 flex flex-col gap-1.5">
              {points.map((p) => (
                <li key={p} className="flex items-center gap-2 text-sm text-foreground">
                  <Check className="size-4 shrink-0 text-primary" aria-hidden />
                  {p}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        <div className="mt-auto">{visual}</div>
      </article>
    </Reveal>
  );
}

export function Features({ t, dash, showcase, offline }: { t: Dict["features"]; dash: Dict["dash"]; showcase: Dict["showcase"]; offline: Dict["offline"] }) {
  const f = t.items;
  return (
    <section id="features" aria-labelledby="features-title" className="py-20 md:py-28">
      <div className="mx-auto flex max-w-6xl flex-col gap-12 px-5">
        <SectionHeading id="features-title" eyebrow={t.eyebrow} title={t.title} body={t.body} />
        <div className="grid gap-4 lg:grid-cols-6">
          <Tile
            className="lg:col-span-4"
            title={f.inventory.title}
            body={f.inventory.body}
            points={f.inventory.points}
            visual={<InventoryVisual dash={dash} />}
          />
          <Tile
            className="lg:col-span-2"
            delay={0.05}
            title={f.sales.title}
            body={f.sales.body}
            visual={<SalesVisual t={showcase} />}
          />
          <Tile className="lg:col-span-2" title={f.expenses.title} body={f.expenses.body} visual={<ExpenseVisual />} />
          <Tile
            className="lg:col-span-4"
            delay={0.05}
            title={f.profit.title}
            body={f.profit.body}
            visual={<ProfitVisual t={showcase} periods={f.profit.periods} />}
          />
          <Tile
            className="lg:col-span-3"
            dark
            title={f.offline.title}
            body={f.offline.body}
            visual={<OfflineMiniVisual t={offline} />}
          />
          <Tile
            className="lg:col-span-3"
            delay={0.05}
            title={f.accountability.title}
            body={f.accountability.body}
            visual={<AccountabilityVisual t={f.accountability} />}
          />
        </div>
      </div>
    </section>
  );
}
