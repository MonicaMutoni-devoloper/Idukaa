import { CloudOff, Gauge, Laptop, PackageCheck, RefreshCw, Wallet } from "lucide-react";
import type { Dict } from "@/lib/i18n";
import { Reveal } from "./reveal";

const icons = [Gauge, CloudOff, RefreshCw, PackageCheck, Wallet, Laptop];

export function ValueStrip({ t }: { t: Dict["values"] }) {
  return (
    <section aria-labelledby="values-title" className="pt-36 pb-20 md:pt-56 md:pb-28">
      <div className="mx-auto flex max-w-6xl flex-col gap-10 px-5">
        <h2 id="values-title" className="text-balance text-center font-display text-2xl font-bold text-navy md:text-3xl">
          {t.title}
        </h2>
        <ul className="grid gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-2 lg:grid-cols-3">
          {t.items.map((item, i) => {
            const Icon = icons[i];
            return (
              <li key={item.title} className="bg-card">
                <Reveal delay={i * 0.05} className="flex h-full gap-4 p-6">
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
                    <Icon className="size-5" aria-hidden />
                  </span>
                  <div className="flex flex-col gap-1">
                    <h3 className="font-display text-base font-bold text-navy">{item.title}</h3>
                    <p className="text-sm leading-relaxed text-muted-foreground">{item.body}</p>
                  </div>
                </Reveal>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
