import type { HeaderData, SaleData } from "./types.ts";

/** Base class of all errors thrown by this package. */
export class EETError extends Error {
  override name = "EETError";
}

/** Input data does not satisfy the XML schema / specification. Nothing was sent. */
export class EETValidationError extends EETError {
  override name = "EETValidationError";
  constructor(public readonly issues: string[]) {
    super(`Invalid EET data: ${issues.join("; ")}`);
  }
}

/** Problem with the certificate or private key (wrong password, unsupported file, ...). */
export class EETCertificateError extends EETError {
  override name = "EETCertificateError";
}

/**
 * The message may or may not have reached the server: network failure, timeout,
 * unexpected HTTP status or an unparseable response.
 *
 * The sale is NOT confirmed. Per § 20 ZoET the POS must send it again as soon as
 * the cause is gone (at the latest within 48 hours) with `prvni_zaslani: false`
 * and a new UUID. `data` holds the normalised sale to store for that resend.
 */
export class EETTransportError extends EETError {
  override name = "EETTransportError";
  constructor(
    message: string,
    public readonly data: SaleData,
    public readonly header: HeaderData,
    public readonly details: {
      timedOut?: boolean;
      httpStatus?: number;
      transactionId?: string;
      rawResponse?: string;
      cause?: unknown;
    } = {},
  ) {
    super(message, { cause: details.cause });
  }
  get timedOut(): boolean {
    return this.details.timedOut === true;
  }
}

/**
 * A confirmation arrived but its signature (or the signer, UUID or environment flag)
 * could not be verified. Treat the sale as unconfirmed and resend it.
 */
export class EETResponseVerificationError extends EETTransportError {
  override name = "EETResponseVerificationError";
}
