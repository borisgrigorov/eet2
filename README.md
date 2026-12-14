# eetv2

> **NOTE:** This package was almost entirely built by AI, and the author is not a Czech tax expert. It is provided as-is, without warranty or support. Use at your own risk.

A TypeScript client for **EET 2.0**, the Czech electronic registration of sales
(*Elektronická evidence tržeb*, Act No. 180/2026 Sb., interface version **4.1**).
It is written for point-of-sale software and runs on **Node.js ≥ 20** and **Bun**.

What it does:

- **Builds and signs** the SOAP 1.1 / WS-Security message (RSA-SHA256, exclusive
  C14N, BinarySecurityToken). The output matches the official signed sample
  requests byte for byte.
- **Sends** the message to the playground or the production endpoint, with the
  response timeout (*mezní doba odezvy*) the law requires.
- **Parses and verifies** the answer: POK, warnings, error codes, and the GFŘ
  signature on confirmations (signer, chain to I.CA, UUID match, `test` flag).
- **Validates** every field against the XML schema before anything is sent, and
  predicts the server's warnings locally.
- **Loads certificates** from the `.p12` files CA EET issues, including the
  legacy-encrypted playground ones.
- **Renews certificates** automatically through the CA EET API (JWT RS256).

```ts
import { readFileSync } from "node:fs";
import { EETCertificate, EETClient } from "eetv2";

const eet = new EETClient({
  certificate: EETCertificate.fromPkcs12(readFileSync("pokladna.p12"), "heslo123"),
  environment: "production", // or "playground"
});

const r = await eet.send({
  eic_popl: "CZ00000019",
  id_jednotky: 181,
  id_pokl: "KASA-1",
  porad_cis: "2027/000123",
  dat_trzby: new Date(),
  celk_trzba: 1250.5,
});

if (r.status === "accepted") console.log("POK", r.pok);
```

---

## Contents

- [Install](#install)
- [Concepts in two minutes](#concepts-in-two-minutes)
- [Quick start on the playground](#quick-start-on-the-playground)
- [The three outcomes of `send()`](#the-three-outcomes-of-send)
- [Message fields](#message-fields)
- [Amounts and dates](#amounts-and-dates)
- [Resending after a failure (48-hour rule)](#resending-after-a-failure-48-hour-rule)
- [Verification mode](#verification-mode)
- [Warnings and error codes](#warnings-and-error-codes)
- [Environments](#environments)
- [Certificates](#certificates)
- [Security](#security)
- [Development and tests](#development-and-tests)
- [Further documentation](#further-documentation)

## Install

```sh
bun add eetv2
# or
npm install eetv2
```

Runtime dependencies: `node-forge` (reads PKCS#12), `xml-crypto` and `@xmldom/xmldom`
(check the response signature). Messages are signed with `node:crypto`.

## Concepts in two minutes

| Term | Meaning |
|---|---|
| **Evidovaná tržba** | A registered sale: a cash (or other "contact") payment that must be reported. |
| **EIČ** | *Evidenční identifikační číslo*: the taxpayer's ID for EET, e.g. `CZ00000019`. Usually the tax ID (DIČ). |
| **Evidenční jednotka** (`id_jednotky`) | A registration unit (shop, vehicle, vending machine, e-shop…), numbered by the tax office in DIS+. |
| **Pokladní zařízení** (`id_pokl`) | The cash register. You choose its ID; it must be unique within a registration unit at any given time. |
| **Pokladní certifikát** | The POS certificate (RSA 2048, valid 366 days) from CA EET. It signs every message. |
| **POK** | *Potvrzovací kód*: the 39-character confirmation code returned for a registered sale. |
| **Playground** | The test environment, for POS developers only. Its POKs end in `-ff` and are not valid. |

One sale is one message. The POS must make the first attempt **at the latest
when the payment is received**. It waits for the answer for at least 2 seconds.
If no confirmation arrives, it must resend the sale within 48 hours.

## Quick start on the playground

The playground uses three shared test certificates (EIČ `CZ00000019`,
`CZ683555118`, `CZ8551015704`, password `aaaa1111`). They're published with the
official documentation (`CAEET_Playground_2026_v1.zip`). In this repository
they're in `test/fixtures/`; they are not included in the npm package.

```ts
import { readFileSync } from "node:fs";
import { EETCertificate, EETClient } from "eetv2";

const certificate = EETCertificate.fromPkcs12(
  readFileSync("test/fixtures/CA_EET-Playground-CZ00000019.p12"),
  "aaaa1111",
);
const eet = new EETClient({ certificate, environment: "playground" });

const r = await eet.send({
  eic_popl: "CZ00000019",
  id_jednotky: 101,
  id_pokl: "KASA-1",
  porad_cis: "1",
  dat_trzby: new Date(),
  celk_trzba: 99.9,
});
console.log(r.status, r.status === "accepted" && r.pok); // accepted 8350d90e-…-ff
```

To run it: `bun examples/send-sale.ts`.

## The three outcomes of `send()`

`send()` **resolves** whenever the server gave an answer, and **throws** when it did not.

```ts
import { EETTransportError, EETValidationError } from "eetv2";

try {
  const r = await eet.send(sale);
  switch (r.status) {
    case "accepted":   // registered: store r.pok
    case "verified":   // only in verification mode (overeni=true): checks passed
    case "rejected":   // r.code / r.message; r.retryable for the temporary code -1
  }
} catch (e) {
  if (e instanceof EETValidationError) { /* bad input, nothing sent: e.issues */ }
  if (e instanceof EETTransportError)  { /* NOT confirmed: queue e.data and resend */ }
}
```

| Outcome | What it means | What the POS should do |
|---|---|---|
| `accepted` | The sale is registered. `pok` is set, and `warnings` may list data problems that did not block it. | Store the POK (and print it if your receipts show it). Log the warnings and fix the data source. |
| `rejected`, `retryable: true` (code −1) | Temporary error on the server. | Resend later with `prvni_zaslani: false`. |
| `rejected`, other codes | Critical check failed (schema, signature, EIČ, size…). | Resending the same data won't help. Fix the configuration or data. |
| `EETTransportError` | Timeout, network failure, proxy error, SOAP fault, or a confirmation that failed verification (`EETResponseVerificationError`). | Treat the sale as unconfirmed. Store `e.data` and resend within 48 h. |
| `EETValidationError` | The input doesn't match the schema. Nothing was sent. | Fix the input; `e.issues` lists every problem. |
| `EETCertificateError` | Missing, expired or mismatched certificate, or a wrong `.p12` password. | Fix the configuration or renew the certificate. |

## Message fields

Field names are exactly the XML attribute names from the specification, so they
map 1:1 to the official documentation.

| Field | Required | Type | Meaning |
|---|---|---|---|
| `eic_popl` | yes | `string` | EIČ of the taxpayer registering the sale. Must match the certificate's CN (otherwise warning 1). |
| `eic_poverujiciho` | no | `string` | EIČ of the taxpayer who authorised `eic_popl` to register sales on their behalf. |
| `povereni_vice_popl` | no | `boolean` | The sale belongs to several taxpayers (co-owners, partnerships). |
| `id_jednotky` | yes | `number \| string` | Registration unit number from DIS+ (1–999 999 999). Real numbers have ≥ 2 digits and end in 1–4. |
| `id_pokl` | yes | `string` | Cash register ID, 1–20 chars of `0-9 a-z A-Z . , : ; / # - _` and space. |
| `porad_cis` | yes | `string` | Receipt or sequence number, 1–25 chars from the same set. The series must be logical (gaps allowed). |
| `dat_trzby` | yes | `Date \| string` | When the payment was received, or when the payment order was issued (card or QR) if that came first. |
| `celk_trzba` | yes | `number \| string` | Total amount in CZK, VAT included. Negative for refunds. |
| `urceno_cerp_zuct` | no | `number \| string` | Part of the total paid to be drawn later: a closed-loop wallet top-up, or a voucher for unspecified goods. |
| `cerp_zuct` | no | `number \| string` | Part of the total that draws down such an earlier prepayment. |

Header fields (the second argument of `send()`, all optional):

| Field | Default | Meaning |
|---|---|---|
| `uuid_zpravy` | random UUID v4 | Message ID. Must be new for **every** attempt, including resends. |
| `dat_odesl` | now | Time of sending. |
| `prvni_zaslani` | `true` | `false` for every resend of the same sale. |
| `overeni` | (absent) | `true` = verification mode. |

Leave out optional fields that don't apply. Never send them empty or as zero.
See [docs/integration-guide.md](docs/integration-guide.md) for refunds, deposits,
vouchers, wallets, tips and sales on behalf of other taxpayers.

## Amounts and dates

**Amounts.** Numbers are formatted with exactly two decimals (`82` → `"82.00"`,
`-24.8` → `"-24.80"`). A number with **more than two decimals is rejected**, not
rounded: EET wants the amount actually received, so round it yourself first
(e.g. cash rounding to whole crowns). Strings must already be in wire format
(`"123.40"`). Leading zeros and `-0.00` are not allowed. The absolute value must
be below 100 000 000 CZK.

**Dates.** A `Date` is formatted in Czech local time with an explicit offset:
`+01:00` in winter and `+02:00` in summer, DST included
(`2027-01-09T16:45:36+01:00`). Milliseconds are dropped. Strings must already be
in this format. For a POS abroad, set `timeZone` in the client options.

## Resending after a failure (48-hour rule)

If no confirmation arrives within the timeout (outage, timeout, bad response),
§ 20 ZoET requires the POS to send the sale again **as soon as the cause is gone,
at the latest within 48 hours**. The resend must:

- carry the same `<Data>` (same `dat_trzby`, `porad_cis`, amount…);
- have a **new** `uuid_zpravy` and the current `dat_odesl`;
- have `prvni_zaslani=false`.

`EETTransportError.data` holds the normalised sale, and `resend()` does the rest:

```ts
try {
  return await eet.send(sale);
} catch (e) {
  if (e instanceof EETTransportError) await db.queue.insert(e.data); // persist!
  throw e;
}

// later, e.g. every minute and when the network comes back:
for (const data of await db.queue.all()) {
  const r = await eet.resend(data);
  if (r.status !== "rejected" || !r.retryable) await db.queue.remove(data);
}
```

Sending the same data twice is harmless. EET recognises a sale by
`eic_popl|id_jednotky|id_pokl|porad_cis|dat_trzby|celk_trzba` (see `saleIdentity()`).
[examples/offline-queue.ts](examples/offline-queue.ts) shows a complete, crash-safe queue.

Don't batch sales on purpose. A central server may forward messages from many
registers, but it has to forward each one right away.

## Verification mode

`eet.check(sale)` sends the message with `overeni=true`. The server runs every
check but **does not register the sale**, and answers with code 0 (status `"verified"`)
plus any warnings. Use it during installation to test the certificate, connection
and data. It does not fulfil the legal obligation to register a sale.

## Warnings and error codes

Warnings never block a sale. The POK is still issued. You can predict them
before sending with `checkSale(normalizeSale(sale), { certificateEic: cert.eic, environment })`.

| Code | Warning |
|---|---|
| 1 | `eic_popl` differs from the EIČ in the certificate |
| 2 | Invalid format of `eic_poverujiciho` |
| 4 | `dat_trzby` is more than 2 hours after receipt |
| 5 | `dat_trzby` is more than 2 years old, or earlier than the environment's start date |
| 6 | `id_jednotky` doesn't look like an assigned number (≥ 2 digits, ends in 1–4) |
| 7 | `eic_poverujiciho` equals `eic_popl` |

| Code | Error (message rejected) |
|---|---|
| −1 | Temporary technical error. Send again later (`retryable: true`). |
| 0 | Verification mode: message processed successfully (`status: "verified"`). |
| 2 | Invalid XML encoding |
| 3 | XML schema check failed |
| 4 | Invalid SOAP signature (wrong or expired certificate, or the message was altered) |
| 6 | Invalid EIČ structure |
| 7 | Message too large (> 12 kB) |
| 8 | Technical or data error |

The constants `ERROR_CODES` and `WARNING_CODES` hold the official texts.

## Environments

| | Playground | Production |
|---|---|---|
| URL | `https://pg.trzbyeet.gov.cz/eet/services/EETServiceSOAP/v4` | `https://trzbyeet.gov.cz/eet/services/EETServiceSOAP/v4` |
| Certificates | shared test certificates (`test/fixtures`) | your own, from CA EET via DIS+ |
| POK | ends in `-ff`, `test="true"`, not valid | valid |
| Earliest `dat_trzby` | 2026-07-01 | 2026-11-01 (transitional), regular from 2027-01-01 |

Both run 24×7. Maintenance is usually Thursday 20:00–06:00. The client refuses
to use a playground certificate in production. It also rejects a confirmation
whose `test` flag doesn't match the environment.

The production endpoint uses DNS load balancing. `fetch` resolves DNS for each
new connection, so leave it at that and never hard-code IP addresses.

## Certificates

```ts
EETCertificate.fromPkcs12(bytesOrBase64, password); // .p12 / .pfx from CA EET
EETCertificate.fromPem(certPem, keyPem);           // if you converted it yourself

cert.eic;                // "CZ00000019" (subject CN)
cert.notAfter;           // Date
cert.needsRenewal(21);   // true within 21 days of expiry
```

POS certificates are valid for 366 days and can be renewed automatically before
they expire:

```ts
import { CaApiClient } from "eetv2";

const ca = new CaApiClient({ certificate: current, environment: "production" });
await ca.renewCertificate(async ({ pkcs12, password, certificate }) => {
  await saveSecurely(pkcs12, password); // runs BEFORE the download is acknowledged
});
```

See [docs/certificates.md](docs/certificates.md).

## Security

- **Response signatures are verified by default.** A confirmation must carry a
  valid RSA-SHA256 signature over the SOAP Body. The signer must be GFŘ
  (`organizationIdentifier=NTRCZ-72080043`), issued by the bundled
  *I.CA Public CA/RSA 06/2022* and valid at `dat_prij`. The response must also
  name your message's UUID. Data is read only from the signed Body, so content
  injected elsewhere is ignored.
- **TLS** is verified by the platform (`fetch`), as the specification requires.
  No client certificate is used for TLS.
- **Private keys** stay in memory as `KeyObject`s and are never logged. The
  CA EET download (PKCS#12 + password) is sensitive: store it encrypted, and don't
  cache or log it.
- Error responses are unsigned by design. A forged rejection can only make the
  POS treat a sale as unconfirmed and resend it, which is harmless.

## Development and tests

```sh
bun install
bun test               # unit tests (offline)
bun run test:live      # also hits the playground (EET_LIVE=1)
bun run typecheck
bun run build          # emits dist/ (ESM + .d.ts)
```

The suite includes:

- byte-for-byte reproduction of the three official signed sample requests;
- independent signature verification with xml-crypto;
- parsing of real playground responses (confirmation, verification mode, error 4);
- signature-wrapping and forgery cases;
- DST edge cases for dates and the specification's amount examples;
- a mocked CA EET renewal flow.

The live suite registers sales, resends, runs verification mode, and triggers
warnings 1, 6 and 7 on the real playground.

## Further documentation

- [docs/api.md](docs/api.md): complete API reference
- [docs/integration-guide.md](docs/integration-guide.md): POS integration and
  how to fill in the fields for refunds, deposits, vouchers, wallets, tips and
  representation
- [docs/certificates.md](docs/certificates.md): obtaining, storing and renewing
  certificates; the CA EET API
- `reference/`: the official specification documents this package is based on

## Limitations

- Node.js/Bun only. Signing uses `node:crypto`. The service supports CORS for
  browsers, but keeping a POS private key in a browser is rarely a good idea.
- The EIČ checksum ("integrity check") is not published, so only the format is checked locally.
- The certificate renewal flow was tested against a mock: the CA EET API has no
  playground.
