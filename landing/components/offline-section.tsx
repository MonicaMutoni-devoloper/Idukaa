import { HardDrive, RefreshCw, Fingerprint } from "lucide-react";
import type { Dict } from "@/lib/i18n";
import { Reveal } from "./reveal";
import { SectionHeading } from "./section-heading";
import { SyncDiagram } from "./visuals/sync-diagram";

const icons = [HardDrive, RefreshCw, Fingerprint];

export function OfflineSection({ t }: { t: Dict["offline"] }) {
  return (
    <section aria-labelledby="offline-title" className="relative overflow-hidden bg-navy py-20 md:py-28">
      <div className="ledger-grid pointer-events-none absolute inset-0 opacity-40" aria-hidden />
      <div className="relative mx-auto grid max-w-6xl items-center gap-12 px-5 lg:grid-cols-2">
        <div className="flex flex-col gap-10">
          <SectionHeading id="offline-title" inverted eyebrow={t.eyebrow} title={t.title} body={t.body} />
          <ul className="flex flex-col gap-5">
            {t.points.map((p, i) => {
              const Icon = icons[i];
              return (
                <li key={p.title} className="flex gap-4">
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-navy-line bg-navy-2 text-primary-bright">
                    <Icon className="size-5" aria-hidden />
                  </span>
                  <div className="flex flex-col gap-1">
                    <h3 className="font-display text-base font-bold text-navy-foreground">{p.title}</h3>
                    <p className="text-sm leading-relaxed text-navy-muted">{p.body}</p>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
        <Reveal delay={0.1}>
          <SyncDiagram t={t} />
        </Reveal>
      </div>
    </section>
  );
}
