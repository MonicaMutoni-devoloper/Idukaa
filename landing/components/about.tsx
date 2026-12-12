import { Building2, Package, ShoppingBasket, Store, User } from "lucide-react";
import type { Dict } from "@/lib/i18n";
import { Reveal } from "./reveal";
import { SectionHeading } from "./section-heading";

const icons = [Store, ShoppingBasket, Package, User, Building2];

export function About({ t }: { t: Dict["about"] }) {
  return (
    <section id="about" aria-labelledby="about-title" className="py-20 md:py-28">
      <div className="mx-auto flex max-w-6xl flex-col gap-14 px-5">
        <div className="grid gap-10 lg:grid-cols-5">
          <SectionHeading id="about-title" className="lg:col-span-3" eyebrow={t.eyebrow} title={t.title} body={t.body} />
          <dl className="grid grid-cols-2 gap-px self-start overflow-hidden rounded-xl border border-border bg-border lg:col-span-2">
            {t.facts.map((f) => (
              <div key={f.label} className="flex flex-col gap-1 bg-card p-5">
                <dt className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{f.label}</dt>
                <dd className="font-display text-sm font-bold text-navy">{f.value}</dd>
              </div>
            ))}
          </dl>
        </div>

        <div className="flex flex-col gap-6">
          <h3 className="font-display text-xl font-bold text-navy">{t.whoTitle}</h3>
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {t.who.map((w, i) => {
              const Icon = icons[i];
              return (
                <li key={w.title}>
                  <Reveal delay={i * 0.05} className="flex h-full flex-col gap-3 rounded-xl border border-border bg-card p-5">
                    <Icon className="size-5 text-primary" aria-hidden />
                    <div className="flex flex-col gap-1">
                      <p className="font-display text-sm font-bold text-navy">{w.title}</p>
                      <p className="text-sm leading-relaxed text-muted-foreground">{w.body}</p>
                    </div>
                  </Reveal>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </section>
  );
}
