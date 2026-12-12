import { ArrowRight } from "lucide-react";
import type { Dict } from "@/lib/i18n";
import { appLinks } from "@/lib/links";
import { Reveal } from "./reveal";

export function FinalCta({ t }: { t: Dict["cta"] }) {
  return (
    <section aria-labelledby="cta-title" className="px-5 py-20 md:py-28">
      <Reveal className="relative mx-auto max-w-6xl overflow-hidden rounded-2xl bg-primary px-6 py-14 text-center md:px-12 md:py-20">
        <div className="ledger-grid pointer-events-none absolute inset-0 opacity-50" aria-hidden />
        <div className="relative flex flex-col items-center gap-6">
          <h2
            id="cta-title"
            className="max-w-2xl text-balance font-display text-3xl font-extrabold tracking-tight text-primary-foreground md:text-5xl"
          >
            {t.title}
          </h2>
          <p className="max-w-xl text-pretty text-base leading-relaxed text-primary-foreground/85 md:text-lg">{t.body}</p>
          <div className="flex w-full flex-col justify-center gap-3 sm:w-auto sm:flex-row">
            <a
              href={appLinks.register}
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-navy px-6 py-3 text-sm font-bold text-navy-foreground transition-transform hover:-translate-y-0.5"
            >
              {t.primary}
              <ArrowRight className="size-4" aria-hidden />
            </a>
            <a
              href={appLinks.track}
              className="inline-flex items-center justify-center rounded-lg border border-primary-foreground/30 px-6 py-3 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary-foreground/10"
            >
              {t.secondary}
            </a>
          </div>
        </div>
      </Reveal>
    </section>
  );
}
