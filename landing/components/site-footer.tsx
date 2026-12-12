import type { Dict } from "@/lib/i18n";
import { appLinks } from "@/lib/links";
import { Logo } from "./logo";

export function SiteFooter({ t, nav }: { t: Dict["footer"]; nav: Dict["nav"] }) {
  const columns = [
    {
      title: t.product,
      links: [
        { href: "#features", label: nav.features },
        { href: "#how", label: nav.how },
      ],
    },
    {
      title: t.company,
      links: [
        { href: "#about", label: nav.about },
        { href: "#faq", label: nav.faq },
      ],
    },
    {
      title: t.account,
      links: [
        { href: appLinks.login, label: nav.login },
        { href: appLinks.register, label: t.register },
        { href: appLinks.track, label: t.track },
      ],
    },
  ];

  return (
    <footer className="bg-navy">
      <div className="mx-auto flex max-w-6xl flex-col gap-12 px-5 py-14">
        <div className="flex flex-col gap-10 md:flex-row md:justify-between">
          <div className="flex max-w-xs flex-col gap-3">
            <Logo inverted />
            <p className="text-sm leading-relaxed text-navy-muted">{t.tagline}</p>
          </div>
          <nav aria-label="Footer" className="grid grid-cols-2 gap-8 sm:grid-cols-3">
            {columns.map((col) => (
              <div key={col.title} className="flex flex-col gap-3">
                <p className="text-xs font-semibold uppercase tracking-widest text-navy-foreground">{col.title}</p>
                <ul className="flex flex-col gap-2">
                  {col.links.map((l) => (
                    <li key={l.href}>
                      <a href={l.href} className="text-sm text-navy-muted transition-colors hover:text-primary-bright">
                        {l.label}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>
        </div>
        <p className="border-t border-navy-line pt-6 text-xs text-navy-muted">
          {`© ${new Date().getFullYear()} IDUKAA. ${t.rights}`}
        </p>
      </div>
    </footer>
  );
}
