import type { EETCertificate } from "./certificate.ts";
import { ENDPOINTS, MAX_MESSAGE_BYTES, SOAP_ACTION, type EnvironmentName } from "./constants.ts";
import { EETCertificateError, EETResponseVerificationError, EETTransportError, EETValidationError } from "./errors.ts";
import { normalizeHeader, normalizeSale, PATTERNS } from "./format.ts";
import { parseResponse, verifyResponseSignature } from "./response.ts";
import { buildSignedRequest, type SecurityIds } from "./soap.ts";
import { DEFAULT_RESPONSE_ISSUERS } from "./trust.ts";
import type { HeaderData, HeaderInput, Sale, SaleData, SendResult } from "./types.ts";

export interface EETClientOptions {
  /** POS certificate with private key, see {@link EETCertificate.fromPkcs12}. */
  certificate: EETCertificate;
  /** Target environment. Selects the endpoint URL and the expected `test` flag. */
  environment: EnvironmentName;
  /** Override the endpoint URL (e.g. a proxy). The environment still decides the expected `test` flag. */
  url?: string;
  /**
   * Response timeout ("mezní doba odezvy") in milliseconds. § 19 ZoET requires at
   * least 2 s; choose more on slow connections. Default 2000.
   */
  timeoutMs?: number;
  /** IANA time zone used to format `Date` values. Default "Europe/Prague". */
  timeZone?: string;
  /** Verify the signature on confirmations. Default `true`. Disable only for debugging. */
  verifySignature?: boolean;
  /**
   * PEM certificates accepted as issuers of the confirmation-signing certificate.
   * Default: the bundled I.CA Public CA/RSA 06/2022. Pass `[]` to skip the issuer check.
   */
  trustedIssuers?: readonly string[];
  /** Custom fetch implementation (testing, proxies, instrumentation). */
  fetch?: typeof fetch;
}

export interface BuiltRequest {
  /** Signed SOAP envelope, ready to POST. */
  xml: string;
  header: HeaderData;
  data: SaleData;
}

/** HTTP headers required by the EET endpoint. */
export const REQUEST_HEADERS = {
  "Content-Type": "text/xml; charset=utf-8",
  SOAPAction: `"${SOAP_ACTION}"`,
} as const;

/**
 * Sends sales to EET 2.0.
 *
 * `send()` resolves with the server's answer — `accepted` (POK issued),
 * `verified` (verification mode OK) or `rejected` (error code) — and throws
 * {@link EETTransportError} when there is no usable answer (network failure,
 * timeout, SOAP fault, unverifiable confirmation). In the latter case the sale
 * is unconfirmed and must be resent with `prvni_zaslani: false`.
 */
export class EETClient {
  readonly certificate: EETCertificate;
  readonly environment: EnvironmentName;
  readonly url: string;
  readonly timeoutMs: number;
  readonly timeZone: string | undefined;
  private readonly verify: boolean;
  private readonly trustedIssuers: readonly string[];
  private readonly fetchImpl: typeof fetch;

  constructor(options: EETClientOptions) {
    if (!options?.certificate) throw new EETCertificateError("certificate is required");
    if (options.environment !== "playground" && options.environment !== "production") {
      throw new TypeError(`environment must be "playground" or "production"`);
    }
    if (options.environment === "production" && /playground/i.test(options.certificate.x509.issuer)) {
      throw new EETCertificateError("A playground test certificate cannot be used in production");
    }
    this.certificate = options.certificate;
    this.environment = options.environment;
    this.url = options.url ?? ENDPOINTS[options.environment];
    this.timeoutMs = options.timeoutMs ?? 2000;
    this.timeZone = options.timeZone;
    this.verify = options.verifySignature ?? true;
    this.trustedIssuers = options.trustedIssuers ?? DEFAULT_RESPONSE_ISSUERS;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * Validates the sale and builds the signed SOAP request without sending it.
   * Useful for custom transports or for storing exactly what will be sent.
   */
  buildRequest(sale: Sale | SaleData, header: HeaderInput = {}, ids?: SecurityIds): BuiltRequest {
    const data = normalizeSale(sale as Sale, { timeZone: this.timeZone });
    const h = normalizeHeader(header, { timeZone: this.timeZone });
    if (!this.certificate.isValidAt(new Date())) {
      throw new EETCertificateError(
        `Certificate for ${this.certificate.eic} is not valid now (valid ${this.certificate.notBefore.toISOString()} – ${this.certificate.notAfter.toISOString()})`,
      );
    }
    const xml = buildSignedRequest(h, data, this.certificate, ids);
    const size = Buffer.byteLength(xml, "utf8");
    if (size > MAX_MESSAGE_BYTES) {
      throw new EETValidationError([`message is ${size} bytes, the limit is ${MAX_MESSAGE_BYTES}`]);
    }
    return { xml, header: h, data };
  }

  /**
   * Registers a sale. Pass `{ prvni_zaslani: false }` when resending a sale whose
   * earlier attempt failed (a new UUID is generated automatically).
   */
  async send(sale: Sale | SaleData, header: HeaderInput = {}): Promise<SendResult> {
    const req = this.buildRequest(sale, header);
    return this.post(req);
  }

  /** Resends a sale after a failed attempt: same data, new UUID, `prvni_zaslani=false`. */
  resend(data: Sale | SaleData, header: Omit<HeaderInput, "prvni_zaslani"> = {}): Promise<SendResult> {
    return this.send(data, { ...header, prvni_zaslani: false });
  }

  /**
   * Sends the sale in verification mode (`overeni=true`): the server runs all
   * checks but does not register the sale. Resolves with status `verified` when OK.
   * This does NOT fulfil the obligation to register the sale.
   */
  check(sale: Sale | SaleData, header: Omit<HeaderInput, "overeni"> = {}): Promise<SendResult> {
    return this.send(sale, { ...header, overeni: true });
  }

  /** POSTs an already built request and interprets the response. */
  async post(req: BuiltRequest): Promise<SendResult> {
    const { header, data } = req;
    const fail = (message: string, details: ConstructorParameters<typeof EETTransportError>[3] = {}) =>
      new EETTransportError(message, data, header, details);

    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: "POST",
        headers: REQUEST_HEADERS,
        body: req.xml,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const name = (e as Error)?.name;
      const timedOut = name === "TimeoutError" || name === "AbortError";
      throw fail(timedOut ? `No response within ${this.timeoutMs} ms` : `Request failed: ${(e as Error)?.message ?? e}`, {
        timedOut,
        cause: e,
      });
    }

    const transactionId = res.headers.get("x-global-transaction-id") ?? undefined;
    let body: string;
    try {
      body = await res.text();
    } catch (e) {
      const timedOut = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError";
      throw fail(`Reading the response failed: ${(e as Error)?.message ?? e}`, { timedOut, httpStatus: res.status, transactionId, cause: e });
    }

    let parsed;
    try {
      parsed = parseResponse(body, transactionId);
    } catch (e) {
      throw fail(`HTTP ${res.status}: ${(e as Error).message}`, { httpStatus: res.status, transactionId, rawResponse: body, cause: e });
    }

    const result = { ...parsed, header, data, rawRequest: req.xml } as SendResult;
    const reject = (message: string, cause?: unknown) =>
      new EETResponseVerificationError(message, data, header, { httpStatus: res.status, transactionId, rawResponse: body, cause });

    if (result.uuid_zpravy !== undefined && result.uuid_zpravy.toLowerCase() !== header.uuid_zpravy.toLowerCase()) {
      throw reject(`Response belongs to message ${result.uuid_zpravy}, expected ${header.uuid_zpravy}`);
    }

    if (result.status === "accepted") {
      if (!result.uuid_zpravy) throw reject("Confirmation does not name the message UUID");
      if (!PATTERNS.pok.test(result.pok)) throw reject(`Malformed POK "${result.pok}"`);
      const expectTest = this.environment === "playground";
      if (result.test !== expectTest) {
        throw reject(`Confirmation test flag is ${result.test} but the environment is ${this.environment}`);
      }
      if (this.verify) {
        try {
          // Certificate validity is checked at the server's receipt time; replay of an
          // older confirmation is already excluded by the UUID check above.
          const at = result.dat_prij ? new Date(result.dat_prij) : new Date();
          verifyResponseSignature(body, { trustedIssuers: [...this.trustedIssuers], at });
        } catch (e) {
          throw reject(`Confirmation signature not verified: ${(e as Error).message}`, e);
        }
        result.signatureVerified = true;
      }
    }
    return result;
  }
}
