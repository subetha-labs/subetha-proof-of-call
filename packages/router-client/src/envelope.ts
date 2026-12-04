// Vendored from github.com/subetha-labs/subetha-router @ 9f111c3d2c604d39d72916421ae51752154847a3
// tools/private-payer.ts: `envelopeBytesOf` only, body unchanged; its parameter types are written out here instead
// of referring to `PrivatePayerOptions`. MIT License, see ../LICENSE.

export interface EnvelopeOutbound {
  readonly protocol: string;
  readonly network: string;
  readonly asset: string;
  readonly payTo: string;
  readonly maxAmount: string;
}
export interface EnvelopeInbound {
  readonly network: string;
  readonly asset: string;
  readonly maxTotal: string;
}

/** 封筒（設計 §5.1）: compact JSON。`order` は lab の `payer-keygen` が書いた注文そのもの。 */
export function envelopeBytesOf(order: unknown, outbound: EnvelopeOutbound, inbound: EnvelopeInbound): Buffer {
  return Buffer.from(JSON.stringify({ version: "phase5-intent-v1", order, outbound: { protocol: outbound.protocol, network: outbound.network, asset: outbound.asset, payTo: outbound.payTo, maxAmount: outbound.maxAmount }, inbound: { network: inbound.network, asset: inbound.asset, maxTotal: inbound.maxTotal } }), "utf8");
}
