import { createHash, createPrivateKey, X509Certificate, type KeyObject } from "node:crypto";
import forge from "node-forge";
import { EETCertificateError } from "./errors.ts";

/**
 * A POS certificate ("pokladní certifikát") with its private key, used to sign
 * EET messages and CA EET API requests.
 */
export class EETCertificate {
  /** The X.509 certificate. */
  readonly x509: X509Certificate;
  /** The RSA private key. */
  readonly privateKey: KeyObject;

  constructor(certificate: X509Certificate | string | Uint8Array, privateKey: KeyObject | string) {
    try {
      this.x509 = certificate instanceof X509Certificate ? certificate : new X509Certificate(certificate as string | Buffer);
      this.privateKey = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
    } catch (e) {
      throw new EETCertificateError(`Cannot load certificate or key: ${(e as Error).message}`, { cause: e });
    }
    if (this.privateKey.asymmetricKeyType !== "rsa") {
      throw new EETCertificateError(`EET requires an RSA key, got ${this.privateKey.asymmetricKeyType}`);
    }
    if (!this.x509.checkPrivateKey(this.privateKey)) {
      throw new EETCertificateError("The private key does not belong to the certificate");
    }
  }

  /**
   * Loads a PKCS#12 (.p12/.pfx) file as issued by CA EET (playground files use
   * legacy RC2-40 encryption, which is why node-forge is used instead of OpenSSL).
   */
  static fromPkcs12(p12: Uint8Array | ArrayBuffer | string, password: string): EETCertificate {
    let keyPem: string | undefined;
    let certPem: string | undefined;
    try {
      const bytes =
        typeof p12 === "string" ? Buffer.from(p12, "base64") : Buffer.from(p12 instanceof ArrayBuffer ? new Uint8Array(p12) : p12);
      const asn1 = forge.asn1.fromDer(forge.util.createBuffer(bytes.toString("binary")));
      const pkcs12 = forge.pkcs12.pkcs12FromAsn1(asn1, password);
      const keyBags = [
        ...(pkcs12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag! })[forge.pki.oids.pkcs8ShroudedKeyBag!] ?? []),
        ...(pkcs12.getBags({ bagType: forge.pki.oids.keyBag! })[forge.pki.oids.keyBag!] ?? []),
      ];
      const certBags = pkcs12.getBags({ bagType: forge.pki.oids.certBag! })[forge.pki.oids.certBag!] ?? [];
      const key = keyBags.find((b) => b.key)?.key;
      if (!key) throw new Error("no private key in the PKCS#12 file");
      keyPem = forge.pki.privateKeyToPem(key);
      const publicKey = forge.pki.setRsaPublicKey((key as forge.pki.rsa.PrivateKey).n, (key as forge.pki.rsa.PrivateKey).e);
      const fp = (k: forge.pki.PublicKey) => forge.pki.getPublicKeyFingerprint(k, { encoding: "hex" });
      const own = certBags.find((b) => b.cert && fp(b.cert.publicKey) === fp(publicKey))?.cert;
      if (!own) throw new Error("no certificate matching the private key in the PKCS#12 file");
      certPem = forge.pki.certificateToPem(own);
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      const hint = /mac|password|invalid/i.test(msg) ? " (wrong password?)" : "";
      throw new EETCertificateError(`Cannot read PKCS#12: ${msg}${hint}`, { cause: e });
    }
    return new EETCertificate(certPem, keyPem);
  }

  /** Loads a certificate and an unencrypted private key from PEM strings. */
  static fromPem(certificatePem: string, privateKeyPem: string): EETCertificate {
    return new EETCertificate(certificatePem, privateKeyPem);
  }

  /** EIČ from the certificate subject CN (e.g. "CZ00000019"). */
  get eic(): string {
    const cn = /(?:^|\n)CN=([^\n]+)/.exec(this.x509.subject)?.[1];
    return cn?.trim() ?? "";
  }

  get notBefore(): Date {
    return new Date(this.x509.validFrom);
  }

  get notAfter(): Date {
    return new Date(this.x509.validTo);
  }

  /** DER bytes of the certificate. */
  get der(): Buffer {
    return this.x509.raw;
  }

  /** Base64 DER (the content of wsse:BinarySecurityToken). */
  get base64(): string {
    return this.x509.raw.toString("base64");
  }

  /** `true` if the certificate is valid at the given time. */
  isValidAt(when: Date = new Date()): boolean {
    return when >= this.notBefore && when <= this.notAfter;
  }

  /** Whole days until the certificate expires (negative when already expired). */
  daysUntilExpiry(now: Date = new Date()): number {
    return Math.floor((this.notAfter.getTime() - now.getTime()) / 86_400_000);
  }

  /**
   * `true` when the certificate should be renewed now. CA EET recommends renewing
   * 2–3 weeks before expiry; renewal is impossible once it has expired or been revoked.
   */
  needsRenewal(thresholdDays = 21, now: Date = new Date()): boolean {
    return this.daysUntilExpiry(now) <= thresholdDays;
  }

  /** base64url(SHA-256(DER)) — the JOSE `x5t#S256` thumbprint used by the CA EET API. */
  get thumbprintS256(): string {
    return createHash("sha256").update(this.x509.raw).digest("base64url");
  }
}
