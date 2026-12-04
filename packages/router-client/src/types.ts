// Vendored from github.com/subetha-labs/subetha-router @ 9f111c3d2c604d39d72916421ae51752154847a3
// src/client/types.ts: only the types of the private-purchase operations, unchanged; the public-route types
// (quote, execute, status, listing) are left out. MIT License, see ../LICENSE.

export interface RouterClientOptions {
  /** Router の origin（設定値）。要求はこの origin にのみ出す。 */
  readonly baseUrl: string;
  readonly principalId: string;
  /** principal トークン。比較のために Router へ送るだけで、結果・エラーには載せない。 */
  readonly token: string;
  /** 差し替え可能な fetch（既定は `globalThis.fetch`）。 */
  readonly fetch?: typeof globalThis.fetch;
  /** 1 要求の期限（静的 quote・一覧・status）。既定 10 秒。 */
  readonly timeoutMs?: number;
  readonly quoteTimeoutMs?: number;
  /** **購入**（R3。静的も動的も）の期限。既定 180 秒（`DEFAULT_EXECUTE_TIMEOUT_MS`。multirail 設計 §4.4）。 */
  readonly executeTimeoutMs?: number;
  /** **試験専用。** 要求の期限の signal を作る関数（既定 `AbortSignal.timeout`）。期限の値を観測するために差し替える。 */
  readonly signalForTest?: (ms: number) => AbortSignal;
  /**
   * **ステートレス運用の明示的な opt-in**（既定 `false`）。緩むのは client 側の補助検査だけで、Router 側の拒否面は一切変わらない。
   */
  readonly allowUnissuedQuotes?: boolean;
  /** 送信元の識別（`x-router-source`）。MCP 層が要求ごとに導いた値を渡す。省略時は付けない。 */
  readonly source?: string;
}

export interface ResourceRef {
  readonly url: string;
  readonly method: string;
}

export type ApprovalDecision =
  | { readonly approved: true; readonly quoteId: string }
  | { readonly approved: false; readonly reason?: string };

export interface PrivateQuoteView {
  readonly quoteId: string;
  readonly paymentId: string;
  readonly routeId: string;
  readonly resource: ResourceRef;
  readonly source: Readonly<Record<string, unknown>> & { readonly offer: unknown };
  readonly destination: Readonly<Record<string, unknown>>;
  readonly pricing: Readonly<Record<string, unknown>>;
  readonly disclosures: Readonly<Record<string, unknown>>;
  readonly private: Readonly<Record<string, unknown>> & {
    readonly intentSha256: string;
    readonly orderId: string;
    readonly payerPk: unknown;
    readonly target: unknown;
    readonly method: string;
    readonly framing: string;
    readonly body: unknown;
    readonly outbound: unknown;
    readonly inbound: unknown;
    readonly policy: unknown;
    readonly limits: unknown;
    readonly disclosures: unknown;
    /** proxy 型の quote だけ（増分 v1.5、`docs/zktls-router-proxy-design.md` §8）。無ければ MPC 型。 */
    readonly tls?: { readonly mode: "proxy"; readonly relay?: { readonly maxSentBytes: number; readonly maxRecvBytes: number } };
  };
  readonly approval: { readonly required: boolean; readonly boundTo: string; readonly deadlineMs: number };
  /** 持ち主の証明。purchase・attest・record・status で Router に返す。**表示・保存の対象ではない。** */
  readonly ownerKey: string;
}

export type PrivateQuoteResult = { readonly ok: true; readonly quote: PrivateQuoteView } | { readonly ok: false; readonly error: string; readonly status: number; readonly reason?: string; readonly retryAfterMs?: number };

/** 秘匿購入の引き渡し（`POST /v1/private/purchases` の 200）。`releasedHeader.value` は bearer（Payer の executor にだけ渡す）。 */
export interface PrivateHandoverView {
  readonly paymentId: string;
  readonly verifier: { readonly address: string };
  readonly releasedHeader: { readonly name: string; readonly value: string };
  readonly headerFile: { readonly order_id: string; readonly intent_sha256: string; readonly name: string; readonly value: string };
  readonly releaseB64: string;
  readonly deadlines: { readonly credentialExpiresAt: number; readonly sessionBy: number };
}

export type PrivatePurchaseResult =
  | { readonly outcome: "awaiting_session"; readonly handover: PrivateHandoverView }
  | { readonly outcome: "unknown"; readonly paymentId: string; readonly reason: string }
  | { readonly outcome: "paid_data_unavailable"; readonly paymentId: string; readonly terminalReason?: string }
  | { readonly outcome: "payment_required"; readonly error: string; readonly paymentId?: string }
  | { readonly outcome: "rejected"; readonly error: string; readonly status: number; readonly paymentId?: string; readonly reason?: string }
  | { readonly outcome: "not_approved"; readonly reason: string; readonly paymentId?: string }
  | { readonly outcome: "approval_mismatch"; readonly reason: string; readonly paymentId?: string }
  | { readonly outcome: "resource_mismatch"; readonly reason: string; readonly paymentId?: string };

export type PrivateAttestResult =
  | { readonly ok: true; readonly paymentId: string; readonly status: string; readonly terminalReason?: string; readonly private?: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly error: string; readonly status: number };

export type PrivateRecordResult =
  | { readonly ok: true; readonly paymentId: string; readonly recordB64: string; readonly releaseB64: string; readonly recordAvailableUntil: number }
  | { readonly ok: false; readonly error: string; readonly status: number };

/** 秘匿購入の操作（`docs/zktls-router-design.md` §8.2）。 */
export interface PrivateRouterClient {
  privateQuote(input: { readonly profileId: string; readonly requestId: string; readonly intentB64: string }): Promise<PrivateQuoteResult>;
  privatePurchase(input: { readonly quote: PrivateQuoteView; readonly requestId: string; readonly approval: ApprovalDecision; readonly credential: string }): Promise<PrivatePurchaseResult>;
  privateAttest(input: { readonly paymentId: string; readonly ownerKey: string; readonly bundleB64: string }): Promise<PrivateAttestResult>;
  privateRecord(input: { readonly paymentId: string; readonly ownerKey: string }): Promise<PrivateRecordResult>;
}
