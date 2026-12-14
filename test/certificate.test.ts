import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EETCertificate, EETCertificateError } from "../src/index.ts";
import { FIXTURES, playgroundCert, TEST_EICS } from "./helpers.ts";

describe("EETCertificate", () => {
  test("loads the playground PKCS#12 files (legacy RC2-40 encryption)", () => {
    for (const eic of TEST_EICS) {
      const c = playgroundCert(eic);
      expect(c.eic).toBe(eic);
      expect(c.x509.issuer).toContain("playground EETv2 NCA SubCA");
      expect(c.notAfter.toISOString()).toStartWith("2027-05-14");
    }
  });

  test("accepts the p12 as base64 and as ArrayBuffer", () => {
    const bytes = readFileSync(join(FIXTURES, "CA_EET-Playground-CZ00000019.p12"));
    expect(EETCertificate.fromPkcs12(bytes.toString("base64"), "aaaa1111").eic).toBe("CZ00000019");
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    expect(EETCertificate.fromPkcs12(ab, "aaaa1111").eic).toBe("CZ00000019");
  });

  test("reports a wrong password", () => {
    const bytes = readFileSync(join(FIXTURES, "CA_EET-Playground-CZ00000019.p12"));
    expect(() => EETCertificate.fromPkcs12(bytes, "wrong")).toThrow(EETCertificateError);
  });

  test("round-trips through PEM and rejects a mismatched key", () => {
    const c = playgroundCert();
    const pem = c.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(EETCertificate.fromPem(c.x509.toString(), pem).eic).toBe("CZ00000019");
    const other = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey;
    expect(() => new EETCertificate(c.x509, other)).toThrow(/does not belong/);
  });

  test("expiry helpers", () => {
    const c = playgroundCert();
    expect(c.isValidAt(new Date("2026-12-01T00:00:00Z"))).toBe(true);
    expect(c.isValidAt(new Date("2027-06-01T00:00:00Z"))).toBe(false);
    expect(c.daysUntilExpiry(new Date("2027-05-01T00:00:00Z"))).toBe(13);
    expect(c.needsRenewal(21, new Date("2027-05-01T00:00:00Z"))).toBe(true);
    expect(c.needsRenewal(21, new Date("2027-01-01T00:00:00Z"))).toBe(false);
  });
});
