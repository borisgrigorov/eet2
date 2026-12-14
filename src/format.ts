import { randomUUID } from "node:crypto";
import { MIN_SALE_DATE, WARNING_CODES, type EnvironmentName } from "./constants.ts";
import { EETValidationError } from "./errors.ts";
import type { Amount, DateInput, EETWarning, HeaderData, HeaderInput, Sale, SaleData } from "./types.ts";

// Patterns from EETXMLSchema.xsd (v4.1), anchored.
export const PATTERNS = {
  uuid: /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/,
  pok: /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}-[0-9a-fA-F]{2}$/,
  dateTime: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(Z|[+\-]\d\d:\d\d)$/,
  amount: /^((0|-?[1-9]\d{0,7})\.\d\d|-0\.(0[1-9]|[1-9]\d))$/,
  eic: /^CZ[0-9]{8,10}$/,
  idJednotky: /^[1-9][0-9]{0,8}$/,
  string20: /^[0-9a-zA-Z.,:;/#\-_ ]{1,20}$/,
  string25: /^[0-9a-zA-Z.,:;/#\-_ ]{1,25}$/,
} as const;

/** Default time zone for formatting `Date` values (Czech local time, CET/CEST). */
export const DEFAULT_TIME_ZONE = "Europe/Prague";

/**
 * Formats an amount in CZK for the wire: exactly two decimals, no leading zeros,
 * no "-0.00". Numbers with more than two decimals are rejected rather than
 * silently rounded: the specification requires the amount actually received.
 */
export function formatAmount(value: Amount, field = "amount"): string {
  if (typeof value === "string") {
    if (!PATTERNS.amount.test(value)) {
      throw new EETValidationError([`${field}: "${value}" is not a valid amount (expected e.g. "123.40", "-5.00")`]);
    }
    return value;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new EETValidationError([`${field}: expected a finite number or string, got ${String(value)}`]);
  }
  const cents = Math.round(value * 100);
  if (Math.abs(value * 100 - cents) > 1e-6) {
    throw new EETValidationError([`${field}: ${value} has more than two decimal places; round it first`]);
  }
  if (Math.abs(cents) >= 10_000_000_000) {
    throw new EETValidationError([`${field}: ${value} is out of range (|amount| < 100 000 000 CZK)`]);
  }
  if (cents === 0) return "0.00";
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/**
 * Formats a date as `YYYY-MM-DDThh:mm:ss±hh:mm` in the given IANA time zone
 * (default Europe/Prague, i.e. +01:00 in winter and +02:00 in summer).
 * Milliseconds are truncated.
 */
export function formatDateTime(date: Date, timeZone: string = DEFAULT_TIME_ZONE): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new EETValidationError([`invalid date: ${String(date)}`]);
  }
  const whole = new Date(Math.floor(date.getTime() / 1000) * 1000);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(whole)
      .map((p) => [p.type, p.value]),
  );
  const localAsUtc = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
  const offsetMin = Math.round((localAsUtc - whole.getTime()) / 60000);
  const sign = offsetMin < 0 ? "-" : "+";
  const abs = Math.abs(offsetMin);
  const off = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  const year = String(parts.year).padStart(4, "0");
  return `${year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${off}`;
}

/** Parses a wire-format date-time string into a `Date`. */
export function parseDateTime(value: string): Date {
  return new Date(value);
}

function formatDateInput(value: DateInput, field: string, timeZone: string, issues: string[]): string {
  if (value instanceof Date) {
    try {
      return formatDateTime(value, timeZone);
    } catch {
      issues.push(`${field}: invalid Date`);
      return "";
    }
  }
  if (typeof value !== "string" || !PATTERNS.dateTime.test(value) || Number.isNaN(Date.parse(value))) {
    issues.push(`${field}: "${String(value)}" is not a valid date-time (expected e.g. "2027-01-09T16:45:36+01:00")`);
    return "";
  }
  return value;
}

function bool(v: boolean): "true" | "false" {
  return v ? "true" : "false";
}

function collectAmount(value: Amount, field: string, issues: string[]): string {
  try {
    return formatAmount(value, field);
  } catch (e) {
    issues.push(...(e as EETValidationError).issues);
    return "";
  }
}

/**
 * Validates a sale against the XML schema and converts it to wire format.
 * Throws {@link EETValidationError} listing every problem found.
 */
export function normalizeSale(sale: Sale, options: { timeZone?: string } = {}): SaleData {
  const tz = options.timeZone ?? DEFAULT_TIME_ZONE;
  const issues: string[] = [];
  const s = sale as Partial<Sale>;

  if (typeof s.eic_popl !== "string" || !PATTERNS.eic.test(s.eic_popl)) {
    issues.push(`eic_popl: "${String(s.eic_popl)}" must match CZ followed by 8–10 digits`);
  }
  if (s.eic_poverujiciho !== undefined && !PATTERNS.eic.test(s.eic_poverujiciho)) {
    issues.push(`eic_poverujiciho: "${s.eic_poverujiciho}" must match CZ followed by 8–10 digits`);
  }
  if (s.povereni_vice_popl !== undefined && ![true, false, "true", "false"].includes(s.povereni_vice_popl)) {
    issues.push(`povereni_vice_popl: must be a boolean`);
  }
  const idJednotky = String(s.id_jednotky ?? "");
  if (!PATTERNS.idJednotky.test(idJednotky)) {
    issues.push(`id_jednotky: "${idJednotky}" must be an integer 1–999999999`);
  }
  if (typeof s.id_pokl !== "string" || !PATTERNS.string20.test(s.id_pokl)) {
    issues.push(`id_pokl: "${String(s.id_pokl)}" must be 1–20 characters of [0-9a-zA-Z.,:;/#-_ ]`);
  }
  if (typeof s.porad_cis !== "string" || !PATTERNS.string25.test(s.porad_cis)) {
    issues.push(`porad_cis: "${String(s.porad_cis)}" must be 1–25 characters of [0-9a-zA-Z.,:;/#-_ ]`);
  }
  const datTrzby =
    s.dat_trzby === undefined ? (issues.push("dat_trzby: required"), "") : formatDateInput(s.dat_trzby, "dat_trzby", tz, issues);
  const celk =
    s.celk_trzba === undefined ? (issues.push("celk_trzba: required"), "") : collectAmount(s.celk_trzba, "celk_trzba", issues);
  const urceno = s.urceno_cerp_zuct === undefined ? undefined : collectAmount(s.urceno_cerp_zuct, "urceno_cerp_zuct", issues);
  const cerp = s.cerp_zuct === undefined ? undefined : collectAmount(s.cerp_zuct, "cerp_zuct", issues);

  if (issues.length) throw new EETValidationError(issues);

  const data: SaleData = {
    eic_popl: s.eic_popl!,
    id_jednotky: idJednotky,
    id_pokl: s.id_pokl!,
    porad_cis: s.porad_cis!,
    dat_trzby: datTrzby,
    celk_trzba: celk,
  };
  if (s.eic_poverujiciho !== undefined) data.eic_poverujiciho = s.eic_poverujiciho;
  if (s.povereni_vice_popl !== undefined) data.povereni_vice_popl = bool(s.povereni_vice_popl === true || s.povereni_vice_popl === "true");
  if (urceno !== undefined) data.urceno_cerp_zuct = urceno;
  if (cerp !== undefined) data.cerp_zuct = cerp;
  return data;
}

/** Builds the message header, generating the UUID and send time when not given. */
export function normalizeHeader(header: HeaderInput = {}, options: { timeZone?: string; now?: Date } = {}): HeaderData {
  const issues: string[] = [];
  const uuid = header.uuid_zpravy ?? randomUUID();
  if (!PATTERNS.uuid.test(uuid)) issues.push(`uuid_zpravy: "${uuid}" is not a valid RFC 9562 UUID (version 1–5)`);
  const datOdesl = formatDateInput(header.dat_odesl ?? options.now ?? new Date(), "dat_odesl", options.timeZone ?? DEFAULT_TIME_ZONE, issues);
  if (issues.length) throw new EETValidationError(issues);
  const out: HeaderData = {
    uuid_zpravy: uuid,
    dat_odesl: datOdesl,
    prvni_zaslani: bool(header.prvni_zaslani ?? true),
  };
  if (header.overeni !== undefined) out.overeni = bool(header.overeni);
  return out;
}

/**
 * Predicts the server's passable checks ("propustné kontroly", spec 2.2.4) locally.
 * These never block a sale (the server still issues a POK) but indicate a data problem.
 */
export function checkSale(
  data: SaleData,
  context: { certificateEic?: string; now?: Date; environment?: EnvironmentName } = {},
): EETWarning[] {
  const out: EETWarning[] = [];
  const warn = (code: number) => out.push({ code, message: WARNING_CODES[code]! });
  if (context.certificateEic && context.certificateEic !== data.eic_popl) warn(1);
  if (data.eic_poverujiciho !== undefined && data.eic_poverujiciho === data.eic_popl) warn(7);
  const now = (context.now ?? new Date()).getTime();
  const saleTime = Date.parse(data.dat_trzby);
  if (saleTime - now > 2 * 3600_000) warn(4);
  const twoYearsAgo = new Date(now);
  twoYearsAgo.setUTCFullYear(twoYearsAgo.getUTCFullYear() - 2);
  const min = context.environment ? MIN_SALE_DATE[context.environment].getTime() : -Infinity;
  if (saleTime < twoYearsAgo.getTime() || saleTime < min) warn(5);
  if (!/^[0-9]*[0-9][1-4]$/.test(data.id_jednotky)) warn(6);
  return out;
}

/**
 * The plaintext that uniquely identifies a sale ("jednoznačný kód tržby", spec chapter 4):
 * `eic_popl|id_jednotky|id_pokl|porad_cis|dat_trzby|celk_trzba`.
 * Two messages with the same value are treated by EET as the same sale.
 */
export function saleIdentity(data: Pick<SaleData, "eic_popl" | "id_jednotky" | "id_pokl" | "porad_cis" | "dat_trzby" | "celk_trzba">): string {
  return [data.eic_popl, data.id_jednotky, data.id_pokl, data.porad_cis, data.dat_trzby, data.celk_trzba].join("|");
}
