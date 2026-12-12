/**
 * The IDUKAA web app (Expo web export) documented in docs/PRODUCTION_DEPLOYMENT_STATUS.md.
 * Override with NEXT_PUBLIC_APP_URL when the app moves to another domain.
 */
const APP_URL = (process.env.NEXT_PUBLIC_APP_URL ?? "https://idukaa-api.vercel.app").replace(/\/+$/, "");

export const appLinks = {
  login: `${APP_URL}/login`,
  register: `${APP_URL}/register`,
  track: `${APP_URL}/application-status`,
} as const;

export type Locale = "en" | "rw";
export const locales: Locale[] = ["en", "rw"];

export function homePath(locale: Locale) {
  return locale === "en" ? "/" : "/rw";
}
