import { BarChart3, ClipboardCheck, Store } from "lucide-react";
import type { Dict } from "@/lib/i18n";
import { Reveal } from "./reveal";
import { SectionHeading } from "./section-heading";

const icons = [Store, ClipboardCheck, BarChart3];

export function HowItWorks({ t }: { t: Dict["how"] }) {
  return (
    <section id="how" aria-labelledby="how-title" className="py-20 md:py-28">
      <div className="mx-auto flex max-w-6xl flex-col gap-12 px-5">
        <SectionHeading id="how-title" eyebrow={t.eyebrow} title={t.title} />
        <ol className="grid gap-4 md:grid-cols-3">
          {t.steps.map((step, i) => {
            const Icon = icons[i];
            return (
              <li key={step.title}>
                <Reveal delay={i * 0.1} className="flex h-full flex-col gap-5 rounded-xl border border-border bg-card p-6">
                  <div className="flex items-center gap-3">
                    <span className="flex size-11 items-center justify-center rounded-lg bg-navy text-primary-bright">
                      <Icon className="size-5" aria-hidden />
                    </span>
                    <span className="h-px flex-1 bg-border" aria-hidden />
                    <span className="font-display text-sm font-bold text-muted-foreground">{i + 1}/3</span>
                  </div>
                  <div className="flex flex-col gap-2">
                    <h3 className="font-display text-lg font-bold text-navy">{step.title}</h3>
                    <p className="text-pretty text-sm leading-relaxed text-muted-foreground">{step.body}</p>
                  </div>
                </Reveal>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
