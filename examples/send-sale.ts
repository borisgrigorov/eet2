/**
 * Registers one sale on the EET playground with a shared test certificate.
 *
 *   bun examples/send-sale.ts
 */
import { readFileSync } from "node:fs";
import { EETCertificate, EETClient, EETTransportError } from "../src/index.ts";

const certificate = EETCertificate.fromPkcs12(
  readFileSync(new URL("../test/fixtures/CA_EET-Playground-CZ00000019.p12", import.meta.url)),
  "aaaa1111",
);

const eet = new EETClient({ certificate, environment: "playground", timeoutMs: 5000 });

try {
  const result = await eet.send({
    eic_popl: "CZ00000019",
    id_jednotky: 101, // registration unit number from DIS+
    id_pokl: "KASA-1", // your cash register id
    porad_cis: "2027/000123", // receipt number
    dat_trzby: new Date(), // when the payment was received
    celk_trzba: 1250.5, // CZK, at most two decimals
  });

  switch (result.status) {
    case "accepted":
      console.log("POK:", result.pok); // store it with the sale
      for (const w of result.warnings) console.warn(`warning ${w.code}: ${w.message}`);
      break;
    case "rejected":
      console.error(`rejected ${result.code}: ${result.message}`);
      break;
    case "verified":
      console.log("verification mode OK");
      break;
  }
} catch (e) {
  if (e instanceof EETTransportError) {
    // Unconfirmed: store e.data and resend later with eet.resend(e.data).
    console.error("not confirmed, queue for resend:", e.message, e.data);
  } else {
    throw e;
  }
}
