import type { Metadata, Viewport } from "next";
import { notFound } from "next/navigation";
import { Inter, Plus_Jakarta_Sans } from "next/font/google";
import "../globals.css";
import { getDictionary } from "@/lib/i18n";
import { locales, type Locale } from "@/lib/links";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const jakarta = Plus_Jakarta_Sans({ subsets: ["latin"], variable: "--font-jakarta", display: "swap" });

export const dynamicParams = false;

export function generateStaticParams() {
  return locales.map((lang) => ({ lang }));
}

function isLocale(value: string): value is Locale {
  return (locales as string[]).includes(value);
}

export async function generateMetadata({ params }: { params: Promise<{ lang: string }> }): Promise<Metadata> {
  const { lang } = await params;
  if (!isLocale(lang)) return {};
  const t = getDictionary(lang);
  const canonical = lang === "en" ? "/" : "/rw";
  return {
    metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000"),
    title: t.meta.title,
    description: t.meta.description,
    applicationName: "IDUKAA",
    alternates: { canonical, languages: { en: "/", rw: "/rw" } },
    openGraph: {
      title: t.meta.title,
      description: t.meta.description,
      siteName: "IDUKAA",
      locale: lang === "en" ? "en_RW" : "rw_RW",
      type: "website",
    },
  };
}

export const viewport: Viewport = {
  themeColor: "#12233f",
  width: "device-width",
  initialScale: 1,
};

export default async function RootLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ lang: string }>;
}) {
  const { lang } = await params;
  if (!isLocale(lang)) notFound();
  return (
    <html lang={lang} className={`${inter.variable} ${jakarta.variable} bg-background`}>
      <body className="font-sans antialiased">{children}</body>
    </html>
  );
}
