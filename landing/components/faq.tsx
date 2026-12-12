import { Plus } from "lucide-react";
import type { Dict } from "@/lib/i18n";
import { SectionHeading } from "./section-heading";

export function Faq({ t }: { t: Dict["faq"] }) {
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: t.items.map((item) => ({
      "@type": "Question",
      name: item.q,
      acceptedAnswer: { "@type": "Answer", text: item.a },
    })),
  };

  return (
    <section id="faq" aria-labelledby="faq-title" className="border-t border-border bg-muted py-20 md:py-28">
      <div className="mx-auto grid max-w-6xl gap-10 px-5 lg:grid-cols-3">
        <SectionHeading id="faq-title" eyebrow={t.eyebrow} title={t.title} />
        <div className="flex flex-col gap-3 lg:col-span-2">
          {t.items.map((item) => (
            <details key={item.q} className="group rounded-xl border border-border bg-card open:shadow-sm">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 p-5 font-display text-base font-bold text-navy [&::-webkit-details-marker]:hidden">
                {item.q}
                <Plus className="size-5 shrink-0 text-primary transition-transform group-open:rotate-45" aria-hidden />
              </summary>
              <p className="px-5 pb-5 text-pretty text-sm leading-relaxed text-muted-foreground">{item.a}</p>
            </details>
          ))}
        </div>
      </div>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }}
      />
    </section>
  );
}
