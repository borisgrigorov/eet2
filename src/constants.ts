/** XML namespaces and algorithm identifiers used by EET 2.0 (interface v4). */
export const NS = {
  soapenv: "http://schemas.xmlsoap.org/soap/envelope/",
  eet: "http://fs.gov.cz/eet/schema/v4",
  wsse: "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd",
  wsu: "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd",
  ds: "http://www.w3.org/2000/09/xmldsig#",
  ec: "http://www.w3.org/2001/10/xml-exc-c14n#",
} as const;

export const ALG = {
  excC14n: "http://www.w3.org/2001/10/xml-exc-c14n#",
  rsaSha256: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
  sha256: "http://www.w3.org/2001/04/xmlenc#sha256",
  base64Binary:
    "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary",
  x509v3: "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-x509-token-profile-1.0#X509v3",
} as const;

/** SOAPAction header value from the WSDL. */
export const SOAP_ACTION = "http://fs.gov.cz/eet/OdeslaniTrzby";

/** Service endpoints ("Přístupové a provozní informace", v1.2). */
export const ENDPOINTS = {
  playground: "https://pg.trzbyeet.gov.cz/eet/services/EETServiceSOAP/v4",
  production: "https://trzbyeet.gov.cz/eet/services/EETServiceSOAP/v4",
} as const;

export type EnvironmentName = keyof typeof ENDPOINTS;

/** Earliest accepted sale time per environment (warning 5 is raised for older sales). */
export const MIN_SALE_DATE = {
  playground: new Date("2026-07-01T00:00:00+02:00"),
  /** Transitional production start; regular operation starts 2027-01-01. */
  production: new Date("2026-11-01T00:00:00+01:00"),
} as const;

/** Maximum size of the whole SOAP request (critical check 5). */
export const MAX_MESSAGE_BYTES = 12 * 1024;

/** Minimum response timeout ("mezní doba odezvy") required by § 19 ZoET. */
export const MIN_TIMEOUT_MS = 2000;

/** Organisation identifier (GFŘ) in the certificate that signs confirmations. */
export const GFR_ORGANIZATION_IDENTIFIER = "NTRCZ-72080043";

/** CA EET certificate API base URLs (caeetapi_jwt.yml). */
export const CA_API_URLS = {
  test: "https://ca.test.caeet.gov.cz/api",
  trial: "https://ca.zkus.caeet.gov.cz/api",
  production: "https://ca.caeet.gov.cz/api",
} as const;

/** Error codes (Chyba/@kod) — technical spec 3.5.4. */
export const ERROR_CODES: Record<number, string> = {
  [-1]: "Docasna technicka chyba zpracovani - odeslete prosim datovou zpravu pozdeji",
  0: "Datovou zpravu evidovane trzby v overovacim modu se podarilo zpracovat",
  2: "Kodovani XML neni platne",
  3: "XML zprava nevyhovela kontrole XML schematu",
  4: "Neplatny podpis SOAP zpravy",
  6: "EIC poplatnika ma chybnou strukturu",
  7: "Datova zprava je prilis velka",
  8: "Datova zprava nebyla zpracovana kvuli technicke chybe nebo chybe dat",
};

/** Warning codes (Varovani/@kod_varov) — technical spec 3.4.4. */
export const WARNING_CODES: Record<number, string> = {
  1: "EIC poplatnika v datove zprave se neshoduje s EIC v certifikatu",
  2: "Chybny format EIC poverujiciho poplatnika",
  4: "Datum a cas uskutecneni trzby je novejsi nez datum a cas prijeti zpravy",
  5: "Datum a cas uskutecneni trzby je vyrazne v minulosti",
  6: "id_jednotky neodpovida formatem pridelenemu c. evidencni jednotky",
  7: "EIC poverujiciho se shoduje s EIC poplatnika",
};
