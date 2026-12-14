import { describe, expect, test } from "bun:test";
import { createHash, createVerify } from "node:crypto";
import { DOMParser } from "@xmldom/xmldom";
import { SignedXml } from "xml-crypto";
import { buildSignedRequest, EETClient, EETValidationError, type HeaderData, type SaleData } from "../src/index.ts";
import { fixture, playgroundCert, TEST_EICS } from "./helpers.ts";

/** Pulls header, data and element IDs out of an official sample request. */
function dissect(sample: string) {
  const get = (re: RegExp) => re.exec(sample)![1]!;
  const attrsOf = (tag: string) =>
    Object.fromEntries([...get(new RegExp(`<v4:${tag} ([^>]*?)/>`)).matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
  return {
    header: attrsOf("Hlavicka") as unknown as HeaderData,
    data: attrsOf("Data") as unknown as SaleData,
    ids: {
      token: get(/wsu:Id="(X509-[^"]+)"/),
      signature: get(/Id="(SIG-[^"]+)"/),
      keyInfo: get(/Id="(KI-[^"]+)"/),
      tokenReference: get(/wsu:Id="(STR-[^"]+)"/),
      body: get(/Body wsu:Id="([^"]+)"/),
    },
  };
}

/** The samples use self-closing tags; expand them for a textual comparison. */
const expandEmpty = (xml: string) => xml.replace(/<([\w:]+)([^<>]*?)\/>/g, "<$1$2></$1>");

describe("buildSignedRequest", () => {
  for (const eic of TEST_EICS) {
    test(`reproduces the official sample ${eic}.eet.v4.req.xml byte for byte`, () => {
      const sample = fixture(`${eic}.eet.v4.req.xml`);
      const { header, data, ids } = dissect(sample);
      const xml = buildSignedRequest(header, data, playgroundCert(eic), ids);
      // Same digest and same (deterministic PKCS#1 v1.5) RSA signature value.
      expect(xml).toBe(expandEmpty(sample));
    });
  }

  test("produces a signature that an independent implementation (xml-crypto) accepts", () => {
    const cert = playgroundCert();
    const { header, data } = dissect(fixture("CZ00000019.eet.v4.req.xml"));
    const xml = buildSignedRequest(header, data, cert);
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    const sigNode = doc.getElementsByTagNameNS("http://www.w3.org/2000/09/xmldsig#", "Signature").item(0)!;
    const sig = new SignedXml({ publicCert: cert.x509.toString(), getCertFromKeyInfo: () => null });
    sig.loadSignature(sigNode as unknown as Node);
    expect(sig.checkSignature(xml)).toBe(true);
    expect(sig.getReferences().map((r) => r.uri)).toEqual([`#${/Body wsu:Id="([^"]+)"/.exec(xml)![1]}`]);
  });

  test("detects tampering with the signed body", () => {
    const cert = playgroundCert();
    const { header, data } = dissect(fixture("CZ00000019.eet.v4.req.xml"));
    const xml = buildSignedRequest(header, data, cert).replace('celk_trzba="188580.00"', 'celk_trzba="1.00"');
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    const sig = new SignedXml({ publicCert: cert.x509.toString(), getCertFromKeyInfo: () => null });
    sig.loadSignature(doc.getElementsByTagNameNS("http://www.w3.org/2000/09/xmldsig#", "Signature").item(0) as unknown as Node);
    expect(sig.checkSignature(xml)).toBe(false);
  });

  test("uses fresh random element IDs per message", () => {
    const { header, data } = dissect(fixture("CZ00000019.eet.v4.req.xml"));
    const a = buildSignedRequest(header, data, playgroundCert());
    const b = buildSignedRequest(header, data, playgroundCert());
    expect(/Body wsu:Id="([^"]+)"/.exec(a)![1]).not.toBe(/Body wsu:Id="([^"]+)"/.exec(b)![1]);
  });

  test("escapes attribute values and keeps the digest consistent", () => {
    // Not reachable with schema-valid data, but the signer must stay correct regardless.
    const cert = playgroundCert();
    const { header, data } = dissect(fixture("CZ00000019.eet.v4.req.xml"));
    const xml = buildSignedRequest(header, { ...data, porad_cis: 'a&b<"c' }, cert);
    expect(xml).toContain('porad_cis="a&amp;b&lt;&quot;c"');
    const digest = /<ds:DigestValue>([^<]+)</.exec(xml)![1];
    const body = /<soapenv:Body wsu:Id="([^"]+)" xmlns:wsu="([^"]+)">(.*)<\/soapenv:Body>/.exec(xml)!;
    const canonical = `<soapenv:Body xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:v4="http://fs.gov.cz/eet/schema/v4" xmlns:wsu="${body[2]}" wsu:Id="${body[1]}">${body[3]}</soapenv:Body>`;
    expect(createHash("sha256").update(canonical).digest("base64")).toBe(digest!);
    const si = /<ds:SignedInfo>(.*)<\/ds:SignedInfo>/.exec(xml)![1]!.replace(/<ec:InclusiveNamespaces PrefixList="([^"]+)" xmlns:ec="([^"]+)">/g, '<ec:InclusiveNamespaces xmlns:ec="$2" PrefixList="$1">');
    const canonicalSi = `<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#" xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:v4="http://fs.gov.cz/eet/schema/v4">${si}</ds:SignedInfo>`;
    const sigValue = /<ds:SignatureValue>([^<]+)</.exec(xml)![1]!;
    expect(createVerify("RSA-SHA256").update(canonicalSi).verify(cert.x509.publicKey, sigValue, "base64")).toBe(true);
  });
});

describe("EETClient.buildRequest", () => {
  const client = new EETClient({ certificate: playgroundCert(), environment: "playground" });
  const sale = { eic_popl: "CZ00000019", id_jednotky: 101, id_pokl: "K1", porad_cis: "1", dat_trzby: new Date(), celk_trzba: 10 };

  test("stays well under the 12 kB limit with every field filled", () => {
    const { xml } = client.buildRequest({
      ...sale,
      eic_poverujiciho: "CZ8551015704",
      povereni_vice_popl: true,
      id_pokl: "x".repeat(20),
      porad_cis: "y".repeat(25),
      celk_trzba: -99_999_999.99,
      urceno_cerp_zuct: 99_999_999.99,
      cerp_zuct: 99_999_999.99,
    }, { overeni: true, prvni_zaslani: false });
    expect(Buffer.byteLength(xml)).toBeLessThan(12 * 1024);
    expect(xml).toContain('overeni="true"');
    expect(xml).toContain('prvni_zaslani="false"');
  });

  test("validates before signing", () => {
    expect(() => client.buildRequest({ ...sale, celk_trzba: 1.234 })).toThrow(EETValidationError);
  });
});
