/**
 * Field names deliberately match the XML attribute names from the EET 2.0
 * specification (EETXMLSchema.xsd v4.1) so that the code maps 1:1 to the
 * official documentation.
 */

/** An amount in CZK. Strings must already be in the wire format ("123.40"). */
export type Amount = number | string;

/** A point in time. Strings must already be in the wire format ("2027-01-09T16:45:36+01:00"). */
export type DateInput = Date | string;

/** The sale ("e-tržba", XML element <Data>) as supplied by the caller. */
export interface Sale {
  /** EIČ of the taxpayer registering the sale, e.g. "CZ00000019". Must match the certificate. */
  eic_popl: string;
  /** EIČ of the taxpayer who authorised `eic_popl` to register sales on their behalf. */
  eic_poverujiciho?: string;
  /** True when the sale is registered on behalf of several taxpayers. */
  povereni_vice_popl?: boolean | "true" | "false";
  /** Registration unit number ("evidenční jednotka") assigned in DIS+ (1–999999999). */
  id_jednotky: number | string;
  /** Cash register identifier, 1–20 chars of [0-9a-zA-Z.,:;/#-_ ]. */
  id_pokl: string;
  /** Receipt / sequence number, 1–25 chars of [0-9a-zA-Z.,:;/#-_ ]. */
  porad_cis: string;
  /** When the sale happened (payment received or payment order issued). */
  dat_trzby: DateInput;
  /** Total amount of the sale in CZK (may be negative for refunds). */
  celk_trzba: Amount;
  /** Part of the total paid in order to be drawn later (top-up of a closed-loop wallet/voucher). */
  urceno_cerp_zuct?: Amount;
  /** Part of the total that is a drawdown of an earlier prepayment. */
  cerp_zuct?: Amount;
}

/** A sale normalised to wire format; every value is exactly what goes into the XML. */
export interface SaleData {
  eic_popl: string;
  eic_poverujiciho?: string;
  povereni_vice_popl?: "true" | "false";
  id_jednotky: string;
  id_pokl: string;
  porad_cis: string;
  dat_trzby: string;
  celk_trzba: string;
  urceno_cerp_zuct?: string;
  cerp_zuct?: string;
}

/** Message header (XML element <Hlavicka>) as supplied by the caller. Everything is optional. */
export interface HeaderInput {
  /** Message UUID. Generated (v4) when omitted. Must be new for every attempt, including resends. */
  uuid_zpravy?: string;
  /** Time the message is sent. Defaults to now. */
  dat_odesl?: DateInput;
  /** `true` for the first attempt to send this sale, `false` for every resend. Default `true`. */
  prvni_zaslani?: boolean;
  /** Verification mode: the server checks the message but does not register the sale. */
  overeni?: boolean;
}

export interface HeaderData {
  uuid_zpravy: string;
  dat_odesl: string;
  prvni_zaslani: "true" | "false";
  overeni?: "true" | "false";
}

/** A warning (Varovani) returned by the server for a passable check that failed. */
export interface EETWarning {
  code: number;
  message: string;
}

interface ResponseBase {
  /** UUID of the request this response belongs to (from the response header when present). */
  uuid_zpravy?: string;
  /** `true` when the response came from the non-production (playground) environment. */
  test: boolean;
  warnings: EETWarning[];
  /** Value of the X-Global-Transaction-Id HTTP header; log it for support requests. */
  transactionId?: string;
  /** The raw response body. */
  rawResponse: string;
}

/** The sale was registered (production) or accepted for testing (playground). */
export interface AcceptedResponse extends ResponseBase {
  status: "accepted";
  /** Confirmation code (POK), 39 chars. Ends with "-ff" on the playground (not a valid POK). */
  pok: string;
  /** Time the server received the message (dat_prij). */
  dat_prij?: string;
  /** Whether the response XML signature was verified. */
  signatureVerified: boolean;
}

/** Verification-mode message (overeni=true) passed all critical checks (error code 0). */
export interface VerifiedResponse extends ResponseBase {
  status: "verified";
  code: 0;
  message: string;
  dat_odmit?: string;
}

/** The server rejected the message (non-zero error code). */
export interface RejectedResponse extends ResponseBase {
  status: "rejected";
  code: number;
  message: string;
  dat_odmit?: string;
  /** True for temporary server-side errors (code -1): send the message again later. */
  retryable: boolean;
}

export type EETResponse = AcceptedResponse | VerifiedResponse | RejectedResponse;

/** Result of {@link EETClient.send}: the parsed response plus what was sent. */
export type SendResult = EETResponse & {
  /** The normalised header that was sent. */
  header: HeaderData;
  /** The normalised sale that was sent; store it to resend after a failure. */
  data: SaleData;
  /** The signed SOAP request exactly as it was sent. */
  rawRequest: string;
};
