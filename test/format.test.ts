import { describe, expect, test } from "bun:test";
import {
  checkSale,
  EETValidationError,
  formatAmount,
  formatDateTime,
  normalizeHeader,
  normalizeSale,
  saleIdentity,
} from "../src/index.ts";

describe("formatAmount", () => {
  test("formats numbers with exactly two decimals", () => {
    expect(formatAmount(250)).toBe("250.00");
    expect(formatAmount(-187.2)).toBe("-187.20");
    expect(formatAmount(0.56)).toBe("0.56");
    expect(formatAmount(20.45)).toBe("20.45");
    expect(formatAmount(0)).toBe("0.00");
    expect(formatAmount(-0)).toBe("0.00");
    expect(formatAmount(-0.01)).toBe("-0.01");
    expect(formatAmount(99_999_999.99)).toBe("99999999.99");
    expect(formatAmount(-99_999_999.99)).toBe("-99999999.99");
    expect(formatAmount(81.6)).toBe("81.60");
    expect(formatAmount(1.15)).toBe("1.15");
  });

  test("rejects more than two decimals and out-of-range values", () => {
    expect(() => formatAmount(1.005)).toThrow(EETValidationError);
    expect(() => formatAmount(100_000_000)).toThrow(EETValidationError);
    expect(() => formatAmount(Number.NaN)).toThrow(EETValidationError);
    expect(() => formatAmount(Infinity)).toThrow(EETValidationError);
  });

  test("accepts valid strings and rejects the spec's counter-examples", () => {
    for (const ok of ["250.00", "-187.20", "0.56", "0.00", "-0.01"]) expect(formatAmount(ok)).toBe(ok);
    for (const bad of ["020.45", "00010.25", "-0.00", "-00.00", ".20", "-00100.00", "1.5", "1,50", "100000000.00"]) {
      expect(() => formatAmount(bad)).toThrow(EETValidationError);
    }
  });
});

describe("formatDateTime", () => {
  test("uses +01:00 in winter and +02:00 in summer (Europe/Prague)", () => {
    expect(formatDateTime(new Date("2027-01-09T03:25:28Z"))).toBe("2027-01-09T04:25:28+01:00");
    expect(formatDateTime(new Date("2027-06-09T03:25:28Z"))).toBe("2027-06-09T05:25:28+02:00");
  });

  test("handles DST transitions and truncates milliseconds", () => {
    // 2027-03-28 01:00 UTC: clocks jump from 02:00 CET to 03:00 CEST
    expect(formatDateTime(new Date("2027-03-28T00:59:59.999Z"))).toBe("2027-03-28T01:59:59+01:00");
    expect(formatDateTime(new Date("2027-03-28T01:00:00Z"))).toBe("2027-03-28T03:00:00+02:00");
    // 2027-10-31 01:00 UTC: back to CET, 02:xx occurs twice
    expect(formatDateTime(new Date("2027-10-31T00:30:00Z"))).toBe("2027-10-31T02:30:00+02:00");
    expect(formatDateTime(new Date("2027-10-31T01:30:00Z"))).toBe("2027-10-31T02:30:00+01:00");
  });

  test("supports other time zones", () => {
    expect(formatDateTime(new Date("2027-01-09T03:25:28Z"), "UTC")).toBe("2027-01-09T03:25:28+00:00");
    expect(formatDateTime(new Date("2027-01-09T03:25:28Z"), "America/New_York")).toBe("2027-01-08T22:25:28-05:00");
  });

  test("round-trips to the same instant", () => {
    const d = new Date("2027-08-15T08:22:13Z");
    expect(new Date(formatDateTime(d)).getTime()).toBe(d.getTime());
  });
});

describe("normalizeSale", () => {
  const sale = {
    eic_popl: "CZ00000019",
    id_jednotky: 243,
    id_pokl: "24/A-6/Brno_2",
    porad_cis: "#135433c/11/2027",
    dat_trzby: new Date("2027-01-09T15:45:36Z"),
    celk_trzba: 3264.5,
  };

  test("converts to wire format", () => {
    expect(normalizeSale(sale)).toEqual({
      eic_popl: "CZ00000019",
      id_jednotky: "243",
      id_pokl: "24/A-6/Brno_2",
      porad_cis: "#135433c/11/2027",
      dat_trzby: "2027-01-09T16:45:36+01:00",
      celk_trzba: "3264.50",
    });
  });

  test("includes optional fields only when given", () => {
    const d = normalizeSale({ ...sale, eic_poverujiciho: "CZ8551015704", povereni_vice_popl: true, urceno_cerp_zuct: 25, cerp_zuct: "302.00" });
    expect(d.eic_poverujiciho).toBe("CZ8551015704");
    expect(d.povereni_vice_popl).toBe("true");
    expect(d.urceno_cerp_zuct).toBe("25.00");
    expect(d.cerp_zuct).toBe("302.00");
    expect("cerp_zuct" in normalizeSale(sale)).toBe(false);
  });

  test("is idempotent on its own output", () => {
    const once = normalizeSale({ ...sale, povereni_vice_popl: false });
    expect(normalizeSale(once)).toEqual(once);
  });

  test("reports every problem at once", () => {
    try {
      normalizeSale({
        eic_popl: "CZ123",
        id_jednotky: 0,
        id_pokl: "kasa č. 1",
        porad_cis: "x".repeat(26),
        dat_trzby: "2027-01-09 16:45:36",
        celk_trzba: "12",
        eic_poverujiciho: "",
      });
      throw new Error("expected failure");
    } catch (e) {
      expect(e).toBeInstanceOf(EETValidationError);
      const issues = (e as EETValidationError).issues.join("\n");
      for (const f of ["eic_popl", "eic_poverujiciho", "id_jednotky", "id_pokl", "porad_cis", "dat_trzby", "celk_trzba"]) {
        expect(issues).toContain(f);
      }
    }
  });
});

describe("normalizeHeader", () => {
  test("generates a v4 UUID and the current time", () => {
    const h = normalizeHeader({}, { now: new Date("2027-01-08T20:19:40Z") });
    expect(h.uuid_zpravy).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(h.dat_odesl).toBe("2027-01-08T21:19:40+01:00");
    expect(h.prvni_zaslani).toBe("true");
    expect(h.overeni).toBeUndefined();
  });

  test("honours given values and rejects a bad UUID", () => {
    const h = normalizeHeader({ uuid_zpravy: "e23e5a5a-08d7-4a08-844d-2b6c6b60621d", prvni_zaslani: false, overeni: true });
    expect(h).toMatchObject({ uuid_zpravy: "e23e5a5a-08d7-4a08-844d-2b6c6b60621d", prvni_zaslani: "false", overeni: "true" });
    expect(() => normalizeHeader({ uuid_zpravy: "e23e5a5a-08d7-6a08-844d-2b6c6b60621d" })).toThrow(EETValidationError);
  });
});

describe("saleIdentity", () => {
  test("matches the example in chapter 4 of the specification", () => {
    const data = normalizeSale({
      eic_popl: "CZ00000019",
      id_jednotky: 243,
      id_pokl: "24/A-6/Brno_2",
      porad_cis: "#135433c/11/2027",
      dat_trzby: "2027-01-09T16:45:36+01:00",
      celk_trzba: "3264.50",
    });
    expect(saleIdentity(data)).toBe("CZ00000019|243|24/A-6/Brno_2|#135433c/11/2027|2027-01-09T16:45:36+01:00|3264.50");
  });
});

describe("checkSale", () => {
  const now = new Date("2027-03-01T12:00:00Z");
  const base = normalizeSale({
    eic_popl: "CZ00000019",
    id_jednotky: 181,
    id_pokl: "1",
    porad_cis: "1",
    dat_trzby: now,
    celk_trzba: 1,
  });
  const codes = (d: typeof base, ctx = {}) => checkSale(d, { now, ...ctx }).map((w) => w.code);

  test("no warnings for clean data", () => expect(codes(base, { certificateEic: "CZ00000019", environment: "production" })).toEqual([]));
  test("1: EIČ differs from certificate", () => expect(codes(base, { certificateEic: "CZ683555118" })).toEqual([1]));
  test("7: same EIČ as authorising taxpayer", () => expect(codes({ ...base, eic_poverujiciho: "CZ00000019" })).toEqual([7]));
  test("4: sale more than 2 h in the future", () =>
    expect(codes({ ...base, dat_trzby: "2027-03-01T15:00:01+01:00" })).toEqual([4]));
  test("5: sale more than 2 years old or before environment start", () => {
    expect(codes({ ...base, dat_trzby: "2025-02-28T12:00:00+01:00" })).toEqual([5]);
    expect(codes({ ...base, dat_trzby: "2026-06-30T12:00:00+02:00" }, { environment: "playground" })).toEqual([5]);
  });
  test("6: registration unit number shape", () => {
    expect(codes({ ...base, id_jednotky: "5" })).toEqual([6]);
    expect(codes({ ...base, id_jednotky: "185" })).toEqual([6]);
    expect(codes({ ...base, id_jednotky: "24" })).toEqual([]);
  });
});
