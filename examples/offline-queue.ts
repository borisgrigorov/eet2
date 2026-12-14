/**
 * Minimal durable resend queue (§ 20 ZoET): when a sale cannot be confirmed in
 * time, keep it and resend it as soon as the connection is back — at the latest
 * within 48 hours — with `prvni_zaslani=false`.
 *
 * This example persists to a JSON file; a real POS would use its own database
 * and write the pending entry *before* calling send() so that a crash cannot lose it.
 *
 *   bun examples/offline-queue.ts
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  EETCertificate,
  EETClient,
  EETTransportError,
  normalizeSale,
  saleIdentity,
  type Sale,
  type SaleData,
} from "../src/index.ts";

interface Pending {
  data: SaleData;
  attempts: number;
  /** Has any attempt been made yet (decides prvni_zaslani). */
  attempted: boolean;
}

class Queue {
  constructor(private file: string) {}
  load(): Record<string, Pending> {
    return existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
  }
  save(q: Record<string, Pending>) {
    writeFileSync(this.file, JSON.stringify(q, null, 2));
  }
}

const eet = new EETClient({
  certificate: EETCertificate.fromPkcs12(
    readFileSync(new URL("../test/fixtures/CA_EET-Playground-CZ00000019.p12", import.meta.url)),
    "aaaa1111",
  ),
  environment: "playground",
});
const queue = new Queue("/tmp/eet-queue.json");

/** Called at checkout. Returns the POK, or null when the sale is queued. */
async function register(sale: Sale): Promise<string | null> {
  const data = normalizeSale(sale); // fixes dat_trzby etc. once, so resends are identical
  const key = saleIdentity(data);
  const q = queue.load();
  q[key] = { data, attempts: 0, attempted: false };
  queue.save(q); // persist first
  return attempt(key);
}

async function attempt(key: string): Promise<string | null> {
  const q = queue.load();
  const item = q[key]!;
  try {
    const r = await eet.send(item.data, { prvni_zaslani: !item.attempted });
    item.attempted = true;
    if (r.status === "rejected" && r.retryable) {
      // Code -1: temporary server problem, keep it queued.
      item.attempts++;
      queue.save(q);
      return null;
    }
    delete q[key];
    queue.save(q);
    if (r.status === "accepted") return r.pok;
    // Rejected (e.g. code 3/4/6/7): resending the same data will not help. Alert and fix.
    console.error(`EET rejected ${key}: ${r.code} ${r.message}`);
    return null;
  } catch (e) {
    if (!(e instanceof EETTransportError)) throw e;
    item.attempted = true; // the first attempt happened, even though it failed
    item.attempts++;
    queue.save(q);
    console.warn(`queued ${key} (${e.timedOut ? "timeout" : e.message})`);
    return null;
  }
}

/** Run periodically (e.g. every minute) and on reconnect. */
async function flush() {
  for (const key of Object.keys(queue.load())) await attempt(key);
}

const pok = await register({
  eic_popl: "CZ00000019",
  id_jednotky: 101,
  id_pokl: "KASA-1",
  porad_cis: `Q/${Date.now()}`,
  dat_trzby: new Date(),
  celk_trzba: 49,
});
console.log("POK:", pok ?? "(queued: will be resent automatically)");
await flush();
