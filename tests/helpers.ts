/** Shared test data. */
export const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const PAY_TO = "0x9014000000000000000000000000000000006fE1";

export function mandateDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "subetha-mandate-v1",
    taskId: "task-1",
    worker: "agent-b",
    profileId: "priv-a-x402-get",
    inbound: { network: "eip155:84532", asset: USDC },
    allow: [{ method: "GET", host: "api.example.com", path: "/v1/price", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } }],
    perCallMaxTotal: "12000",
    totalMax: "30000",
    maxCalls: 3,
    acceptTlsModes: ["proxy"],
    createdAtMs: 1_000,
    expiresAtMs: 601_000,
    ...overrides,
  };
}

