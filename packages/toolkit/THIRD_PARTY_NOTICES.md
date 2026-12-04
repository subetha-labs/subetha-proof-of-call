# Third-party notices

`dist/poc.mjs` bundles code from the following source in addition to this package's own code.

## SubEtha Router client (MIT)

- Source: https://github.com/subetha-labs/subetha-router, commit `9f111c3d2c604d39d72916421ae51752154847a3`
- Files: `src/client/private.ts` and `tools/x402-payer.ts` (whole), the private-purchase operations of
  `src/client/index.ts` and their types from `src/client/types.ts`, and `envelopeBytesOf` from `tools/private-payer.ts`
  (in this repository: `packages/router-client/`, with a per-file provenance header).

```
MIT License

Copyright (c) 2026 SubEtha Labs (peaceandwhisky)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Runtime dependencies (installed by npm, not bundled)

`@modelcontextprotocol/sdk`, `viem` and `zod`, each under its own licence (see its package).

## Not included

The zkTLS `delivery` binary and the SRS are not part of this package. `poc setup` prints the steps to build the
binary from its public source (the Router repository's `zktls/` directory at the commit above, with its own
`THIRD_PARTY.md`) and checks the file you point it at.
