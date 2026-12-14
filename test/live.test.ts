/**
 * Live tests against the EET playground. Skipped unless EET_LIVE=1:
 *   EET_LIVE=1 bun test test/live.test.ts
 * Uses the shared public playground test certificates; POKs end in "-ff" and are not valid.
 */
import { describe, expect, test } from "bun:test";
import { EETClient } from "../src/index.ts";
import { playgroundCert } from "./helpers.ts";

const live = process.env.EET_LIVE === "1";

describe.skipIf(!live)("playground (live)", () => {
  const client = new EETClient({ certificate: playgroundCert("CZ00000019"), environment: "playground", timeoutMs: 10_000 });
  const sale = () => ({
    eic_popl: "CZ00000019",
    id_jednotky: 101,
    id_pokl: "TEST-1",
    porad_cis: `T/${Date.now()}`,
    dat_trzby: new Date(),
    celk_trzba: 123.4,
  });

  test("registers a sale and verifies the signed confirmation", async () => {
    const r = await client.send(sale());
    console.log("accepted:", r.status === "accepted" && r.pok, "tx:", r.transactionId);
    expect(r.status).toBe("accepted");
    if (r.status !== "accepted") return;
    expect(r.pok).toMatch(/-ff$/);
    expect(r.test).toBe(true);
    expect(r.signatureVerified).toBe(true);
    expect(r.uuid_zpravy).toBe(r.header.uuid_zpravy);
    expect(r.warnings).toEqual([]);
  });

  test("resends a sale (prvni_zaslani=false)", async () => {
    const first = await client.send(sale());
    const again = await client.resend(first.data);
    expect(again.status).toBe("accepted");
  });

  test("verification mode returns code 0", async () => {
    const r = await client.check(sale());
    expect(r).toMatchObject({ status: "verified", code: 0, test: true });
  });

  test("reports passable-check warnings", async () => {
    const r = await client.send({ ...sale(), eic_popl: "CZ683555118", id_jednotky: 5, eic_poverujiciho: "CZ683555118" });
    console.log("warnings:", r.warnings);
    expect(r.status).toBe("accepted");
    expect(r.warnings.map((w) => w.code).sort()).toEqual([1, 6, 7]);
  });

  test("a negative amount (refund) is accepted", async () => {
    const r = await client.send({ ...sale(), celk_trzba: -24 });
    expect(r.status).toBe("accepted");
  });
});
