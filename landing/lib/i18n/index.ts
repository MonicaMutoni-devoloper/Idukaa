import type { Locale } from "../links";
import { en, type Dict } from "./en";
import { rw } from "./rw";

const dictionaries: Record<Locale, Dict> = { en, rw };

export function getDictionary(locale: Locale): Dict {
  return dictionaries[locale];
}

const rwfFormatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** Matches the product's own format (packages/shared/src/money.ts): whole RWF, suffix currency. */
export function formatRwf(amount: number) {
  return `${rwfFormatter.format(amount)} RWF`;
}

export type { Dict };
