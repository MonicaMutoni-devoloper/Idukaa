"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Menu, X } from "lucide-react";
import type { Dict } from "@/lib/i18n";
import { appLinks, homePath, type Locale } from "@/lib/links";
import { cn } from "@/lib/utils";
import { Logo } from "./logo";

export function SiteHeader({ t, locale }: { t: Dict["nav"]; locale: Locale }) {
  const [scrolled, setScrolled] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 12);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const solid = scrolled || open;

  const links = [
    { href: "#top", label: t.home },
    { href: "#features", label: t.features },
    { href: "#how", label: t.how },
    { href: "#about", label: t.about },
    { href: "#faq", label: t.faq },
  ];

  return (
    <header
      className={cn(
        "fixed inset-x-0 top-0 z-50 transition-colors duration-300",
        solid ? "border-b border-border bg-card/90 backdrop-blur-md" : "border-b border-transparent",
      )}
    >
      <a
        href="#main"
        className="sr-only rounded-md bg-primary px-3 py-2 text-primary-foreground focus:not-sr-only focus:absolute focus:left-4 focus:top-3"
      >
        {t.skip}
      </a>
      <nav aria-label="Main" className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-6 px-5">
        <Link href={homePath(locale)} aria-label="IDUKAA">
          <Logo inverted={!solid} />
        </Link>

        <ul className="hidden items-center gap-7 lg:flex">
          {links.map((l) => (
            <li key={l.href}>
              <a
                href={l.href}
                className={cn(
                  "text-sm font-medium transition-colors",
                  solid ? "text-muted-foreground hover:text-navy" : "text-navy-muted hover:text-navy-foreground",
                )}
              >
                {l.label}
              </a>
            </li>
          ))}
        </ul>

        <div className="flex items-center gap-2">
          <LanguageToggle locale={locale} label={t.language} />
          <a
            href={appLinks.login}
            className={cn(
              "hidden rounded-lg px-3 py-2 text-sm font-semibold transition-colors sm:inline-flex",
              solid ? "text-navy hover:bg-muted" : "text-navy-foreground hover:bg-navy-2",
            )}
          >
            {t.login}
          </a>
          <a
            href={appLinks.register}
            className="hidden rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground shadow-sm transition-colors hover:bg-navy sm:inline-flex"
          >
            {t.cta}
          </a>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-controls="mobile-menu"
            className={cn(
              "inline-flex size-10 items-center justify-center rounded-lg lg:hidden",
              solid ? "text-navy hover:bg-muted" : "text-navy-foreground hover:bg-navy-2",
            )}
          >
            {open ? <X className="size-5" aria-hidden /> : <Menu className="size-5" aria-hidden />}
            <span className="sr-only">{open ? t.close : t.menu}</span>
          </button>
        </div>
      </nav>

      {open ? (
        <div id="mobile-menu" className="border-t border-border bg-card lg:hidden">
          <ul className="mx-auto flex max-w-6xl flex-col px-5 py-3">
            {links.map((l) => (
              <li key={l.href}>
                <a
                  href={l.href}
                  onClick={() => setOpen(false)}
                  className="block rounded-lg px-2 py-3 text-base font-medium text-navy hover:bg-muted"
                >
                  {l.label}
                </a>
              </li>
            ))}
          </ul>
          <div className="mx-auto flex max-w-6xl gap-3 px-5 pb-5">
            <a
              href={appLinks.login}
              className="flex-1 rounded-lg border border-border px-4 py-3 text-center text-sm font-semibold text-navy"
            >
              {t.login}
            </a>
            <a
              href={appLinks.register}
              className="flex-1 rounded-lg bg-primary px-4 py-3 text-center text-sm font-semibold text-primary-foreground"
            >
              {t.cta}
            </a>
          </div>
        </div>
      ) : null}
    </header>
  );
}

function LanguageToggle({ locale, label }: { locale: Locale; label: string }) {
  const options: { code: Locale; short: string; name: string }[] = [
    { code: "en", short: "EN", name: "English" },
    { code: "rw", short: "RW", name: "Kinyarwanda" },
  ];
  return (
    <div role="group" aria-label={label} className="flex items-center rounded-lg border border-border bg-card p-0.5">
      {options.map((o) => (
        <Link
          key={o.code}
          href={homePath(o.code)}
          hrefLang={o.code}
          lang={o.code}
          aria-current={o.code === locale ? "true" : undefined}
          className={cn(
            "rounded-md px-2 py-1 text-xs font-bold transition-colors",
            o.code === locale ? "bg-navy text-navy-foreground" : "text-muted-foreground hover:text-navy",
          )}
        >
          <span aria-hidden>{o.short}</span>
          <span className="sr-only">{o.name}</span>
        </Link>
      ))}
    </div>
  );
}
