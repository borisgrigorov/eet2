/**
 * Automated POS certificate renewal through the CA EET API.
 * Run it daily; it only acts when the certificate expires within 21 days.
 *
 *   EET_P12=./cert.p12 EET_P12_PASSWORD=... bun examples/renew-certificate.ts
 *
 * Note: CA EET does not run for the playground; use real production certificates.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { CaApiClient, EETCertificate } from "../src/index.ts";

const path = process.env.EET_P12!;
const password = process.env.EET_P12_PASSWORD!;
const current = EETCertificate.fromPkcs12(readFileSync(path), password);

if (!current.needsRenewal(21)) {
  console.log(`${current.eic}: ${current.daysUntilExpiry()} days left, nothing to do`);
  process.exit(0);
}

const ca = new CaApiClient({ certificate: current, environment: "production" });
const renewed = await ca.renewCertificate(
  async ({ pkcs12, password: newPassword, certificate }) => {
    // Persist atomically BEFORE the download is acknowledged.
    writeFileSync(`${path}.new`, pkcs12, { mode: 0o600 });
    writeFileSync(`${path}.new.password`, newPassword, { mode: 0o600 });
    renameSync(`${path}.new`, path);
    renameSync(`${path}.new.password`, `${path}.password`);
    console.log(`saved new certificate valid until ${certificate.notAfter.toISOString()}`);
  },
  { onStatus: (s) => console.log("request", s.reqId, s.state) },
);
console.log("renewed:", renewed.info.sn);
