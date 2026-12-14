import { describe, expect, test } from "bun:test";
import { createHash, createVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CaApiClient, CaApiError, type RenewedCertificate } from "../src/index.ts";
import { FIXTURES, playgroundCert } from "./helpers.ts";

const BASE = "https://ca.example.test/api";
const REQ = "3fa85f64-5717-4562-b3fc-2c963f66afa6";

type Route = (init: RequestInit) => Response | Promise<Response>;
function router(routes: Record<string, Route | Route[]>) {
  const log: string[] = [];
  const fetchFn = (async (url: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const key = `${init.method ?? "GET"} ${String(url).replace(BASE, "")}`;
    log.push(key);
    const r = routes[key];
    if (!r) return new Response(JSON.stringify({ code: 4, message: "Unknown object." }), { status: 404 });
    const handler = Array.isArray(r) ? (r.length > 1 ? r.shift()! : r[0]!) : r;
    return handler(init);
  }) as typeof fetch;
  return { fetch: fetchFn, log };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

describe("CaApiClient", () => {
  const certificate = playgroundCert();

  test("creates an RS256 JWT with x5t#S256 that verifies against the certificate", () => {
    const token = new CaApiClient({ certificate, baseUrl: BASE }).createToken();
    const [h, p, s] = token.split(".");
    const header = JSON.parse(Buffer.from(h!, "base64url").toString());
    expect(header).toEqual({
      alg: "RS256",
      typ: "JWT",
      "x5t#S256": createHash("sha256").update(certificate.der).digest("base64url"),
    });
    const payload = JSON.parse(Buffer.from(p!, "base64url").toString());
    expect(Object.keys(payload).sort()).toEqual(["exp", "iat"]);
    expect(payload.exp - payload.iat).toBe(240);
    expect(Math.abs(payload.iat - Date.now() / 1000)).toBeLessThan(5);
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(certificate.x509.publicKey, Buffer.from(s!, "base64url"))).toBe(true);
  });

  test("always sets iat/exp, merges extra claims and caps the lifetime at 300 s", () => {
    const token = new CaApiClient({ certificate, baseUrl: BASE, extraClaims: { iat: 1, foo: "bar" }, tokenLifetimeSeconds: 300 }).createToken();
    const payload = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
    expect(payload.foo).toBe("bar");
    expect(payload.iat).toBeGreaterThan(1);
    expect(payload.exp - payload.iat).toBe(300);
    expect(() => new CaApiClient({ certificate, tokenLifetimeSeconds: 301 })).toThrow(RangeError);
  });

  test("sends the token as a Bearer header and maps ErrorDTO to CaApiError", async () => {
    let auth = "";
    const { fetch } = router({
      "POST /request/renew": (init) => {
        auth = (init.headers as Record<string, string>).Authorization!;
        return json({ code: 6, message: "Too many requests.", additionalInfo: "later" }, 429);
      },
    });
    const err = await new CaApiClient({ certificate, baseUrl: BASE, fetch }).renew().catch((e) => e);
    expect(auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(err).toBeInstanceOf(CaApiError);
    expect(err).toMatchObject({ httpStatus: 429, code: 6, additionalInfo: "later" });
  });

  test("renewCertificate: renew → poll → claim → save → ack", async () => {
    const p12 = readFileSync(join(FIXTURES, "CA_EET-Playground-CZ683555118.p12")).toString("base64");
    const { fetch, log } = router({
      "GET /request/not-finished": () => json({ count: 0, data: [] }),
      "POST /request/renew": () => json({ reqId: REQ }, 201),
      [`GET /request/${REQ}/status`]: [
        () => json({ reqId: REQ, state: "INPROCESS", pollAfterSeconds: 1 }, 200, { "Retry-After": "1" }),
        () => json({ reqId: REQ, state: "ISSUED" }),
      ],
      [`POST /request/${REQ}/claim-download`]: () =>
        json({ pkcs12: p12, password: "aaaa1111", certificate: { sn: "1", validFrom: "2026-05-13T09:43:39Z", validTo: "2027-05-14T09:43:39Z", state: "VALID" } }),
      [`POST /request/${REQ}/ack-download`]: () => new Response(null, { status: 204 }),
    });
    const saved: RenewedCertificate[] = [];
    const states: string[] = [];
    const renewed = await new CaApiClient({ certificate, baseUrl: BASE, fetch }).renewCertificate(
      (r) => {
        saved.push(r);
        expect(log.at(-1)).toBe(`POST /request/${REQ}/claim-download`); // not yet acknowledged
      },
      { onStatus: (s) => states.push(s.state) },
    );
    expect(states).toEqual(["INPROCESS", "ISSUED"]);
    expect(saved).toHaveLength(1);
    expect(renewed.certificate.eic).toBe("CZ683555118");
    expect(renewed.password).toBe("aaaa1111");
    expect(log.at(-1)).toBe(`POST /request/${REQ}/ack-download`);
  });

  test("renewCertificate resumes an unfinished request and does not ack when saving fails", async () => {
    const p12 = readFileSync(join(FIXTURES, "CA_EET-Playground-CZ00000019.p12")).toString("base64");
    const { fetch, log } = router({
      "GET /request/not-finished": () => json({ count: 1, data: [REQ] }),
      [`GET /request/${REQ}/status`]: () => json({ reqId: REQ, state: "DELIVERING" }),
      [`POST /request/${REQ}/claim-download`]: () =>
        json({ pkcs12: p12, password: "aaaa1111", certificate: { sn: "1", validFrom: "x", validTo: "y", state: "VALID" } }),
    });
    const err = await new CaApiClient({ certificate, baseUrl: BASE, fetch })
      .renewCertificate(() => {
        throw new Error("disk full");
      })
      .catch((e) => e);
    expect(err.message).toBe("disk full");
    expect(log).not.toContain("POST /request/renew");
    expect(log.some((l) => l.endsWith("ack-download"))).toBe(false);
  });

  test("renewCertificate reports rejection", async () => {
    const { fetch } = router({
      "GET /request/not-finished": () => json({ count: 0, data: [] }),
      "POST /request/renew": () => json({ reqId: REQ }, 201),
      [`GET /request/${REQ}/status`]: () => json({ reqId: REQ, state: "REJECTED", rejectedReason: "Selhani kontroly" }),
    });
    await expect(new CaApiClient({ certificate, baseUrl: BASE, fetch }).renewCertificate(() => {})).rejects.toThrow(/rejected: Selhani kontroly/);
  });
});
