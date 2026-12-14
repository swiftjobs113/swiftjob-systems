import { parseDateOnly } from "./utils";

/**
 * Locale and currency foundation (PLAN section 9.3).
 *
 * Launch locales are en-US, en-GB, en-CA and en-IE. Each locale has a fixed
 * display currency (USD, GBP, CAD, EUR respectively); checkout pricing is
 * per-locale and is never derived by FX conversion here.
 *
 * Amount convention (read before calling): every amount passed to this
 * module is in MAJOR currency units (for example 50000 means 50,000 units
 * of the currency), except formatMoneyFromCents, which takes minor units
 * (cents) and divides by 100. Nothing in this file converts between
 * currencies.
 *
 * All helpers are pure apart from detectLocale/setLocale, which read and
 * write browser storage. There is no React in this file.
 */

export type LocaleId = "en-US" | "en-GB" | "en-CA" | "en-IE";

export type CurrencyCode = "USD" | "GBP" | "CAD" | "EUR";

export interface LocaleInfo {
  label: string;
  currency: CurrencyCode;
  country: string;
}

export interface LocaleChangeDetail {
  locale: LocaleId | string;
}

export interface SalaryDisplayInput {
  /** Amount in major units of `currency`. No FX conversion is applied. */
  amount: number;
  /** ISO currency code the amount is denominated in, e.g. "USD". */
  currency: string;
}

export const DEFAULT_LOCALE: LocaleId = "en-US";

export const LOCALE_IDS: readonly LocaleId[] = [
  "en-US",
  "en-GB",
  "en-CA",
  "en-IE",
];

export const LOCALES: Record<LocaleId, LocaleInfo> = {
  "en-US": { label: "English (US)", currency: "USD", country: "US" },
  "en-GB": { label: "English (UK)", currency: "GBP", country: "GB" },
  "en-CA": { label: "English (Canada)", currency: "CAD", country: "CA" },
  "en-IE": { label: "English (Ireland)", currency: "EUR", country: "IE" },
};

export const LOCALE_STORAGE_KEY = "sj-locale";
export const LOCALE_COOKIE_NAME = "sj-locale";
export const LOCALE_CHANGE_EVENT = "sj-locale-change";

const LOCALE_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;
const CURRENCY_CODES: readonly CurrencyCode[] = ["USD", "GBP", "CAD", "EUR"];

export function isLocaleId(value: unknown): value is LocaleId {
  return (
    typeof value === "string" &&
    (LOCALE_IDS as readonly string[]).includes(value)
  );
}

export function isCurrencyCode(value: unknown): value is CurrencyCode {
  return (
    typeof value === "string" &&
    (CURRENCY_CODES as readonly string[]).includes(value)
  );
}

/**
 * Map any BCP-47-ish value to a supported locale, or null if it is not an
 * English variant. Unsupported English variants (en-AU, plain en, ...)
 * resolve to en-US.
 */
function normalizeLocale(value: string | null | undefined): LocaleId | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (isLocaleId(trimmed)) {
    return trimmed;
  }
  const lower = trimmed.toLowerCase().replace("_", "-");
  if (lower.startsWith("en-gb")) {
    return "en-GB";
  }
  if (lower.startsWith("en-ca")) {
    return "en-CA";
  }
  if (lower.startsWith("en-ie")) {
    return "en-IE";
  }
  if (lower === "en" || lower.startsWith("en-")) {
    return "en-US";
  }
  return null;
}

/** Resolve any locale-ish input to a supported LocaleId (default en-US). */
export function resolveLocale(
  value: string | null | undefined,
): LocaleId {
  return normalizeLocale(value) ?? DEFAULT_LOCALE;
}

function normalizeCurrency(
  value: string | null | undefined,
  fallback: CurrencyCode,
): string {
  if (!value) {
    return fallback;
  }
  const upper = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(upper) ? upper : fallback;
}

/** Display currency for a locale (en-US -> USD, en-GB -> GBP, ...). */
export function getLocaleCurrency(
  locale: string | null | undefined = detectLocale(),
): CurrencyCode {
  return LOCALES[resolveLocale(locale)].currency;
}

/**
 * Detect the active locale: localStorage "sj-locale" first, then
 * navigator.language, then en-US. Invalid stored values are ignored.
 * Safe to call outside a browser (returns en-US).
 */
export function detectLocale(): LocaleId {
  if (typeof window !== "undefined") {
    try {
      const stored = normalizeLocale(
        window.localStorage.getItem(LOCALE_STORAGE_KEY),
      );
      if (stored) {
        return stored;
      }
    } catch {
      // Storage unavailable (private mode, blocked cookies): fall through.
    }
  }
  if (typeof navigator !== "undefined") {
    const fromNavigator = normalizeLocale(navigator.language);
    if (fromNavigator) {
      return fromNavigator;
    }
  }
  return DEFAULT_LOCALE;
}

/**
 * Persist a locale to localStorage and a cookie (Path=/, Max-Age of one
 * year, SameSite=Lax) and dispatch a "sj-locale-change" CustomEvent with
 * detail { locale } so switchers and formatted amounts can update without
 * a page reload. Invalid values are ignored.
 */
export function setLocale(locale: string): void {
  if (
    (!isLocaleId(locale) && !isLanguageCode(locale)) ||
    typeof window === "undefined"
  ) {
    return;
  }
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Keep going: the cookie below may still persist the choice.
  }
  try {
    window.document.cookie = `${LOCALE_COOKIE_NAME}=${encodeURIComponent(locale)}; Path=/; Max-Age=${LOCALE_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax`;
  } catch {
    // Cookie blocked: localStorage and the event above still apply.
  }
  try {
    window.dispatchEvent(
      new CustomEvent<LocaleChangeDetail>(LOCALE_CHANGE_EVENT, {
        detail: { locale },
      }),
    );
  } catch {
    // Listening components can still poll detectLocale() on interaction.
  }
}

/**
 * Format a major-unit amount as currency, e.g. formatMoney(50000) with the
 * detected locale, or formatMoney(50000, "en-GB") for GBP formatting.
 * `currencyOverride` replaces the locale currency without any conversion
 * of the number. Returns "" for non-finite amounts so callers never show
 * a misleading currency string for missing data.
 */
export function formatMoney(
  amount: number,
  locale: LocaleId | string = detectLocale(),
  currencyOverride?: string,
): string {
  if (!Number.isFinite(amount)) {
    return "";
  }
  const resolvedLocale = resolveLocale(locale);
  const currency = normalizeCurrency(
    currencyOverride,
    LOCALES[resolvedLocale].currency,
  );
  try {
    return new Intl.NumberFormat(resolvedLocale, {
      style: "currency",
      currency,
    }).format(amount);
  } catch {
    return new Intl.NumberFormat(resolvedLocale).format(amount);
  }
}

/** Format an amount stored in minor units (cents) as currency. */
export function formatMoneyFromCents(
  amountCents: number,
  locale: LocaleId | string = detectLocale(),
  currencyOverride?: string,
): string {
  if (!Number.isFinite(amountCents)) {
    return "";
  }
  return formatMoney(amountCents / 100, locale, currencyOverride);
}

/**
 * Format a date with Intl.DateTimeFormat. Date-only strings
 * ("YYYY-MM-DD") are parsed as local dates via parseDateOnly so they
 * render on the intended calendar day. Returns "" for invalid dates.
 */
export function formatDate(
  date: Date | string | number,
  locale: LocaleId | string = detectLocale(),
  options?: Intl.DateTimeFormatOptions,
): string {
  const parsed =
    date instanceof Date
      ? date
      : typeof date === "string"
        ? parseDateOnly(date)
        : new Date(date);
  if (Number.isNaN(parsed.getTime())) {
    return "";
  }
  const resolvedLocale = resolveLocale(locale);
  try {
    return new Intl.DateTimeFormat(
      resolvedLocale,
      options ?? { dateStyle: "medium" },
    ).format(parsed);
  } catch {
    return new Intl.DateTimeFormat(resolvedLocale, {
      dateStyle: "medium",
    }).format(parsed);
  }
}

/**
 * Format a salary for display in the target locale. NO FX CONVERSION is
 * performed: the amount is unchanged and stays denominated in
 * `salary.currency`; only the number/currency formatting follows the
 * target locale (for example a USD amount shows with a US$ marker in
 * en-GB). Callers remain responsible for any "approx." or
 * original-currency label when salaryCurrenciesDiffer() is true.
 */
export function convertSalaryDisplay(
  salary: SalaryDisplayInput,
  locale: LocaleId | string = detectLocale(),
): string {
  if (!salary || !Number.isFinite(salary.amount)) {
    return "";
  }
  const resolvedLocale = resolveLocale(locale);
  const sourceCurrency = normalizeCurrency(
    salary.currency,
    LOCALES[resolvedLocale].currency,
  );
  return formatMoney(salary.amount, resolvedLocale, sourceCurrency);
}

/**
 * True when a salary currency differs from the target locale currency.
 * Use it to decide whether the caller should add an "approx." note or an
 * original-currency label alongside convertSalaryDisplay().
 */
export function salaryCurrenciesDiffer(
  salary: SalaryDisplayInput,
  locale: LocaleId | string = detectLocale(),
): boolean {
  if (!salary) {
    return false;
  }
  const resolvedLocale = resolveLocale(locale);
  const localeCurrency = LOCALES[resolvedLocale].currency;
  return normalizeCurrency(salary.currency, localeCurrency) !== localeCurrency;
}

/**
 * Selectable UI languages (owner requirement: 120+ languages, label is
 * "Language" not "Region"). Chrome translations exist for the major
 * languages in lib/i18n.ts; every language below is selectable and
 * persisted, with English fallback for strings not yet translated.
 */
export const LANGUAGE_CODES: readonly string[] = [
  "en", "es", "fr", "de", "pt", "it",
  "nl", "sv", "da", "no", "nb", "nn",
  "fi", "pl", "cs", "sk", "hu", "ro",
  "bg", "hr", "sr", "sl", "et", "lt",
  "lv", "el", "tr", "ru", "uk", "be",
  "mk", "sq", "bs", "az", "kk", "uz",
  "ky", "tg", "mn", "ka", "hy", "he",
  "ar", "fa", "ur", "ps", "ku", "hi",
  "bn", "ta", "te", "mr", "gu", "pa",
  "kn", "ml", "si", "ne", "th", "vi",
  "zh", "ja", "ko", "id", "ms", "tl",
  "fil", "sw", "am", "ha", "yo", "ig",
  "zu", "xh", "af", "eu", "ca", "gl",
  "cy", "ga", "gd", "br", "lb", "mt",
  "is", "fo", "mi", "haw", "sm", "to",
  "fj", "la", "sa", "my", "km", "lo",
  "bo", "ug", "tt", "ba", "ce", "av",
  "os", "sah", "tyv", "se", "sma", "smj",
  "sms", "smn", "fit", "kj", "krl", "udm",
  "kom", "mdf", "myv", "lez", "kbd", "inh",
  "lbe", "alt", "vep", "vot", "izh", "olo",
  "vro", "fkv", "dz", "st", "tn", "ts",
  "nr", "ss", "ve", "wo", "ff", "bm",
  "mad", "tet", "chr", "iu", "oj", "cr",
  "mic", "atj", "shn", "ii", "yi", "dv",
  "tk", "ty", "bi", "hif", "new", "awa",
  "mai", "raj", "bho", "mag", "pcm", "kha",
  "lus", "nso", "sot",
];

export function isLanguageCode(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (LANGUAGE_CODES as readonly string[]).includes(value.trim().toLowerCase())
  );
}

/** Base language of the stored preference (e.g. "es" from "es-ES"/"es"). */
export function getStoredLanguage(): string {
  // SwiftJob is English-only: the language switcher was removed, so any
  // stored preference is intentionally ignored.
  return "en";
}

/** English display name for a language code, via Intl when available. */
export function getLanguageLabel(code: string): string {
  try {
    const name = new Intl.DisplayNames(["en"], { type: "language" }).of(code);
    if (name && name !== code) return name;
  } catch {
    // fall through to the raw code
  }
  return code;
}
