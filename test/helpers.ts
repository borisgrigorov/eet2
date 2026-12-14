import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EETCertificate } from "../src/index.ts";

export const FIXTURES = join(import.meta.dir, "fixtures");
export const PLAYGROUND_PASSWORD = "aaaa1111";
export const TEST_EICS = ["CZ00000019", "CZ683555118", "CZ8551015704"] as const;

export function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

export function playgroundCert(eic: (typeof TEST_EICS)[number] = "CZ00000019"): EETCertificate {
  return EETCertificate.fromPkcs12(readFileSync(join(FIXTURES, `CA_EET-Playground-${eic}.p12`)), PLAYGROUND_PASSWORD);
}

/** A fetch stub that returns the given body/status and records the request. */
export function stubFetch(reply: { body?: string; status?: number; headers?: Record<string, string>; delayMs?: number }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    if (reply.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, reply.delayMs);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(init.signal!.reason);
        });
      });
    }
    return new Response(reply.body ?? "", { status: reply.status ?? 200, headers: reply.headers });
  }) as typeof fetch;
  return { fetch: fn, calls };
}

/** Wraps an <Odpoved> fragment in an unsigned SOAP envelope, like error responses. */
export function unsignedResponse(odpoved: string): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:eet="http://fs.gov.cz/eet/schema/v4">` +
    `<soapenv:Header/><soapenv:Body>${odpoved}</soapenv:Body></soapenv:Envelope>`
  );
}
