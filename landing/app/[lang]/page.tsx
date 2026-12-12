import { About } from "@/components/about";
import { Faq } from "@/components/faq";
import { Features } from "@/components/features";
import { FinalCta } from "@/components/final-cta";
import { Hero } from "@/components/hero";
import { HowItWorks } from "@/components/how-it-works";
import { OfflineSection } from "@/components/offline-section";
import { MotionProvider } from "@/components/reveal";
import { Showcase } from "@/components/showcase";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { ValueStrip } from "@/components/value-strip";
import { getDictionary } from "@/lib/i18n";
import type { Locale } from "@/lib/links";

export default async function Home({ params }: { params: Promise<{ lang: string }> }) {
  const { lang } = await params;
  const locale = lang as Locale;
  const t = getDictionary(locale);

  return (
    <MotionProvider>
      <SiteHeader t={t.nav} locale={locale} />
      <main id="main">
        <Hero t={t.hero} dash={t.dash} />
        <ValueStrip t={t.values} />
        <Features t={t.features} dash={t.dash} showcase={t.showcase} offline={t.offline} />
        <Showcase t={t.showcase} dash={t.dash} />
        <HowItWorks t={t.how} />
        <OfflineSection t={t.offline} />
        <About t={t.about} />
        <Faq t={t.faq} />
        <FinalCta t={t.cta} />
      </main>
      <SiteFooter t={t.footer} nav={t.nav} />
    </MotionProvider>
  );
}
