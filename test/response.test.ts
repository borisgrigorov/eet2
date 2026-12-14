import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ICA_PUBLIC_CA_RSA_06_2022, parseResponse, ResponseFormatError, SignatureVerificationError, verifyResponseSignature } from "../src/index.ts";
import { fixture, unsignedResponse } from "./helpers.ts";

/** A real confirmation captured from the playground (signed by GFŘ). */
const OK = fixture("playground-response-ok.xml");
const RECEIVED_AT = new Date("2026-12-14T16:03:26+01:00");

describe("parseResponse", () => {
  test("parses a confirmation", () => {
    const r = parseResponse(OK, "tx-1");
    expect(r).toMatchObject({
      status: "accepted",
      uuid_zpravy: "03965780-6457-4842-bd80-5f9195c0b8c8",
      dat_prij: "2026-12-14T16:03:26+01:00",
      pok: "256fadef-fb8f-4940-b793-986a62bcded3-ff",
      test: true,
      warnings: [],
      transactionId: "tx-1",
      signatureVerified: false,
    });
  });

  test("parses a confirmation with warnings (spec 3.4.3)", () => {
    const r = parseResponse(
      unsignedResponse(
        `<eet:Odpoved><eet:Hlavicka uuid_zpravy="123e4567-e89b-42d3-a456-426655440000" dat_prij="2027-03-04T18:25:21+01:00"/>` +
          `<eet:Potvrzeni pok="987a6be5-6af5-44f3-b4fc-987654321000-ff" test="true"/>` +
          `<eet:Varovani kod_varov="1">\n EIC poplatnika v datove zprave se neshoduje s EIC\n v certifikatu\n</eet:Varovani>` +
          `<eet:Varovani kod_varov="2">Chybny format EIC poverujiciho poplatnika</eet:Varovani></eet:Odpoved>`,
      ),
    );
    expect(r.status).toBe("accepted");
    expect(r.warnings).toEqual([
      { code: 1, message: "EIC poplatnika v datove zprave se neshoduje s EIC v certifikatu" },
      { code: 2, message: "Chybny format EIC poverujiciho poplatnika" },
    ]);
  });

  test("parses a rejection (spec 3.5.3)", () => {
    const r = parseResponse(
      unsignedResponse(
        `<eet:Odpoved><eet:Hlavicka uuid_zpravy="123e4567-e89b-42d3-a456-426655440000" dat_odmit="2027-03-04T18:25:21+01:00"/>` +
          `<eet:Chyba kod="7" test="true">Datova zprava je prilis velka</eet:Chyba></eet:Odpoved>`,
      ),
    );
    expect(r).toMatchObject({ status: "rejected", code: 7, message: "Datova zprava je prilis velka", test: true, retryable: false });
  });

  test("marks the temporary error -1 as retryable", () => {
    const r = parseResponse(
      unsignedResponse(
        `<eet:Odpoved><eet:Hlavicka dat_odmit="2027-03-04T18:25:21+01:00"/>` +
          `<eet:Chyba kod="-1">Docasna technicka chyba zpracovani - odeslete prosim datovou zpravu pozdeji</eet:Chyba></eet:Odpoved>`,
      ),
    );
    expect(r).toMatchObject({ status: "rejected", code: -1, retryable: true });
    expect(r.uuid_zpravy).toBeUndefined();
  });

  test("parses verification-mode success (code 0) with warnings", () => {
    const r = parseResponse(
      unsignedResponse(
        `<eet:Odpoved><eet:Hlavicka uuid_zpravy="123e4567-e89b-42d3-a456-426655440000" dat_odmit="2027-03-04T18:25:21+01:00"/>` +
          `<eet:Chyba kod="0" test="true">Datovou zpravu evidovane trzby v overovacim modu se podarilo zpracovat</eet:Chyba>` +
          `<eet:Varovani kod_varov="6">id_jednotky neodpovida formatem pridelenemu c. evidencni jednotky</eet:Varovani></eet:Odpoved>`,
      ),
    );
    expect(r).toMatchObject({ status: "verified", code: 0, test: true, warnings: [{ code: 6 }] });
  });

  test("rejects SOAP faults, foreign documents and broken XML", () => {
    expect(() =>
      parseResponse(
        `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><s:Fault><faultcode>s:Client</faultcode><faultstring>Bad encoding</faultstring></s:Fault></s:Body></s:Envelope>`,
      ),
    ).toThrow(/SOAP Fault: Bad encoding/);
    expect(() => parseResponse("<html><body>Gateway timeout</body></html>")).toThrow(ResponseFormatError);
    expect(() => parseResponse("<a><b></a>")).toThrow(ResponseFormatError);
    expect(() => parseResponse("")).toThrow(ResponseFormatError);
  });
});

describe("verifyResponseSignature", () => {
  test("accepts the genuine playground confirmation and checks the issuer chain", () => {
    const cert = verifyResponseSignature(OK, { at: RECEIVED_AT });
    expect(cert.subject).toContain("NTRCZ-72080043");
    // With the bundled I.CA intermediate as trust anchor:
    expect(() => verifyResponseSignature(OK, { at: RECEIVED_AT, trustedIssuers: [ICA_PUBLIC_CA_RSA_06_2022] })).not.toThrow();
  });

  test("detects a modified POK", () => {
    const forged = OK.replace("986a62bcded3-ff", "986a62bcded3-01");
    expect(() => verifyResponseSignature(forged, { at: RECEIVED_AT })).toThrow(SignatureVerificationError);
  });

  test("rejects a signer that is not issued by a trusted issuer", () => {
    const eetPlaygroundSubCa = readFileSync(join(import.meta.dir, "fixtures/ca_eet-sub_cert-playground.crt"), "utf8");
    expect(() => verifyResponseSignature(OK, { at: RECEIVED_AT, trustedIssuers: [eetPlaygroundSubCa] })).toThrow(/trusted issuer/);
  });

  test("rejects when the signing certificate was not valid at the given time", () => {
    expect(() => verifyResponseSignature(OK, { at: new Date("2030-01-01T00:00:00Z") })).toThrow(/not valid/);
  });

  test("rejects unsigned responses", () => {
    expect(() =>
      verifyResponseSignature(unsignedResponse(`<eet:Odpoved><eet:Hlavicka/><eet:Potvrzeni pok="x"/></eet:Odpoved>`)),
    ).toThrow(/exactly one signature/);
  });

  test("ignores an unsigned <Odpoved> injected outside the Body (signature wrapping)", () => {
    const wrapped = OK.replace(
      "<soapenv:Header>",
      `<soapenv:Header><eet:Odpoved><eet:Hlavicka uuid_zpravy="03965780-6457-4842-bd80-5f9195c0b8c8"/><eet:Potvrzeni pok="00000000-0000-4000-8000-000000000000-ff" test="true"/></eet:Odpoved>`,
    );
    const parsed = parseResponse(wrapped);
    expect(parsed.status === "accepted" && parsed.pok).toBe("256fadef-fb8f-4940-b793-986a62bcded3-ff");
    expect(() => verifyResponseSignature(wrapped, { at: RECEIVED_AT })).not.toThrow();
  });

  test("rejects a response whose Body was swapped for an unsigned one", () => {
    const swapped = OK.replace(/<soapenv:Body wsu:Id="([^"]+)">/, '<soapenv:Body wsu:Id="other">');
    expect(() => verifyResponseSignature(swapped, { at: RECEIVED_AT })).toThrow(SignatureVerificationError);
  });
});

describe("real playground responses", () => {
  test("verification mode (code 0)", () => {
    expect(parseResponse(fixture("playground-response-verified.xml"))).toMatchObject({
      status: "verified",
      code: 0,
      test: true,
      uuid_zpravy: "2fc450c1-d494-471b-936b-6eb8e69f8144",
      dat_odmit: "2026-12-14T16:12:12+01:00",
    });
  });

  test("tampered request (code 4)", () => {
    expect(parseResponse(fixture("playground-response-error4.xml"))).toMatchObject({
      status: "rejected",
      code: 4,
      message: "Neplatny podpis SOAP zpravy",
      test: true,
      retryable: false,
    });
  });
});
