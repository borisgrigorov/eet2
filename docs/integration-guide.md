# POS integration guide

How to wire `eetv2` into point-of-sale software, and how to fill in the message
for the situations a POS actually meets. Everything here is based on the
documents in `reference/`, mainly:

- *Formát a struktura údajů o evidované tržbě a popis datového rozhraní* v1.2
  (the technical specification);
- *Popis položek datové zprávy s příklady jejich vyplnění* v1.0 (the field guide).

Section references such as "spec 2.2.4" point to the technical specification.

---

## 1. Lifecycle of one sale

```
checkout ──► build sale ──► persist as "pending" ──► eet.send()
                                                        │
          ┌──────────────────────┬──────────────────────┼─────────────────────┐
          ▼                      ▼                      ▼                     ▼
      accepted               rejected (−1)          rejected (≠ −1)    EETTransportError
   store POK, mark done    keep pending,          alert operator,    keep pending,
   log warnings            resend later           fix config/data    resend ≤ 48 h
```

1. **Persist first.** Store the sale as *pending* (keyed by `saleIdentity()`)
   before calling `send()`. If the process crashes mid-request, the sale is
   still known and gets resent.
2. **Send at the latest when the payment is received** (§ 16 ZoET). For card
   or QR payments that is when the payment order is issued, if that comes
   first. You may register a sale *before* payment only when there is a
   concrete order. Registering "in advance" and reversing later is not allowed.
3. **Wait at least 2 seconds** for the answer (`timeoutMs`, § 19 ZoET). Pick a
   value that suits your connection: a slow mobile link may need 5–10 s.
4. **No confirmation → resend.** Resend as soon as the cause is gone, at the
   latest within **48 hours** (§ 20 ZoET). The obligation stays even after
   48 hours. See the next section.
5. **Store the POK** with the sale. If your receipts show it, print it when you
   have it. Don't hold up the customer when the sale couldn't be confirmed in
   time: complete it and let the resend queue finish the registration. Unlike
   the old EET, EET 2.0 has no offline security codes (no PKP/BKP), and the
   reference documents don't require anything to be printed.

## 2. Resending correctly

| Item | First attempt | Every resend |
|---|---|---|
| `<Data>` (all sale fields) | — | **identical** to the first attempt |
| `uuid_zpravy` | new | **new** |
| `dat_odesl` | now | now |
| `prvni_zaslani` | `true` | `false` |

`prvni_zaslani=true` marks the *first attempt*, whether or not it succeeded.
Every later attempt is `false`, including when the first attempt actually
reached the server but its confirmation was lost.

The simplest way to keep `<Data>` identical is to store the `SaleData` from the
first attempt and resend that. `EETTransportError.data`, `SendResult.data` and
`normalizeSale()` all give you one. Don't rebuild it from a `Date`:
`dat_trzby` must not move.

```ts
const data = normalizeSale(sale);                 // freeze dat_trzby etc.
await db.pending.put(saleIdentity(data), data);   // persist
try {
  const r = await eet.send(data);                 // prvni_zaslani = true
  ...
} catch (e) {
  if (!(e instanceof EETTransportError)) throw e; // unconfirmed → stays pending
}

// background job
for (const data of await db.pending.values()) {
  try {
    const r = await eet.resend(data);              // new UUID, prvni_zaslani = false
    if (r.status === "rejected" && r.retryable) continue;
    await db.pending.delete(saleIdentity(data));
  } catch (e) {
    if (!(e instanceof EETTransportError)) throw e;
  }
}
```

[examples/offline-queue.ts](../examples/offline-queue.ts) is a complete version.
EET treats repeated messages with the same `saleIdentity()` as one sale, so a
duplicate resend is harmless.

**Batching is not allowed.** A central server may forward messages from many
registers ("cloud" setups are explicitly allowed), but it has to forward each
sale right away. It must not collect them and send them in batches.

## 3. Choosing identifiers

### `id_jednotky`: registration unit

The number the tax office assigns in DIS+ (MOJE daně) after you report the unit.
Real numbers have at least two digits and end in 1, 2, 3 or 4. Anything else
triggers warning 6. A unit can be a shop (or a functional part of one), a mobile
stand, a vending machine, a vehicle (taxi, delivery), the taxpayer
themselves (e.g. a tradesman paid at the customer's home), or a website/app.
Use the unit **where the payment was received**.

Units can be reported in bulk with a CSV import in DIS+ (see
`reference/Import_evidencnich_ jednotek_popis_struk.pdf`).

### `id_pokl`: cash register

1–20 characters from `0-9 a-z A-Z . , : ; / # - _` and space. You choose it.
It must be unique **within one unit at any given time**, so two devices must not
send with the same ID simultaneously. Card and cash payments on the same device
use the same ID. A replacement device may reuse the old one's ID. A web POS used
by several staff members on their own tablets can be a single register (the
signing happens in the web application).

### `porad_cis`: receipt number

1–25 characters from the same set. Usually the receipt number. The numbers must
form a **logical series**, meaning you can tell the previous and the next one.
Gaps are allowed, e.g. when one series also covers sales that don't need
registering; you must then be able to explain the gaps. A series may run per
taxpayer, unit or register, and may restart daily, monthly or yearly (e.g.
`123/03/2027`). A refund gets its **own** number.

## 4. Filling in the sale: scenarios

All examples omit `dat_trzby`, `id_jednotky`, `id_pokl` and `porad_cis` unless
they matter. Amounts are in CZK and include VAT.

### What counts

Register the amount **actually received** in a contact payment (cash, card or
QR code in person…). Payments by bank transfer without personal contact are not
registered sales. Mixed payments (part cash, part card, part meal voucher) go in
**one** message with the total.

| Situation | `celk_trzba` |
|---|---|
| Goods 81.60 paid in cash, rounded to 82 | `82.00` |
| Goods 81.60 paid by card | `81.60` |
| 20 % discount, 2 400 → 1 920 | `1920.00` (just what was received) |
| Meal voucher 100 + card 450 | `550.00` (one message) |
| Tip kept by the business: bill 322, paid 350 | `350.00` |
| Tip that goes to staff: bill 278, paid 300 | `278.00` (registering `300.00` is tolerated) |

### Refunds and corrections ("storno", § 8 ZoET)

A refund is a **new message with a negative amount**. It has its own
`porad_cis` and `dat_trzby` = when the money was returned, and it is sent from
the unit/register where it was returned. It does **not** reference the original
sale (no UUID or POK of the original).

| Situation | Messages |
|---|---|
| Full refund of 5 450 in cash | `-5450.00` |
| Partial refund (milk 24.80, rounded down) | `-24.00` |
| Exchange with top-up: returned 5 000, new item 6 500, customer pays 1 500 | `1500.00`, or `-5000.00` + `6500.00` as two messages |
| Original paid by bank transfer, refunded in cash | nothing required (optional `-amount`) |
| Original in cash, refunded by bank transfer | nothing |
| Wrongly registered sale (no money moved) | `-amount` promptly after you notice |

### Advances and final payments

Each payment is a separate sale at its own time. An advance of 5 000 in cash,
then 3 000 by card on collection, gives `5000.00` and later `3000.00`. A payment
made by bank transfer is left out.

### Deposits ("kauce", e.g. a rental deposit)

- Taking or returning a deposit is **not** registered.
- Keeping all or part of it to cover damage **is** registered, at the time it is
  offset: e.g. `2000.00`, or `1200.00` when 800 is returned.
- Deposit 2 000 plus a further 4 000 for lost skis gives `6000.00`.
- If the deposit was paid by bank transfer, only contact top-ups count (`4000.00`).

### Returnable packaging (bottle deposits)

Included in the total. A returned bottle offsets the purchase:

| Situation | `celk_trzba` |
|---|---|
| Drinks 200 (incl. 20 deposit) + other goods 100 | `300.00` |
| Goods 500, bottles returned 100 | `400.00` |
| Goods 100, bottles returned 300 | `-200.00` |
| Only bottles returned, 300 | `-300.00` |
| Goods 100, bottles returned 100 | `0.00` is valid, but two messages (`100.00`, `-100.00`) are recommended |

### Vouchers, prepaid cards, closed-loop wallets

Two optional fields describe money that is loaded now and spent later in a
"limited network". Both are also **part of `celk_trzba`**.

| Situation | Fields |
|---|---|
| Top up a gym wallet with 1 000 | `celk_trzba: 1000, urceno_cerp_zuct: 1000` |
| Top up 1 000 and buy a drink for 50 | `celk_trzba: 1050, urceno_cerp_zuct: 1000` |
| Pay 290 from the wallet | `celk_trzba: 290, cerp_zuct: 290` |
| Mall wallet: the mall registers the top-up, the shop registers the spend | mall: `urceno_cerp_zuct`; shop (its own EIČ): `cerp_zuct` |
| Refund of 121 back onto the card | `celk_trzba: -121, cerp_zuct: -121` (or `-121` plus a separate top-up `121 / urceno 121`) |
| Gift voucher for a **specific** service (massage) | `celk_trzba: 1000` only. Redeeming it is not registered. |

Each spend from a wallet is its own message. Spends can't be summed up.

### Selling on someone else's behalf

| Situation | `eic_popl` | `eic_poverujiciho` | `povereni_vice_popl` | Unit and certificate of |
|---|---|---|---|---|
| 1. Own sale (staff included) | own | — | — | own |
| 2. Direct representation (in the principal's name, on their account) | **principal** | — | — | **principal** (who hands over the certificate) |
| 3. Indirect representation, e.g. commission sale | own | — | — | own. Registers the **whole** amount incl. margin. |
| 4. Authorisation by one taxpayer (§ 10) | own | **principal** | — | own |
| 5. Authorisation by several taxpayers (co-owners, partnership) | own | optional: one of them (recommended when you're an outside party) | `true` | own |

Never set `eic_poverujiciho` equal to `eic_popl` (warning 7). In situation 1 it
must be absent.

One message may combine your own sale with commission sales (1 + 3), or commission
sales for several principals (3 + 3). Every other combination needs **one
message per situation**.

## 5. Dates and clocks

- `dat_trzby` is when the money was received, or when the payment order was
  issued if that came first. Pass a `Date`; it is written in Czech local time
  with the right offset (`+01:00`/`+02:00`).
- Keep the POS clock synchronised (NTP). A sale more than **2 h in the future**
  triggers warning 4. One more than **2 years old**, or older than the
  environment's start date, triggers warning 5.
- `dat_odesl` is filled in automatically.

## 6. Environments and go-live checklist

**Development**
- Use `environment: "playground"` and the shared test certificates in
  `test/fixtures/` (EIČ `CZ00000019`, `CZ683555118`, `CZ8551015704`, password `aaaa1111`).
- POKs end in `-ff` and responses carry `test="true"`. Nothing is stored.
- Log `transactionId` (`X-Global-Transaction-Id`). Support (epodpora@fs.gov.cz)
  asks for it.

**Installation at a customer**
1. The taxpayer reports their registration units in DIS+ and notes the numbers.
2. The taxpayer obtains a POS certificate from CA EET in DIS+ (one per register or
   shared — their choice) and installs the `.p12` and its password.
3. Configure `id_jednotky` and `id_pokl` per device.
4. Run `eet.check(sale)` (verification mode) against production. Expect
   `status: "verified"` and no warnings.
5. Schedule certificate renewal (see [certificates.md](certificates.md)).

**Operation**
- Monitor the pending queue. Anything older than a few minutes means a
  connectivity problem; anything near 48 h needs attention.
- Alert on `rejected` with codes other than −1. They indicate configuration
  errors (wrong certificate → 4, bad EIČ → 6).
- Maintenance window: usually Thursday 20:00–06:00. Expect timeouts or −1
  then, and let the queue handle them.

## 7. Network requirements

- HTTPS with TLS ≥ 1.2. The server certificate (DigiCert EV) is verified by the
  platform. No client certificate is used for TLS.
- HTTP/1.1 `POST` with `Content-Type: text/xml; charset=utf-8` and
  `SOAPAction: "http://fs.gov.cz/eet/OdeslaniTrzby"` (done by the client).
- Production uses DNS-based load balancing: resolve the name for each new
  connection and respect the TTL. Never pin IP addresses.
- The endpoint answers CORS preflights, so browsers may call it directly.
  This package targets server-side runtimes (Node.js/Bun), where the private key
  can be protected.
- A message may not exceed 12 kB. A typical message is about 4.2 kB, and the
  client checks the limit before sending.
- Don't add WS-Addressing, Timestamp or other headers. The server may treat
  them as an attack. The client sends only the required elements.
