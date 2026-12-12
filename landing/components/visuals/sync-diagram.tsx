"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, CircleDashed, Laptop, Server, Smartphone, WifiOff, Wifi } from "lucide-react";
import type { Dict } from "@/lib/i18n";
import { cn } from "@/lib/utils";

type Phase = 0 | 1 | 2;

export function SyncDiagram({ t }: { t: Dict["offline"] }) {
  const [phase, setPhase] = useState<Phase>(0);

  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const advance = () => setPhase((p) => (reduced ? 2 : (((p + 1) % 3) as Phase)));
    if (reduced) {
      const t = window.setTimeout(advance, 0);
      return () => window.clearTimeout(t);
    }
    const id = window.setInterval(advance, 2600);
    return () => window.clearInterval(id);
  }, []);

  const status = [t.stateOffline, t.stateOnline, t.stateDone][phase];
  const queued = phase === 0 ? 3 : phase === 1 ? 1 : 0;

  return (
    <div className="flex flex-col gap-5 rounded-xl border border-navy-line bg-navy-2 p-6">
      <p
        aria-live="polite"
        className={cn(
          "flex items-center gap-2 self-start rounded-full px-3 py-1 text-xs font-semibold transition-colors duration-500",
          phase === 0 ? "bg-accent/20 text-accent-soft" : "bg-primary-bright/15 text-primary-bright",
        )}
      >
        {phase === 0 ? <WifiOff className="size-3.5" aria-hidden /> : <Wifi className="size-3.5" aria-hidden />}
        {status}
      </p>

      <div className="grid grid-cols-[1fr_auto_1fr_auto_1fr] items-center gap-2" aria-hidden>
        <Node icon={<Smartphone className="size-6" />} label={t.device} active />
        <Link on={phase >= 1} />
        <Node icon={<Server className="size-6" />} label={t.server} active={phase >= 1} />
        <Link on={phase === 2} />
        <Node icon={<Laptop className="size-6" />} label={t.other} active={phase === 2} />
      </div>

      <div className="flex flex-col gap-2 rounded-lg border border-navy-line bg-navy p-4" aria-hidden>
        <p className="text-xs font-semibold text-navy-muted">
          {t.queue}: <span className="tabular-nums text-navy-foreground">{queued}</span>
        </p>
        {[0, 1, 2].map((i) => {
          const done = i >= queued;
          return (
            <div key={i} className="flex items-center gap-3 text-xs">
              {done ? (
                <CheckCircle2 className="size-4 text-primary-bright" />
              ) : (
                <CircleDashed className="size-4 text-navy-muted" />
              )}
              <span className={cn("h-2 flex-1 rounded-full transition-colors duration-500", done ? "bg-primary-bright/40" : "bg-navy-line")} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Node({ icon, label, active }: { icon: React.ReactNode; label: string; active: boolean }) {
  return (
    <div className="flex flex-col items-center gap-2 text-center">
      <span
        className={cn(
          "flex size-14 items-center justify-center rounded-xl border transition-colors duration-500",
          active ? "border-primary-bright/50 bg-primary-bright/10 text-primary-bright" : "border-navy-line text-navy-muted",
        )}
      >
        {icon}
      </span>
      <span className="text-[11px] leading-tight text-navy-muted">{label}</span>
    </div>
  );
}

function Link({ on }: { on: boolean }) {
  return (
    <span className="relative mb-6 block h-0.5 w-8 overflow-hidden rounded-full bg-navy-line sm:w-12">
      <span
        className={cn(
          "absolute inset-y-0 left-0 bg-primary-bright transition-all duration-700",
          on ? "w-full" : "w-0",
        )}
      />
    </span>
  );
}
