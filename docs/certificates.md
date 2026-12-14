# Certificates

Every EET message is signed with the taxpayer's **POS certificate**
(*pokladní certifikát*). This page covers getting one, loading it, keeping it
safe and renewing it. Sources: *CA EET – Postupy získání pokladního certifikátu*
v2, *Certifikační politika CA EET* v1, `caeetapi_jwt.yml`, and the
*Přístupové a provozní informace* documents.

## Certificate profile

| | Production | Playground |
|---|---|---|
| Root CA | `EETv2 NCA Root CA RSA MM/YYYY` (RSA 4096, 10 years) | `playground EETv2 NCA Root CA RSA …` |
| Issuing CA | `EETv2 NCA SubCA RSA MM/YYYY` (RSA 2048, 4 years) | `playground EETv2 NCA SubCA RSA …` |
| POS certificate | RSA 2048, SHA-256, **366 days** | same |
| Subject | `CN=<EIČ>`, `C=CZ`, optional `description` (≤ 64 chars) | `CN=CZ00000019` etc. |
| Key usage | digitalSignature, nonRepudiation (critical) | same |
| Policy OID | `1.2.203.19122063.10.1.102.x.y` | `1.2.203.19122063.10.2.102.0.1` |
| CRL | `https://ca.caeet.gov.cz/crldp/rcaeet.crl`, `…/subca_2026.crl` | none |

`EETCertificate.eic` reads the EIČ from the CN. A message whose `eic_popl`
differs from it still gets a POK, but with warning 1. The exception is a
taxpayer whose EIČ has changed: they may keep using the old certificate until
the new one is installed.

## Obtaining a certificate

1. The taxpayer signs in to **DIS+** on the MOJE daně portal
   (https://mojedane.gov.cz) and opens *Správa pokladních certifikátů EET*.
   Their registration units must be reported first.
2. They request a certificate. An optional label and a notification e-mail can
   be added.
3. CA EET **generates the key pair itself**: no CSR is involved, and nothing is
   installed in the browser or on the POS.
4. They download a **`.p12`** file and an **8-character password** (upper- and
   lowercase letters and digits). The `.p12` also contains the root and
   intermediate certificates. It is available until the download is confirmed,
   for 30 days at most.

A taxpayer may hold any number of certificates and decides how to assign them to
registers.

## Loading

```ts
import { EETCertificate } from "eetv2";

const cert = EETCertificate.fromPkcs12(readFileSync("pokladna.p12"), process.env.EET_P12_PASSWORD!);
// or from base64 (e.g. stored in a vault):
const cert2 = EETCertificate.fromPkcs12(base64String, password);
// or from PEM, if you converted it:
const cert3 = EETCertificate.fromPem(certPem, privateKeyPem);
```

CA EET issues `.p12` files in a **legacy format** (3DES; the playground files use
RC2-40) for compatibility with older POS systems. OpenSSL 3 cannot open these
without its *legacy provider*. This package parses PKCS#12 with `node-forge`, so
no OpenSSL setting is needed.

Loading checks that the file contains an RSA key and the matching certificate.
If the password is wrong, you get `EETCertificateError`.

## Storing the key safely

Protecting the certificate from misuse is the taxpayer's **legal duty**
(§ 14 ZoET). CA EET recommends, in order of preference:

1. A **secret manager or vault**. Fetch the key at start-up with limited,
   audited access. Never write an unencrypted copy to disk.
2. Converting the `.p12` once, in a trusted environment, to a more modern
   encrypted container, e.g. a PKCS#8 PEM encrypted with AES:
   ```ts
   const encryptedPem = cert.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase });
   // load later:
   new EETCertificate(certPem, createPrivateKey({ key: encryptedPem, passphrase }));
   ```
3. Keeping the original `.p12` with file permissions `0600` and the password
   stored separately.

Don't send the key outside your system and don't log it. A cloud provider may
hold keys for its customers, but the taxpayer stays responsible.

## Expiry monitoring

```ts
cert.notAfter;            // Date
cert.daysUntilExpiry();   // e.g. 17
cert.needsRenewal(21);    // true within 21 days
cert.isValidAt();         // false once expired
```

`EETClient` refuses to sign with a certificate that is not currently valid
(`EETCertificateError`). The server would reject the message anyway, with code 4.

An expired or revoked certificate **cannot be renewed**. The taxpayer then has
to request a new one in DIS+. Renew early: CA EET recommends **2–3 weeks
before expiry**.

## Automated renewal (CA EET API)

The POS can renew its own certificate before it expires. The renewal request is
authenticated by the **current, still valid** certificate. CA EET issues a
certificate with a **new key pair** (subject fields copied from the old one) and
returns it as a `.p12` with a new password.

```ts
import { CaApiClient } from "eetv2";

const ca = new CaApiClient({ certificate: current, environment: "production" });

const renewed = await ca.renewCertificate(async ({ pkcs12, password, certificate, info }) => {
  // Store BOTH atomically before returning. The download is acknowledged
  // (and deleted at the CA) only after this resolves.
  await vault.put("eet/p12", pkcs12.toString("base64"));
  await vault.put("eet/p12-password", password);
});

eet = new EETClient({ certificate: renewed.certificate, environment: "production" });
```

`renewCertificate()` is safe to run from a daily job:

- If a request is already open (`INPROCESS`, `ISSUED`, `DELIVERING`), it is
  **resumed** instead of creating a new one.
- It polls according to the server's `pollAfterSeconds` / `Retry-After`. If the
  request is still in process after `pollTimeoutMs` (default 10 min), it throws
  `CaApiError`; the next run picks it up again.
- If your `save` callback throws, the download is **not acknowledged**. Calling
  the method again claims the same certificate (possible for 30 days).
- `REJECTED` requests throw `CaApiError` with the reason.

See [examples/renew-certificate.ts](../examples/renew-certificate.ts).

### Protocol details

| Step | Call | Notes |
|---|---|---|
| 1 | `POST /request/renew` | → `201 { reqId }` |
| 2 | `GET /request/{reqId}/status` | `INPROCESS` (+ `pollAfterSeconds`, `Retry-After`) → `ISSUED` |
| 3 | `POST /request/{reqId}/claim-download` | → `{ pkcs12, password, certificate }`; state becomes `DELIVERING` |
| 4 | `POST /request/{reqId}/ack-download` | → `204`; state `FINISHED`; the CA deletes the `.p12` |
| — | `GET /request/not-finished` | open request IDs for this EIČ |

Base URLs: production `https://ca.caeet.gov.cz/api`, test
`https://ca.test.caeet.gov.cz/api`, trial `https://ca.zkus.caeet.gov.cz/api`.
CA EET does not run for the playground, so playground certificates can't be renewed.

**Authentication**: `Authorization: Bearer <JWT>` (JWS compact):

- header `{ "alg": "RS256", "typ": "JWT", "x5t#S256": base64url(SHA-256(DER(cert))) }`.
  There is no `x5c`: the CA looks the certificate up by its thumbprint.
- payload `{ "iat": <now>, "exp": <now + ≤ 300> }`. Both claims are mandatory,
  and tokens valid for more than 5 minutes are rejected. The client uses 240 s
  and creates a fresh token for every call.
- The token is signed with the certificate's private key.

**Errors** (`ErrorDTO { code, message, additionalInfo }` → `CaApiError`):
400/1 invalid input, 401/2 unauthorized (wrong or expired certificate, bad
token), 404/4 unknown request, 409/5 wrong state, 429/6 too many requests,
500/99 internal error.

## Confirmation-signing certificate (server side)

The server signs confirmations with a GFŘ certificate issued by
**I.CA Public CA/RSA 06/2022**:

- production: `CN=Spolecne technicke zarizeni spravce dane EET, O=Generální finanční ředitelství, organizationIdentifier=NTRCZ-72080043`;
- playground: `CN=NEOSTRE - playground prostredi EET`, same organisation.

`EETClient` verifies the signature, checks for `NTRCZ-72080043`, requires that
I.CA issued the certificate (the intermediate is bundled as
`ICA_PUBLIC_CA_RSA_06_2022`), and checks validity at `dat_prij`. If I.CA ever
switches to a new intermediate, pass it via `trustedIssuers`. Up-to-date I.CA
certificates are at https://www.ica.cz/korenove-certifikaty.
