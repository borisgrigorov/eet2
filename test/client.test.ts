import { describe, expect, test } from "bun:test";
import {
  EETCertificateError,
  EETClient,
  EETResponseVerificationError,
  EETTransportError,
  EETValidationError,
  ENDPOINTS,
  type Sale,
} from "../src/index.ts";
import { fixture, playgroundCert, stubFetch, unsignedResponse } from "./helpers.ts";

const OK = fixture("playground-response-ok.xml");
const OK_UUID = "03965780-6457-4842-bd80-5f9195c0b8c8";

const sale: Sale = {
  eic_popl: "CZ00000019",
  id_jednotky: 303,
  id_pokl: "/5604/MA65",
  porad_cis: "00/2224/SO57",
  dat_trzby: "2026-12-14T16:03:20+01:00",
  celk_trzba: 188580,
};

function client(reply: Parameters<typeof stubFetch>[0], opts: Partial<ConstructorParameters<typeof EETClient>[0]> = {}) {
  const stub = stubFetch(reply);
  const c = new EETClient({ certificate: playgroundCert(), environment: "playground", fetch: stub.fetch, ...opts });
  return { c, calls: stub.calls };
}

describe("EETClient.send", () => {
  test("posts a signed SOAP request with the required HTTP headers", async () => {
    const { c, calls } = client({ body: OK, headers: { "X-Global-Transaction-ID": "abc123" } });
    const r = await c.send(sale, { uuid_zpravy: OK_UUID });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(ENDPOINTS.playground);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers).toEqual({ "Content-Type": "text/xml; charset=utf-8", SOAPAction: '"http://fs.gov.cz/eet/OdeslaniTrzby"' });
    expect(calls[0]!.init.body).toBe(r.rawRequest);
    expect(r.rawRequest).toContain(`uuid_zpravy="${OK_UUID}"`);
    expect(r.rawRequest).toContain('celk_trzba="188580.00"');

    expect(r.status).toBe("accepted");
    if (r.status !== "accepted") throw 0;
    expect(r.pok).toBe("256fadef-fb8f-4940-b793-986a62bcded3-ff");
    expect(r.signatureVerified).toBe(true);
    expect(r.test).toBe(true);
    expect(r.transactionId).toBe("abc123");
    expect(r.data.celk_trzba).toBe("188580.00");
    expect(r.header.prvni_zaslani).toBe("true");
  });

  test("resend() sends prvni_zaslani=false with a new UUID", async () => {
    const { c, calls } = client({ body: unsignedResponse(`<eet:Odpoved><eet:Hlavicka/><eet:Chyba kod="-1">x</eet:Chyba></eet:Odpoved>`) });
    const a = await c.send(sale);
    const b = await c.resend(a.data);
    expect(String(calls[1]!.init.body)).toContain('prvni_zaslani="false"');
    expect(b.header.uuid_zpravy).not.toBe(a.header.uuid_zpravy);
    expect(b.data).toEqual(a.data);
  });

  test("check() uses verification mode and resolves 'verified' on code 0", async () => {
    const { c, calls } = client({
      body: unsignedResponse(
        `<eet:Odpoved><eet:Hlavicka dat_odmit="2026-12-14T16:00:00+01:00"/><eet:Chyba kod="0" test="true">Datovou zpravu evidovane trzby v overovacim modu se podarilo zpracovat</eet:Chyba></eet:Odpoved>`,
      ),
    });
    const r = await c.check(sale);
    expect(String(calls[0]!.init.body)).toContain('overeni="true"');
    expect(r).toMatchObject({ status: "verified", code: 0, test: true });
  });

  test("returns rejections instead of throwing", async () => {
    const { c } = client({
      body: unsignedResponse(`<eet:Odpoved><eet:Hlavicka dat_odmit="2026-12-14T16:00:00+01:00"/><eet:Chyba kod="4" test="true">Neplatny podpis SOAP zpravy</eet:Chyba></eet:Odpoved>`),
      status: 200,
    });
    const r = await c.send(sale);
    expect(r).toMatchObject({ status: "rejected", code: 4, message: "Neplatny podpis SOAP zpravy", retryable: false });
  });

  test("throws EETTransportError on timeout, carrying the data for a resend", async () => {
    const { c } = client({ body: OK, delayMs: 500 }, { timeoutMs: 50 });
    const err = await c.send(sale).catch((e) => e);
    expect(err).toBeInstanceOf(EETTransportError);
    expect(err.timedOut).toBe(true);
    expect(err.data.porad_cis).toBe("00/2224/SO57");
    expect(err.header.prvni_zaslani).toBe("true");
  });

  test("throws EETTransportError on network failure", async () => {
    const c = new EETClient({
      certificate: playgroundCert(),
      environment: "playground",
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
    });
    const err = await c.send(sale).catch((e) => e);
    expect(err).toBeInstanceOf(EETTransportError);
    expect(err.timedOut).toBe(false);
    expect(err.message).toContain("fetch failed");
  });

  test("throws EETTransportError on non-EET answers (proxy error pages, SOAP faults)", async () => {
    const { c } = client({ body: "<html>Bad gateway</html>", status: 502 });
    const err = await c.send(sale).catch((e) => e);
    expect(err).toBeInstanceOf(EETTransportError);
    expect(err.details.httpStatus).toBe(502);
  });

  test("refuses a confirmation for a different message UUID", async () => {
    const { c } = client({ body: OK });
    const err = await c.send(sale).catch((e) => e); // random UUID ≠ fixture UUID
    expect(err).toBeInstanceOf(EETResponseVerificationError);
    expect(err).toBeInstanceOf(EETTransportError);
  });

  test("refuses a confirmation with a forged POK", async () => {
    const { c } = client({ body: OK.replace("986a62bcded3-ff", "986a62bcded3-03") });
    const err = await c.send(sale, { uuid_zpravy: OK_UUID }).catch((e) => e);
    expect(err).toBeInstanceOf(EETResponseVerificationError);
    expect(err.message).toContain("signature");
  });

  test("refuses an unsigned confirmation", async () => {
    const { c } = client({
      body: unsignedResponse(`<eet:Odpoved><eet:Hlavicka uuid_zpravy="${OK_UUID}"/><eet:Potvrzeni pok="256fadef-fb8f-4940-b793-986a62bcded3-ff" test="true"/></eet:Odpoved>`),
    });
    const err = await c.send(sale, { uuid_zpravy: OK_UUID }).catch((e) => e);
    expect(err).toBeInstanceOf(EETResponseVerificationError);
  });

  test("refuses a confirmation whose test flag does not match the environment", async () => {
    const { c } = client({
      body: unsignedResponse(`<eet:Odpoved><eet:Hlavicka uuid_zpravy="${OK_UUID}"/><eet:Potvrzeni pok="256fadef-fb8f-4940-b793-986a62bcded3-03"/></eet:Odpoved>`),
    });
    const err = await c.send(sale, { uuid_zpravy: OK_UUID }).catch((e) => e);
    expect(err).toBeInstanceOf(EETResponseVerificationError);
    expect(err.message).toContain("test flag");
  });

  test("refuses to use a playground certificate in production", () => {
    expect(() => new EETClient({ certificate: playgroundCert(), environment: "production" })).toThrow(EETCertificateError);
  });

  test("can skip signature verification explicitly", async () => {
    const { c } = client({ body: OK.replace("986a62bcded3-ff", "986a62bcded3-03") }, { verifySignature: false });
    const r = await c.send(sale, { uuid_zpravy: OK_UUID });
    expect(r.status === "accepted" && r.signatureVerified).toBe(false);
  });

  test("validates input before any network call", async () => {
    const { c, calls } = client({ body: OK });
    await expect(c.send({ ...sale, eic_popl: "00000019" })).rejects.toBeInstanceOf(EETValidationError);
    expect(calls).toHaveLength(0);
  });
});
