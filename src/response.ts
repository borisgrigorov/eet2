import { X509Certificate } from "node:crypto";
import { DOMParser, type Element } from "@xmldom/xmldom";
import { SignedXml } from "xml-crypto";
import { GFR_ORGANIZATION_IDENTIFIER, NS } from "./constants.ts";
import type { EETResponse, EETWarning } from "./types.ts";

/** Thrown by {@link parseResponse}; the client wraps it in a transport error. */
export class ResponseFormatError extends Error {
  override name = "ResponseFormatError";
}

/** Thrown by {@link verifyResponseSignature}. */
export class SignatureVerificationError extends Error {
  override name = "SignatureVerificationError";
}

function parse(xml: string) {
  const errors: string[] = [];
  let doc;
  try {
    doc = new DOMParser({
      onError: (level, msg) => {
        if (level !== "warning") errors.push(msg);
      },
    }).parseFromString(xml, "text/xml");
  } catch (e) {
    throw new ResponseFormatError(`Response is not well-formed XML: ${(e as Error).message}`);
  }
  if (errors.length || !doc.documentElement) {
    throw new ResponseFormatError(`Response is not well-formed XML: ${errors.join("; ") || "empty document"}`);
  }
  return doc;
}

function first(parent: { getElementsByTagNameNS(ns: string, name: string): { length: number; item(i: number): Element | null } }, ns: string, name: string): Element | null {
  const list = parent.getElementsByTagNameNS(ns, name);
  return list.length ? list.item(0) : null;
}

/** Direct child element by namespace and local name. */
function child(parent: Element | null, ns: string, name: string): Element | null {
  if (!parent) return null;
  for (let n = parent.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && (n as Element).namespaceURI === ns && (n as Element).localName === name) return n as Element;
  }
  return null;
}

/** The SOAP Body: the Body child of the root Envelope (nothing nested elsewhere). */
function soapBody(doc: ReturnType<typeof parse>): Element | null {
  const root = doc.documentElement;
  if (!root || root.namespaceURI !== NS.soapenv || root.localName !== "Envelope") return null;
  return child(root, NS.soapenv, "Body");
}

function optAttr(el: Element, name: string): string | undefined {
  return el.hasAttribute(name) ? el.getAttribute(name)! : undefined;
}

function isTrue(v: string | undefined): boolean {
  return v === "true" || v === "1";
}

/**
 * Parses an EET response envelope (<Odpoved>) into a typed result.
 * Does not verify the signature — see {@link verifyResponseSignature}.
 */
export function parseResponse(xml: string, transactionId?: string): EETResponse {
  const doc = parse(xml);

  const body = soapBody(doc);
  if (!body) throw new ResponseFormatError("Response is not a SOAP envelope");
  const fault = child(body, NS.soapenv, "Fault");
  if (fault) {
    const text = (fault.getElementsByTagName("faultstring").item(0)?.textContent ?? fault.textContent ?? "").trim();
    throw new ResponseFormatError(`SOAP Fault: ${text}`);
  }

  const odpoved = child(body, NS.eet, "Odpoved");
  if (!odpoved) throw new ResponseFormatError("Response does not contain an <Odpoved> element");

  const hlavicka = child(odpoved, NS.eet, "Hlavicka");
  const warnings: EETWarning[] = [];
  for (let n = odpoved.firstChild; n; n = n.nextSibling) {
    const v = n as Element;
    if (n.nodeType !== 1 || v.namespaceURI !== NS.eet || v.localName !== "Varovani") continue;
    warnings.push({ code: Number(v.getAttribute("kod_varov")), message: (v.textContent ?? "").trim().replace(/\s+/g, " ") });
  }
  const base = {
    uuid_zpravy: hlavicka ? optAttr(hlavicka, "uuid_zpravy") : undefined,
    warnings,
    transactionId,
    rawResponse: xml,
  };

  const potvrzeni = child(odpoved, NS.eet, "Potvrzeni");
  if (potvrzeni) {
    const pok = potvrzeni.getAttribute("pok");
    if (!pok) throw new ResponseFormatError("<Potvrzeni> without a pok attribute");
    return {
      ...base,
      status: "accepted",
      pok,
      dat_prij: hlavicka ? optAttr(hlavicka, "dat_prij") : undefined,
      test: isTrue(optAttr(potvrzeni, "test")),
      signatureVerified: false,
    };
  }

  const chyba = child(odpoved, NS.eet, "Chyba");
  if (chyba) {
    const code = Number(chyba.getAttribute("kod"));
    if (!Number.isInteger(code)) throw new ResponseFormatError("<Chyba> with an invalid kod attribute");
    const message = (chyba.textContent ?? "").trim().replace(/\s+/g, " ");
    const common = {
      ...base,
      message,
      dat_odmit: hlavicka ? optAttr(hlavicka, "dat_odmit") : undefined,
      test: isTrue(optAttr(chyba, "test")),
    };
    if (code === 0) return { ...common, status: "verified", code: 0 };
    return { ...common, status: "rejected", code, retryable: code === -1 };
  }

  throw new ResponseFormatError("<Odpoved> contains neither <Potvrzeni> nor <Chyba>");
}

export interface VerifyOptions {
  /**
   * PEM certificates of acceptable issuers of the signing certificate (e.g. the
   * I.CA Public CA/RSA 06/2022 intermediate). When given, the signer must be
   * issued by one of them. When omitted, only the signature and the signer's
   * organisation identifier are checked.
   */
  trustedIssuers?: string[];
  /** Time at which the signing certificate must be valid. Default: now. */
  at?: Date;
}

/**
 * Verifies the WS-Security signature of a confirmation:
 *  - exactly one ds:Signature, RSA-SHA256 over exc-c14n, valid against the
 *    certificate in wsse:BinarySecurityToken;
 *  - the signature covers the <soapenv:Body> that carries <Odpoved>;
 *  - the signing certificate belongs to GFŘ (organizationIdentifier NTRCZ-72080043),
 *    is valid, and (optionally) was issued by a trusted issuer.
 *
 * Returns the signing certificate; throws {@link SignatureVerificationError}.
 */
export function verifyResponseSignature(xml: string, options: VerifyOptions = {}): X509Certificate {
  const doc = parse(xml);
  const signatures = doc.getElementsByTagNameNS(NS.ds, "Signature");
  if (signatures.length !== 1) throw new SignatureVerificationError(`Expected exactly one signature, found ${signatures.length}`);
  const signature = signatures.item(0)!;

  const tokens = doc.getElementsByTagNameNS(NS.wsse, "BinarySecurityToken");
  const tokenRef = first(signature, NS.wsse, "Reference")?.getAttribute("URI")?.replace(/^#/, "");
  let tokenEl: Element | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens.item(i)!;
    if (!tokenRef || t.getAttributeNS(NS.wsu, "Id") === tokenRef) tokenEl = t;
  }
  if (!tokenEl) throw new SignatureVerificationError("Signing certificate (BinarySecurityToken) not found");
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(Buffer.from((tokenEl.textContent ?? "").replace(/\s+/g, ""), "base64"));
  } catch (e) {
    throw new SignatureVerificationError(`Cannot read signing certificate: ${(e as Error).message}`);
  }

  const sig = new SignedXml({ publicCert: cert.toString(), getCertFromKeyInfo: () => null });
  sig.loadSignature(signature as unknown as Node);
  let valid = false;
  try {
    valid = sig.checkSignature(xml);
  } catch (e) {
    throw new SignatureVerificationError(`Signature check failed: ${(e as Error).message}`);
  }
  if (!valid) throw new SignatureVerificationError("Invalid response signature");

  // The element parseResponse() reads from must be the one covered by the signature.
  const body = soapBody(doc);
  const bodyId = body?.getAttributeNS(NS.wsu, "Id");
  if (!body || !bodyId || !child(body, NS.eet, "Odpoved")) {
    throw new SignatureVerificationError("Signed response has no identifiable <Body> with <Odpoved>");
  }
  const covered = sig.getReferences().some((r) => r.uri === `#${bodyId}`);
  if (!covered) throw new SignatureVerificationError("The signature does not cover the response body");

  const at = options.at ?? new Date();
  if (at < new Date(cert.validFrom) || at > new Date(cert.validTo)) {
    throw new SignatureVerificationError(`Signing certificate is not valid at ${at.toISOString()}`);
  }
  if (!cert.subject.includes(GFR_ORGANIZATION_IDENTIFIER)) {
    throw new SignatureVerificationError(`Response not signed by GFŘ (subject: ${cert.subject.replace(/\n/g, ", ")})`);
  }
  if (options.trustedIssuers?.length) {
    const ok = options.trustedIssuers.some((pem) => {
      try {
        const issuer = new X509Certificate(pem);
        return cert.checkIssued(issuer) && cert.verify(issuer.publicKey);
      } catch {
        return false;
      }
    });
    if (!ok) throw new SignatureVerificationError("Signing certificate was not issued by a trusted issuer");
  }
  return cert;
}
