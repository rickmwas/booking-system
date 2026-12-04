export interface StkPushResponse {
  MerchantRequestID?: string;
  CheckoutRequestID?: string;
  ResponseCode?: string;
  ResponseDescription?: string;
  CustomerMessage?: string;
}

export interface StkQueryResponse {
  ResponseCode?: string;
  ResponseDescription?: string;
  MerchantRequestID?: string;
  CheckoutRequestID?: string;
  ResultCode?: string | number;
  ResultDesc?: string;
}

export interface ParsedStkCallback {
  merchantRequestId: string | null;
  checkoutRequestId: string;
  resultCode: number;
  resultDesc: string;
  amount: number | null;
  mpesaReceiptNumber: string | null;
  phoneNumber: string | null;
  transactionDate: string | null;
}

export class DarajaError extends Error {
  readonly httpStatus?: number;
  readonly errorCode?: string;

  constructor(message: string, httpStatus?: number, errorCode?: string) {
    super(message);
    this.name = "DarajaError";
    this.httpStatus = httpStatus;
    this.errorCode = errorCode;
  }
}

const REQUEST_TIMEOUT_MS = 10_000;

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

let cachedToken: CachedToken | null = null;

export function clearDarajaTokenCache(): void {
  cachedToken = null;
}

function getBaseUrl(): string {
  return (process.env.DARAJA_BASE_URL ?? "https://sandbox.safaricom.co.ke").replace(
    /\/+$/,
    "",
  );
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new DarajaError(`${name} is not configured.`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function fetchJson(
  url: string,
  init: RequestInit,
): Promise<unknown> {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  let payload: unknown = null;
  try {
    payload = (await response.json()) as unknown;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const errorCode =
      isRecord(payload) && typeof payload.errorCode === "string"
        ? payload.errorCode
        : undefined;
    const errorMessage =
      isRecord(payload) && typeof payload.errorMessage === "string"
        ? payload.errorMessage
        : isRecord(payload) && typeof payload.ResultDesc === "string"
          ? payload.ResultDesc
          : `Daraja request failed with HTTP ${response.status}.`;
    throw new DarajaError(errorMessage, response.status, errorCode);
  }

  return payload;
}

export async function getToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAtMs) {
    return cachedToken.token;
  }

  const credentials = Buffer.from(
    `${requiredEnv("CONSUMER_KEY")}:${requiredEnv("CONSUMER_SECRET")}`,
  ).toString("base64");

  const response = await fetchJson(
    `${getBaseUrl()}/oauth/v1/generate?grant_type=client_credentials`,
    {
      headers: { Authorization: `Basic ${credentials}` },
    },
  );

  if (!isRecord(response) || typeof response.access_token !== "string") {
    throw new DarajaError("Daraja returned an invalid access token response.");
  }

  const expiresInSec = Number(response.expires_in ?? 3599);
  const ttlMs = Math.max(30, (Number.isFinite(expiresInSec) ? expiresInSec : 3599) - 60) * 1000;
  cachedToken = {
    token: response.access_token,
    expiresAtMs: Date.now() + ttlMs,
  };

  return cachedToken.token;
}

export function getNairobiTimestamp(date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts.map(({ type, value }) => [type, value]),
  );

  return `${values.year}${values.month}${values.day}${values.hour}${values.minute}${values.second}`;
}

export function buildCallbackUrl(): string {
  const baseCallback = requiredEnv("CALLBACK_URL");
  const secret = process.env.CALLBACK_SECRET;
  if (!secret) return baseCallback;

  const url = new URL(baseCallback);
  if (!url.searchParams.has("token")) {
    url.searchParams.set("token", secret);
  }
  return url.toString();
}

export async function stkPush(
  phone: string,
  amount: number,
  accountRef: string,
): Promise<StkPushResponse> {
  if (!Number.isInteger(amount) || amount < 1) {
    throw new DarajaError("STK Push amount must be a positive integer in KES.");
  }

  const shortcode = requiredEnv("BUSINESS_SHORTCODE");
  const partyB = process.env.PARTY_B?.trim() || shortcode;
  const transactionType =
    process.env.TRANSACTION_TYPE?.trim() ||
    (partyB !== shortcode ? "CustomerBuyGoodsOnline" : "CustomerPayBillOnline");
  const passkey = requiredEnv("PASSKEY");
  const callbackUrl = buildCallbackUrl();
  const timestamp = getNairobiTimestamp();
  const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString(
    "base64",
  );
  const token = await getToken();

  const result = await fetchJson(
    `${getBaseUrl()}/mpesa/stkpush/v1/processrequest`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        BusinessShortCode: shortcode,
        Password: password,
        Timestamp: timestamp,
        TransactionType: transactionType,
        Amount: amount,
        PartyA: phone,
        PartyB: partyB,
        PhoneNumber: phone,
        CallBackURL: callbackUrl,
        AccountReference: accountRef.slice(0, 12),
        TransactionDesc: "Hostel room booking",
      }),
    },
  );

  if (!isRecord(result)) {
    throw new DarajaError("Daraja returned an invalid STK Push response.");
  }

  return result as StkPushResponse;
}

export async function stkPushQuery(
  checkoutRequestId: string,
): Promise<StkQueryResponse> {
  const shortcode = requiredEnv("BUSINESS_SHORTCODE");
  const passkey = requiredEnv("PASSKEY");
  const timestamp = getNairobiTimestamp();
  const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString(
    "base64",
  );
  const token = await getToken();

  const result = await fetchJson(
    `${getBaseUrl()}/mpesa/stkpushquery/v1/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        BusinessShortCode: shortcode,
        Password: password,
        Timestamp: timestamp,
        CheckoutRequestID: checkoutRequestId,
      }),
    },
  );

  if (!isRecord(result)) {
    throw new DarajaError("Daraja returned an invalid STK Query response.");
  }

  return result as StkQueryResponse;
}

export function parseStkCallback(payload: unknown): ParsedStkCallback | null {
  if (!isRecord(payload) || !isRecord(payload.Body) || !isRecord(payload.Body.stkCallback)) {
    return null;
  }

  const cb = payload.Body.stkCallback;
  const checkoutRequestId =
    typeof cb.CheckoutRequestID === "string" ? cb.CheckoutRequestID.trim() : "";
  const resultCode = Number(cb.ResultCode);

  if (!checkoutRequestId || !Number.isInteger(resultCode)) {
    return null;
  }

  const merchantRequestId =
    typeof cb.MerchantRequestID === "string" ? cb.MerchantRequestID : null;
  const resultDesc =
    typeof cb.ResultDesc === "string" ? cb.ResultDesc : "";

  let amount: number | null = null;
  let mpesaReceiptNumber: string | null = null;
  let phoneNumber: string | null = null;
  let transactionDate: string | null = null;

  const metadata = isRecord(cb.CallbackMetadata) ? cb.CallbackMetadata.Item : undefined;
  if (Array.isArray(metadata)) {
    for (const item of metadata) {
      if (!isRecord(item) || typeof item.Name !== "string") continue;
      const val = item.Value;
      switch (item.Name) {
        case "Amount": {
          const parsed = Number(val);
          if (Number.isFinite(parsed)) amount = Math.round(parsed);
          break;
        }
        case "MpesaReceiptNumber":
          if (typeof val === "string" || typeof val === "number") {
            mpesaReceiptNumber = String(val).trim();
          }
          break;
        case "PhoneNumber":
          if (typeof val === "string" || typeof val === "number") {
            phoneNumber = String(val).trim();
          }
          break;
        case "TransactionDate":
          if (typeof val === "string" || typeof val === "number") {
            transactionDate = String(val).trim();
          }
          break;
      }
    }
  }

  return {
    merchantRequestId,
    checkoutRequestId,
    resultCode,
    resultDesc,
    amount,
    mpesaReceiptNumber,
    phoneNumber,
    transactionDate,
  };
}

export interface DarajaOutcomeClassification {
  paymentStatus: "succeeded" | "cancelled" | "failed" | "unknown";
  bookingStatus: "confirmed" | "cancelled" | "failed" | "awaiting_payment";
  userMessage: string;
}

export function classifyDarajaResultCode(
  resultCode: number,
  resultDesc = "",
): DarajaOutcomeClassification {
  if (resultCode === 0) {
    return {
      paymentStatus: "succeeded",
      bookingStatus: "confirmed",
      userMessage: "M-Pesa payment confirmed.",
    };
  }
  if (resultCode === 1032) {
    return {
      paymentStatus: "cancelled",
      bookingStatus: "cancelled",
      userMessage: "You cancelled the M-Pesa prompt on your phone.",
    };
  }
  if (resultCode === 1) {
    return {
      paymentStatus: "failed",
      bookingStatus: "failed",
      userMessage: "Insufficient M-Pesa balance to complete this booking.",
    };
  }
  if (resultCode === 2001) {
    return {
      paymentStatus: "failed",
      bookingStatus: "failed",
      userMessage: "Incorrect M-Pesa PIN entered. Please try again.",
    };
  }
  if (resultCode === 1037) {
    return {
      paymentStatus: "unknown",
      bookingStatus: "awaiting_payment",
      userMessage: "The M-Pesa prompt timed out on your phone or could not reach your handset.",
    };
  }
  if (resultCode === 1025 || resultCode === 1019) {
    return {
      paymentStatus: "failed",
      bookingStatus: "failed",
      userMessage: "The M-Pesa transaction expired before completion.",
    };
  }
  return {
    paymentStatus: "failed",
    bookingStatus: "failed",
    userMessage: resultDesc || "The M-Pesa payment was not completed.",
  };
}
