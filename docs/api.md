# API reference

Everything below is exported from the package root (`import { … } from "eetv2"`).

- [EETClient](#eetclient)
- [EETCertificate](#eetcertificate)
- [CaApiClient](#caapiclient)
- [Types](#types)
- [Errors](#errors)
- [Helper functions](#helper-functions)
- [Low-level building blocks](#low-level-building-blocks)
- [Constants](#constants)

---

## EETClient

```ts
new EETClient(options: EETClientOptions)
```

| Option | Type | Default | Description |
|---|---|---|---|
| `certificate` | `EETCertificate` | — (required) | POS certificate with its private key. |
| `environment` | `"playground" \| "production"` | — (required) | Picks the endpoint and the expected `test` flag. A playground certificate is refused in production. |
| `url` | `string` | per environment | Overrides the endpoint, e.g. for a forwarding proxy. |
| `timeoutMs` | `number` | `2000` | Response timeout (*mezní doba odezvy*). § 19 ZoET requires **at least 2 s**. Pick a value that suits your connection. |
| `timeZone` | `string` | `"Europe/Prague"` | IANA zone used to format `Date` values. |
| `verifySignature` | `boolean` | `true` | Verifies the signature on confirmations. Disable only for debugging. |
| `trustedIssuers` | `readonly string[]` | bundled I.CA intermediate | PEM certificates accepted as issuers of the GFŘ signing certificate. `[]` skips the issuer check (signature and GFŘ identifier are still checked). |
| `fetch` | `typeof fetch` | `globalThis.fetch` | A custom fetch (proxy agent, instrumentation, tests). |

Read-only properties: `certificate`, `environment`, `url`, `timeoutMs`, `timeZone`.

### `send(sale, header?) → Promise<SendResult>`

Validates, signs and sends one sale.

- `sale`: a `Sale`, or a `SaleData` from an earlier result or error.
- `header`: an optional `HeaderInput` (`uuid_zpravy`, `dat_odesl`, `prvni_zaslani`, `overeni`).

It **resolves** with `status: "accepted" | "verified" | "rejected"` whenever the
server answered. It **throws**:

- `EETValidationError`: invalid input, nothing sent.
- `EETCertificateError`: the certificate is not valid now.
- `EETTransportError`: no usable answer (network, timeout, HTTP/proxy error, SOAP fault).
- `EETResponseVerificationError` (a subclass of `EETTransportError`): a
  confirmation that fails the signature, signer, UUID, POK format or `test`-flag checks.

### `resend(data, header?) → Promise<SendResult>`

Same as `send(data, { ...header, prvni_zaslani: false })`. Every call generates a new UUID.

### `check(sale, header?) → Promise<SendResult>`

Same as `send(sale, { ...header, overeni: true })`. Resolves with
`status: "verified"` (code 0) when the message passes every critical check. The
sale is **not** registered.

### `buildRequest(sale, header?, ids?) → BuiltRequest`

Validates and signs without sending. Returns `{ xml, header, data }`. Use it
with your own transport, or to log exactly what will be sent. Throws if the
message exceeds 12 kB or the certificate is not valid now. `ids` fixes the
WS-Security element IDs; it's only needed for reproducible tests.

### `post(request: BuiltRequest) → Promise<SendResult>`

Sends a request built by `buildRequest()` and interprets the answer.

### `REQUEST_HEADERS`

The HTTP headers the endpoint expects, for custom transports:

```ts
{ "Content-Type": "text/xml; charset=utf-8", SOAPAction: '"http://fs.gov.cz/eet/OdeslaniTrzby"' }
```

---

## EETCertificate

```ts
EETCertificate.fromPkcs12(p12: Uint8Array | ArrayBuffer | string /* base64 */, password: string)
EETCertificate.fromPem(certificatePem: string, privateKeyPem: string)
new EETCertificate(certificate: X509Certificate | string | Uint8Array, privateKey: KeyObject | string)
```

Throws `EETCertificateError` on a wrong password, an unsupported file, a non-RSA
key, or a key that doesn't match the certificate. Legacy PKCS#12 encryption
(RC2-40 / 3DES, as used by the playground files) is supported.

| Member | Type | Description |
|---|---|---|
| `x509` | `X509Certificate` | Node's certificate object. |
| `privateKey` | `KeyObject` | The RSA private key. |
| `eic` | `string` | EIČ from the subject CN. |
| `notBefore` / `notAfter` | `Date` | Validity period. |
| `der` | `Buffer` | DER bytes. |
| `base64` | `string` | Base64 DER (the BinarySecurityToken content). |
| `thumbprintS256` | `string` | base64url SHA-256 of the DER (JOSE `x5t#S256`). |
| `isValidAt(date?)` | `boolean` | Whether the certificate is valid at that time (default now). |
| `daysUntilExpiry(now?)` | `number` | Whole days left. Negative once expired. |
| `needsRenewal(thresholdDays = 21, now?)` | `boolean` | `true` once expiry is within the threshold (CA EET recommends 2–3 weeks). |

---

## CaApiClient

Client for the CA EET API (`caeetapi_jwt.yml`). Every call is authenticated with
a JWT signed by the **current, valid** POS certificate.

```ts
new CaApiClient({
  certificate,                     // EETCertificate to renew (must be valid)
  environment?: "production" | "test" | "trial",   // default "production"
  baseUrl?: string,                // overrides environment
  tokenLifetimeSeconds?: number,   // exp − iat; default 240, max 300 (CA EET rule)
  extraClaims?: Record<string, unknown>,           // merged into the payload; iat/exp always set
  timeoutMs?: number,              // default 30000
  fetch?: typeof fetch,
})
```

| Method | HTTP | Returns |
|---|---|---|
| `renew()` | `POST /request/renew` | `reqId` |
| `status(reqId)` | `GET /request/{reqId}/status` | `CaRequestStatus` (`INPROCESS` with `pollAfterSeconds`, `ISSUED`, `DELIVERING`, `FINISHED`, `REJECTED` with `rejectedReason`) |
| `claimDownload(reqId)` | `POST /request/{reqId}/claim-download` | `{ pkcs12 (base64), password, certificate: CaCertificateInfo }` |
| `ackDownload(reqId)` | `POST /request/{reqId}/ack-download` | `void`. The CA then deletes the PKCS#12. |
| `notFinished()` | `GET /request/not-finished` | `string[]` of request IDs |
| `createToken()` | — | the bearer JWT: header `{ alg: RS256, typ: JWT, x5t#S256 }`, payload `{ iat, exp }` |
| `renewCertificate(save, { pollTimeoutMs?, onStatus? })` | all of the above | `RenewedCertificate` |

`renewCertificate()` runs the whole flow safely:

1. It reuses an unfinished request if one exists, so a crash never creates a duplicate.
2. Otherwise it submits a new request.
3. It polls according to `pollAfterSeconds` / `Retry-After`, until `pollTimeoutMs` (default 10 minutes).
4. It downloads the PKCS#12 and parses it into an `EETCertificate`.
5. It awaits your `save(renewed)` callback.
6. Only then does it acknowledge the download. If `save` throws, nothing is
   acknowledged, and calling `renewCertificate()` again claims the same
   certificate (possible for 30 days).

API errors throw `CaApiError` with `httpStatus`, `code` (from `ErrorDTO`: 1 invalid
input, 2 unauthorized, 4 not found, 5 conflict, 6 too many requests, 99 internal)
and `additionalInfo`.

---

## Types

```ts
type Amount = number | string;     // CZK; strings already in wire format
type DateInput = Date | string;    // strings already in wire format

interface Sale {
  eic_popl: string;
  eic_poverujiciho?: string;
  povereni_vice_popl?: boolean | "true" | "false";
  id_jednotky: number | string;
  id_pokl: string;
  porad_cis: string;
  dat_trzby: DateInput;
  celk_trzba: Amount;
  urceno_cerp_zuct?: Amount;
  cerp_zuct?: Amount;
}

interface SaleData { /* same fields, every value a wire-format string */ }

interface HeaderInput {
  uuid_zpravy?: string;
  dat_odesl?: DateInput;
  prvni_zaslani?: boolean;   // default true
  overeni?: boolean;
}
interface HeaderData { uuid_zpravy: string; dat_odesl: string; prvni_zaslani: "true" | "false"; overeni?: "true" | "false" }

interface EETWarning { code: number; message: string }

// Fields common to all responses
interface ResponseBase {
  uuid_zpravy?: string;
  test: boolean;                 // true = playground
  warnings: EETWarning[];
  transactionId?: string;        // X-Global-Transaction-Id: log it for support
  rawResponse: string;
}
interface AcceptedResponse extends ResponseBase { status: "accepted"; pok: string; dat_prij?: string; signatureVerified: boolean }
interface VerifiedResponse extends ResponseBase { status: "verified"; code: 0; message: string; dat_odmit?: string }
interface RejectedResponse extends ResponseBase { status: "rejected"; code: number; message: string; dat_odmit?: string; retryable: boolean }

type EETResponse = AcceptedResponse | VerifiedResponse | RejectedResponse;
type SendResult = EETResponse & { header: HeaderData; data: SaleData; rawRequest: string };
```

---

## Errors

All errors extend `EETError` (which extends `Error`).

| Class | When | Useful properties |
|---|---|---|
| `EETValidationError` | Input doesn't match the schema or limits. Nothing was sent. | `issues: string[]` |
| `EETCertificateError` | Cannot load the certificate; key mismatch; expired; playground certificate in production. | `cause` |
| `EETTransportError` | No usable answer. **The sale is unconfirmed.** | `data`, `header`, `timedOut`, `details.httpStatus`, `details.transactionId`, `details.rawResponse`, `cause` |
| `EETResponseVerificationError` | A confirmation failed verification (subclass of `EETTransportError`). | as above |
| `CaApiError` | CA EET API error. | `httpStatus`, `code`, `additionalInfo` |
| `ResponseFormatError` | Thrown by `parseResponse()` (wrapped by the client). | — |
| `SignatureVerificationError` | Thrown by `verifyResponseSignature()` (wrapped by the client). | — |

---

## Helper functions

### `normalizeSale(sale, { timeZone? }) → SaleData`

Validates every field against `EETXMLSchema.xsd` and converts it to wire format.
It throws one `EETValidationError` that lists every problem. The function is
idempotent: you can pass its output back in.

### `normalizeHeader(header?, { timeZone?, now? }) → HeaderData`

Fills in the UUID (v4) and the send time.

### `checkSale(data, { certificateEic?, now?, environment? }) → EETWarning[]`

Predicts the server's passable checks (warnings 1, 4, 5, 6, 7) locally. Useful in
a setup wizard, or to alert on bad master data before going live.

### `saleIdentity(data) → string`

The sale's unique key as EET computes it (spec chapter 4):
`eic_popl|id_jednotky|id_pokl|porad_cis|dat_trzby|celk_trzba`.
Use it as the primary key of a resend queue.

### `formatAmount(value, field?) → string`

`250` → `"250.00"`, `-0` → `"0.00"`. Rejects more than two decimals and values ≥ 100 000 000.

### `formatDateTime(date, timeZone = "Europe/Prague") → string`

`2027-01-09T04:25:28+01:00`. Handles DST and truncates milliseconds.

### `parseResponse(xml, transactionId?) → EETResponse`

Parses a response without verifying it. It reads only `Envelope/Body/Odpoved`.
It throws `ResponseFormatError` for SOAP faults, non-SOAP documents and broken XML.

### `verifyResponseSignature(xml, { trustedIssuers?, at? }) → X509Certificate`

Checks that there is exactly one signature and that it's valid over the Body
carrying `<Odpoved>`. The signer must contain `NTRCZ-72080043`, be valid at
`at`, and, if `trustedIssuers` is given, be issued by one of them. Returns the
signing certificate or throws `SignatureVerificationError`.

---

## Low-level building blocks

- `buildSignedRequest(header: HeaderData, data: SaleData, certificate, ids?) → string`:
  the complete signed envelope. The text is produced directly in exclusive-C14N
  form, so no canonicaliser is involved when signing.
- `buildTrzba(header, data) → string`: the bare `<v4:Trzba>` element.
- `PATTERNS`: the schema's regular expressions (`uuid`, `pok`, `dateTime`,
  `amount`, `eic`, `idJednotky`, `string20`, `string25`).

## Constants

| Name | Value |
|---|---|
| `ENDPOINTS` | `{ playground, production }` URLs |
| `CA_API_URLS` | `{ test, trial, production }` CA EET API base URLs |
| `SOAP_ACTION` | `"http://fs.gov.cz/eet/OdeslaniTrzby"` |
| `NS` | XML namespaces (`soapenv`, `eet`, `wsse`, `wsu`, `ds`, `ec`) |
| `MAX_MESSAGE_BYTES` | `12288` |
| `MIN_TIMEOUT_MS` | `2000` |
| `MIN_SALE_DATE` | earliest `dat_trzby` per environment |
| `ERROR_CODES`, `WARNING_CODES` | official texts by code |
| `ICA_PUBLIC_CA_RSA_06_2022`, `DEFAULT_RESPONSE_ISSUERS` | trust anchor for confirmation signatures |
| `DEFAULT_TIME_ZONE` | `"Europe/Prague"` |
