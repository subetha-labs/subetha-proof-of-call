// Vendored from github.com/subetha-labs/subetha-router @ 9f111c3d2c604d39d72916421ae51752154847a3
// src/client/index.ts: the helpers and the four private-purchase operations of `createRouterClient`
// (privateQuote, privatePurchase, privateAttest, privateRecord), with their bodies unchanged. The public-route
// operations (listRoutes, quote, quoteUrl, execute, status) are left out; the function is renamed
// `createPrivateRouterClient` for that reason. MIT License, see ../LICENSE.
/**
 * Router 公開契約（R1–R4）の**型付き薄いクライアント**（T4）。
 *
 * 方針:
 * - 要求は**設定した `baseUrl` の origin にだけ**出す。quote が返す canonical URL の origin が
 *   違っても、principal トークンや支払い資格情報をそこへは送らない（誘導先漏れを作らない）。
 * - 承認は `quoteId` に束縛された明示的な値のみ。未承認・拒否・対象違いでは**要求を出さない**。
 * - credential は呼び出し側が渡す既存値だけを使い、生成も署名もしない。
 * - 自動再試行・自動再 quote・`requestId` の作り直しをしない。`unknown` は `unknown` のまま返し、
 *   `paid_data_unavailable` と混ぜない。送信の成否が不明でも `paymentId` を残す。
 * - トークン・例外文字列・上流 URL を結果に載せない。
 */

import { privateBindingOf, privateQuoteViewOf } from "./private.js";
import type { PrivateAttestResult, PrivatePurchaseResult, PrivateQuoteResult, PrivateRecordResult, PrivateRouterClient, RouterClientOptions } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 呼び出し側・callback からの実行時の書き換えを防ぐため、複製してから凍結する
 * （`readonly` は型だけの保護で、実行時には効かない）。
 */
function frozenClone<T>(value: T): T {
  const copy = structuredClone(value) as unknown;
  const freeze = (node: unknown): void => {
    if (node === null || typeof node !== "object" || Object.isFrozen(node)) {
      return;
    }
    Object.freeze(node);
    for (const child of Object.values(node as Record<string, unknown>)) {
      freeze(child);
    }
  };
  freeze(copy);
  return copy as T;
}

function requireString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Router が返した固定の `reason`（形式に合うものだけ。自由文・例外文字列は通さない）。 */
function reasonOf(body: unknown): { reason?: string } {
  if (isRecord(body)) {
    const reason = body["reason"];
    if (typeof reason === "string" && /^[a-z_]{1,64}$/.test(reason)) {
      return { reason };
    }
  }
  return {};
}

/** `Retry-After` の上限（1 時間）。それより長い値は目安として意味が無いので丸める。 */
const RETRY_AFTER_MAX_MS = 3_600_000;
/** RFC 7231 の IMF-fixdate だけ（例 `Sun, 06 Nov 1994 08:49:37 GMT`）。`Date.parse` の寛容さに頼らない。 */
const IMF_FIXDATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * `Retry-After`（delay-seconds か HTTP-date）を ms に。delay-seconds は 10 進の整数だけ（負・小数・指数・桁あふれは無し扱い）、
 * HTTP-date は IMF-fixdate だけで、過去なら 0。どちらも上限 1 時間。読めなければ欄ごと無し。
 */
function retryAfterMsOf(header: string | null): { retryAfterMs?: number } {
  if (header === null) return {};
  const text = header.trim();
  if (text === "") return {};
  if (/^\d{1,10}$/.test(text)) {
    const seconds = Number(text);
    if (!Number.isSafeInteger(seconds)) return {};
    return { retryAfterMs: Math.min(seconds * 1000, RETRY_AFTER_MAX_MS) };
  }
  if (!IMF_FIXDATE.test(text)) return {};
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return {};
  // `Date.parse` は存在しない暦日（31 Feb）を繰り上げて読むので、戻した文字列が元と一致するものだけ受ける（曜日の誤りも拒む）。
  if (new Date(at).toUTCString() !== text) return {};
  return { retryAfterMs: Math.min(Math.max(0, at - Date.now()), RETRY_AFTER_MAX_MS) };
}

function errorCodeOf(body: unknown, fallback: string): string {
  if (isRecord(body)) {
    const error = body["error"];
    if (typeof error === "string" && /^[a-z0-9_]{1,64}$/.test(error)) {
      return error;
    }
  }
  return fallback;
}

/** 購入（`execute`）の期限の既定（multirail 設計 §4.4）。 */
export const DEFAULT_EXECUTE_TIMEOUT_MS = 180_000;
/** 動的 quote（`quoteUrl`）の期限の既定。 */
export const DEFAULT_DYNAMIC_QUOTE_TIMEOUT_MS = 30_000;

export function createPrivateRouterClient(options: RouterClientOptions): PrivateRouterClient {
  const base = new URL(options.baseUrl);
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new Error("router client baseUrl must use http(s)");
  }
  const origin = base.origin;
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const executeTimeoutMs = options.executeTimeoutMs ?? DEFAULT_EXECUTE_TIMEOUT_MS;
  const signalFor = options.signalForTest ?? ((ms: number): AbortSignal => AbortSignal.timeout(ms));
  // 動的 quote の期限: 明示の quoteTimeoutMs → 明示の timeoutMs → 既定 30 秒（明示した timeoutMs は従来どおり効く）。
  const quoteTimeoutMs = options.quoteTimeoutMs ?? options.timeoutMs ?? DEFAULT_DYNAMIC_QUOTE_TIMEOUT_MS;

  /** principal 資格情報は**この origin への要求だけ**に付ける。 */
  function headers(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
    return {
      "x-router-principal": options.principalId,
      authorization: `Bearer ${options.token}`,
      ...(options.source === undefined ? {} : { "x-router-source": options.source }),
      ...extra,
    };
  }

  /** 秘匿 quote の束縛スナップショット（全欄。`privateBindingOf`）。 */
  const privateIssued = new Map<string, { binding: string; requestId: string }>();

  async function call(
    path: string,
    init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string; timeoutMs?: number },
  ): Promise<{ status: number; body: unknown; contentType: string; paymentId?: string; retryAfterMs?: number }> {
    const response = await doFetch(new URL(path, origin), {
      method: init.method,
      headers: headers(init.headers ?? {}),
      ...(init.body === undefined ? {} : { body: init.body }),
      // リダイレクトは追わない（資格情報を別の宛先へ運ばない）。
      redirect: "error",
      signal: signalFor(init.timeoutMs ?? timeoutMs),
    });
    let body: unknown;
    try {
      const text = await response.text();
      body = text === "" ? undefined : JSON.parse(text);
    } catch {
      // 本文の読み取り・解析の失敗も外へ伝播させない（例外文字列に秘密が混ざり得る）。
      body = undefined;
    }
    const paymentId = response.headers.get("x-router-payment-id");
    return {
      status: response.status,
      body,
      contentType: response.headers.get("content-type") ?? "application/json",
      ...(paymentId === null || paymentId === "" ? {} : { paymentId }),
      ...retryAfterMsOf(response.headers.get("retry-after")),
    };
  }

  return {
    async privateQuote(input): Promise<PrivateQuoteResult> {
      let result: Awaited<ReturnType<typeof call>>;
      try {
        result = await call("/v1/private/quotes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ profileId: input.profileId, requestId: input.requestId, intentB64: input.intentB64 }), timeoutMs: quoteTimeoutMs });
      } catch {
        return { ok: false, error: "transport_failed", status: 0 };
      }
      if (result.status !== 200) {
        return { ok: false, error: errorCodeOf(result.body, `http_${result.status}`), status: result.status, ...reasonOf(result.body), ...(result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs }) };
      }
      const quote = privateQuoteViewOf(result.body);
      if (quote === undefined) {
        return { ok: false, error: "quote_malformed", status: result.status };
      }
      // 束縛のスナップショット（全欄。`ownerKey` を含む）。
      privateIssued.set(quote.quoteId, { binding: privateBindingOf(quote), requestId: input.requestId });
      return { ok: true, quote };
    },

    async privatePurchase(input): Promise<PrivatePurchaseResult> {
      const bound = frozenClone({ quote: input.quote, approval: input.approval, credential: input.credential, requestId: input.requestId });
      const { quote, approval, credential, requestId } = bound;
      if (approval.approved !== true) {
        return { outcome: "not_approved", reason: approval.reason ?? "approval_required", paymentId: quote.paymentId };
      }
      if (approval.quoteId !== quote.quoteId || quote.approval.boundTo !== quote.quoteId) {
        return { outcome: "approval_mismatch", reason: "approval_bound_to_other_quote", paymentId: quote.paymentId };
      }
      // 購入口は秘匿購入の口そのもの（`POST <base>/v1/private/purchases`）。
      let quoted: URL | undefined;
      try {
        quoted = new URL(quote.resource.url);
      } catch {
        quoted = undefined;
      }
      if (quoted === undefined || quoted.pathname !== "/v1/private/purchases" || quoted.search !== "" || quoted.hash !== "" || quote.resource.method !== "POST") {
        return { outcome: "resource_mismatch", reason: "resource_not_approved_private", paymentId: quote.paymentId };
      }
      const snapshot = privateIssued.get(quote.quoteId);
      if (snapshot === undefined) {
        if (options.allowUnissuedQuotes !== true) {
          return { outcome: "resource_mismatch", reason: "quote_not_issued_by_client", paymentId: quote.paymentId };
        }
      } else {
        if (privateBindingOf(quote) !== snapshot.binding) {
          return { outcome: "resource_mismatch", reason: "quote_binding_changed", paymentId: quote.paymentId };
        }
        if (requestId !== snapshot.requestId) {
          return { outcome: "resource_mismatch", reason: "request_id_changed", paymentId: quote.paymentId };
        }
      }
      if (credential === "") {
        return { outcome: "rejected", error: "credential_required", status: 0 };
      }
      let result: Awaited<ReturnType<typeof call>>;
      try {
        result = await call("/v1/private/purchases", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ quoteId: quote.quoteId, requestId, approval: approval.quoteId, credential, ownerKey: quote.ownerKey }),
          timeoutMs: executeTimeoutMs,
        });
      } catch {
        return { outcome: "unknown", paymentId: quote.paymentId, reason: "transport_uncertain" };
      }
      const paymentId = quote.paymentId;
      const body = isRecord(result.body) ? result.body : undefined;
      const bodyId = body === undefined ? undefined : requireString(body, "paymentId");
      if (result.status === 200) {
        if (body === undefined || bodyId !== paymentId || body["status"] !== "awaiting_session") {
          return { outcome: "unknown", paymentId, reason: bodyId === undefined ? "payment_id_missing" : "payment_id_mismatch" };
        }
        const verifier = body["verifier"];
        const releasedHeader = body["releasedHeader"];
        const headerFile = body["headerFile"];
        const deadlines = body["deadlines"];
        if (
          !isRecord(verifier) || typeof verifier["address"] !== "string" ||
          !isRecord(releasedHeader) || typeof releasedHeader["name"] !== "string" || typeof releasedHeader["value"] !== "string" ||
          !isRecord(headerFile) || typeof headerFile["order_id"] !== "string" || typeof headerFile["intent_sha256"] !== "string" || typeof headerFile["name"] !== "string" || typeof headerFile["value"] !== "string" ||
          typeof body["releaseB64"] !== "string" || !isRecord(deadlines) || typeof deadlines["credentialExpiresAt"] !== "number" || typeof deadlines["sessionBy"] !== "number"
        ) {
          return { outcome: "unknown", paymentId, reason: "response_unreadable" };
        }
        return {
          outcome: "awaiting_session",
          handover: {
            paymentId,
            verifier: { address: verifier["address"] },
            releasedHeader: { name: releasedHeader["name"], value: releasedHeader["value"] },
            headerFile: { order_id: headerFile["order_id"], intent_sha256: headerFile["intent_sha256"], name: headerFile["name"], value: headerFile["value"] },
            releaseB64: body["releaseB64"],
            deadlines: { credentialExpiresAt: deadlines["credentialExpiresAt"], sessionBy: deadlines["sessionBy"] },
          },
        };
      }
      const serverStatus = body?.["status"];
      if (serverStatus === "unknown" || serverStatus === "paid_data_unavailable") {
        if (bodyId !== paymentId) return { outcome: "unknown", paymentId, reason: bodyId === undefined ? "payment_id_missing" : "payment_id_mismatch" };
        if (serverStatus === "unknown") return { outcome: "unknown", paymentId, reason: errorCodeOf(result.body, "destination_pay_unknown") };
        const terminalReason = body === undefined ? undefined : requireString(body, "terminalReason");
        return { outcome: "paid_data_unavailable", paymentId, ...(terminalReason === undefined ? {} : { terminalReason }) };
      }
      if (body === undefined) return { outcome: "unknown", paymentId, reason: "response_unreadable" };
      if (result.status === 402) return { outcome: "payment_required", error: errorCodeOf(result.body, "payment_required"), paymentId };
      if (result.status >= 500) return { outcome: "unknown", paymentId, reason: errorCodeOf(result.body, "response_unreadable") };
      return { outcome: "rejected", error: errorCodeOf(result.body, `http_${result.status}`), status: result.status, paymentId, ...reasonOf(result.body) };
    },

    async privateAttest(input): Promise<PrivateAttestResult> {
      let result: Awaited<ReturnType<typeof call>>;
      try {
        result = await call(`/v1/private/purchases/${encodeURIComponent(input.paymentId)}/attest`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundleB64: input.bundleB64, ownerKey: input.ownerKey }), timeoutMs: executeTimeoutMs });
      } catch {
        return { ok: false, error: "transport_failed", status: 0 };
      }
      if (result.status !== 200 || !isRecord(result.body) || result.body["paymentId"] !== input.paymentId || typeof result.body["status"] !== "string") {
        return { ok: false, error: errorCodeOf(result.body, `http_${result.status}`), status: result.status };
      }
      const terminalReason = requireString(result.body, "terminalReason");
      return { ok: true, paymentId: input.paymentId, status: result.body["status"], ...(terminalReason === undefined ? {} : { terminalReason }), ...(isRecord(result.body["private"]) ? { private: result.body["private"] } : {}) };
    },

    async privateRecord(input): Promise<PrivateRecordResult> {
      let result: Awaited<ReturnType<typeof call>>;
      try {
        result = await call(`/v1/private/purchases/${encodeURIComponent(input.paymentId)}/record`, { method: "GET", headers: { "x-router-owner-key": input.ownerKey } });
      } catch {
        return { ok: false, error: "transport_failed", status: 0 };
      }
      const body = isRecord(result.body) ? result.body : undefined;
      if (result.status !== 200 || body === undefined || body["paymentId"] !== input.paymentId || typeof body["recordB64"] !== "string" || typeof body["releaseB64"] !== "string" || typeof body["recordAvailableUntil"] !== "number") {
        return { ok: false, error: errorCodeOf(result.body, `http_${result.status}`), status: result.status };
      }
      return { ok: true, paymentId: input.paymentId, recordB64: body["recordB64"], releaseB64: body["releaseB64"], recordAvailableUntil: body["recordAvailableUntil"] };
    },
  };
}
