import { createHash, createSign, randomBytes } from "node:crypto";
import type { EETCertificate } from "./certificate.ts";
import { ALG, NS } from "./constants.ts";
import type { HeaderData, SaleData } from "./types.ts";

/**
 * Builds and signs the SOAP request.
 *
 * The XML is generated as text that is already in Exclusive XML Canonicalization
 * (exc-c14n) form for the signed parts, so the digest and signature are computed
 * over exactly what is sent, without a generic canonicaliser. The layout mirrors
 * the official sample requests (CZ*.eet.v4.req.xml) and the test-suite proves the
 * output is byte-identical to them.
 */

/** Escapes an attribute value as exc-c14n does (and as is valid XML). */
function attr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/"/g, "&quot;")
    .replace(/\t/g, "&#x9;")
    .replace(/\n/g, "&#xA;")
    .replace(/\r/g, "&#xD;");
}

/** Renders unprefixed attributes sorted by name (exc-c14n order); skips undefined values. */
function attrs(values: Record<string, string | undefined>): string {
  return Object.keys(values)
    .filter((k) => values[k] !== undefined)
    .sort()
    .map((k) => ` ${k}="${attr(values[k]!)}"`)
    .join("");
}

/** IDs of the WS-Security elements; random unless given (tests pass fixed ones). */
export interface SecurityIds {
  token: string;
  signature: string;
  keyInfo: string;
  tokenReference: string;
  body: string;
}

export function randomIds(): SecurityIds {
  const base = randomBytes(12).toString("hex").toUpperCase();
  return {
    token: `X509-${base}1`,
    signature: `SIG-${base}2`,
    keyInfo: `KI-${base}3`,
    tokenReference: `STR-${base}4`,
    body: `id-${base}5`,
  };
}

/** The <v4:Trzba> element (header + data). */
export function buildTrzba(header: HeaderData, data: SaleData): string {
  return (
    `<v4:Trzba>` +
    `<v4:Hlavicka${attrs({ ...header })}></v4:Hlavicka>` +
    `<v4:Data${attrs({ ...data })}></v4:Data>` +
    `</v4:Trzba>`
  );
}

/** Canonical (exc-c14n, InclusiveNamespaces "v4") form of <soapenv:Body>. */
function canonicalBody(bodyId: string, trzba: string): string {
  return (
    `<soapenv:Body xmlns:soapenv="${NS.soapenv}" xmlns:v4="${NS.eet}" xmlns:wsu="${NS.wsu}" wsu:Id="${bodyId}">` +
    trzba +
    `</soapenv:Body>`
  );
}

/**
 * <ds:SignedInfo> children. In canonical form namespace declarations precede
 * attributes; the document form puts them last, like the official samples.
 */
function signedInfoContent(bodyId: string, digest: string, canonical: boolean): string {
  const inclusive = (prefixes: string) =>
    canonical
      ? `<ec:InclusiveNamespaces xmlns:ec="${NS.ec}" PrefixList="${prefixes}"></ec:InclusiveNamespaces>`
      : `<ec:InclusiveNamespaces PrefixList="${prefixes}" xmlns:ec="${NS.ec}"></ec:InclusiveNamespaces>`;
  return (
    `<ds:CanonicalizationMethod Algorithm="${ALG.excC14n}">` +
    inclusive("soapenv v4") +
    `</ds:CanonicalizationMethod>` +
    `<ds:SignatureMethod Algorithm="${ALG.rsaSha256}"></ds:SignatureMethod>` +
    `<ds:Reference URI="#${bodyId}">` +
    `<ds:Transforms><ds:Transform Algorithm="${ALG.excC14n}">` +
    inclusive("v4") +
    `</ds:Transform></ds:Transforms>` +
    `<ds:DigestMethod Algorithm="${ALG.sha256}"></ds:DigestMethod>` +
    `<ds:DigestValue>${digest}</ds:DigestValue>` +
    `</ds:Reference>`
  );
}

/** Builds the complete signed SOAP envelope for one sale. */
export function buildSignedRequest(
  header: HeaderData,
  data: SaleData,
  certificate: EETCertificate,
  ids: SecurityIds = randomIds(),
): string {
  const trzba = buildTrzba(header, data);
  const digest = createHash("sha256").update(canonicalBody(ids.body, trzba), "utf8").digest("base64");
  // SignedInfo is canonicalised with InclusiveNamespaces "soapenv v4": both are in
  // scope (declared on Envelope) so they are rendered on the apex element.
  const canonicalSignedInfo = `<ds:SignedInfo xmlns:ds="${NS.ds}" xmlns:soapenv="${NS.soapenv}" xmlns:v4="${NS.eet}">${signedInfoContent(ids.body, digest, true)}</ds:SignedInfo>`;
  const signature = createSign("RSA-SHA256").update(canonicalSignedInfo, "utf8").sign(certificate.privateKey, "base64");

  return (
    `<soapenv:Envelope xmlns:soapenv="${NS.soapenv}" xmlns:v4="${NS.eet}">` +
    `<soapenv:Header>` +
    `<wsse:Security xmlns:wsse="${NS.wsse}" xmlns:wsu="${NS.wsu}">` +
    `<wsse:BinarySecurityToken EncodingType="${ALG.base64Binary}" ValueType="${ALG.x509v3}" wsu:Id="${ids.token}">${certificate.base64}</wsse:BinarySecurityToken>` +
    `<ds:Signature Id="${ids.signature}" xmlns:ds="${NS.ds}">` +
    `<ds:SignedInfo>${signedInfoContent(ids.body, digest, false)}</ds:SignedInfo>` +
    `<ds:SignatureValue>${signature}</ds:SignatureValue>` +
    `<ds:KeyInfo Id="${ids.keyInfo}">` +
    `<wsse:SecurityTokenReference wsu:Id="${ids.tokenReference}">` +
    `<wsse:Reference URI="#${ids.token}" ValueType="${ALG.x509v3}"></wsse:Reference>` +
    `</wsse:SecurityTokenReference>` +
    `</ds:KeyInfo>` +
    `</ds:Signature>` +
    `</wsse:Security>` +
    `</soapenv:Header>` +
    `<soapenv:Body wsu:Id="${ids.body}" xmlns:wsu="${NS.wsu}">${trzba}</soapenv:Body>` +
    `</soapenv:Envelope>`
  );
}
