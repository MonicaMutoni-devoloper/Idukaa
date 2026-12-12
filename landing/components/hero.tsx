import { ArrowRight, Check } from "lucide-react";
import type { Dict } from "@/lib/i18n";
import { appLinks } from "@/lib/links";
import { Reveal } from "./reveal";
import { DashboardMockup } from "./visuals/dashboard-mockup";

export function Hero({ t, dash }: { t: Dict["hero"]; dash: Dict["dash"] }) {
  return (
    <section id="top" aria-labelledby="hero-title" className="relative overflow-hidden bg-navy pt-28 md:pt-36">
      <div className="ledger-grid pointer-events-none absolute inset-0 opacity-60" aria-hidden />
      <div className="relative mx-auto flex max-w-6xl flex-col items-center gap-12 px-5 md:gap-16">
        <Reveal immediate className="flex max-w-3xl flex-col items-center gap-6 text-center">
          <p className="rounded-full border border-navy-line px-3 py-1 text-xs font-semibold uppercase tracking-widest text-primary-bright">
            {t.eyebrow}
          </p>
          <h1
            id="hero-title"
            className="text-balance font-display text-4xl font-extrabold leading-tight tracking-tight text-navy-foreground sm:text-5xl md:text-6xl"
          >
            {t.titleA} <span className="text-primary-bright">{t.titleB}</span>
          </h1>
          <p className="max-w-2xl text-pretty text-base leading-relaxed text-navy-muted md:text-lg">{t.body}</p>
          <div className="flex w-full flex-col items-center justify-center gap-3 sm:w-auto sm:flex-row">
            <a
              href={appLinks.register}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-primary-bright px-6 py-3 text-sm font-bold text-navy transition-transform hover:-translate-y-0.5 sm:w-auto"
            >
              {t.primary}
              <ArrowRight className="size-4" aria-hidden />
            </a>
            <a
              href="#features"
              className="inline-flex w-full items-center justify-center rounded-lg border border-navy-line px-6 py-3 text-sm font-semibold text-navy-foreground transition-colors hover:bg-navy-2 sm:w-auto"
            >
              {t.secondary}
            </a>
          </div>
          <ul className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2">
            {t.facts.map((f) => (
              <li key={f} className="flex items-center gap-1.5 text-sm text-navy-muted">
                <Check className="size-4 text-primary-bright" aria-hidden />
                {f}
              </li>
            ))}
          </ul>
        </Reveal>

        <Reveal immediate delay={0.15} y={40} className="w-full">
          <figure className="relative -mb-24 md:-mb-40">
            <DashboardMockup t={dash} />
            <figcaption className="sr-only">{t.mockNote}</figcaption>
          </figure>
        </Reveal>
      </div>
    </section>
  );
}
