# Vendored SubEtha Router client (MIT)

The requester needs a few pieces of the SubEtha Router's own client code (requirements P-2). They are copied here so
that installing the requester toolkit needs no Router checkout.

- Source: [github.com/subetha-labs/subetha-router](https://github.com/subetha-labs/subetha-router), commit
  `9f111c3d2c604d39d72916421ae51752154847a3` (`main` after PR #236).
- Licence: MIT, Copyright (c) 2026 SubEtha Labs. The full text is in [`LICENSE`](LICENSE) and travels with every copy.

| File here | Router file | What was taken |
|---|---|---|
| `src/private.ts` | `src/client/private.ts` | whole file, unchanged |
| `src/x402-payer.ts` | `tools/x402-payer.ts` | whole file, unchanged |
| `src/types.ts` | `src/client/types.ts` | the private-purchase types only, unchanged (some long comments shortened) |
| `src/client.ts` | `src/client/index.ts` | the request helpers and `privateQuote`, `privatePurchase`, `privateAttest`, `privateRecord` with unchanged bodies; the function is renamed `createPrivateRouterClient` because the public-route operations are left out |
| `src/envelope.ts` | `tools/private-payer.ts` | `envelopeBytesOf`, body unchanged, parameter types written out |

Each file starts with a header naming its source. To update, copy the same parts from a newer Router commit and change
the commit here and in the headers.
