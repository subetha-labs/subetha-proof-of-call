REQUEST_CHANGES

The three SHOULDs are resolved. The MUST’s mechanism and WR2 ownership are implementable: `executeTimeoutMs` exists, separate clients can preserve other modes, and purchase timeout correctly remains `unknown`/possibly paid; finalize timeout is paid, not verified.

Two contradictions remain in design §2:

- **43,998 ms is the correct subtotal**, but grant signing and durable writes are outside the proposed `lab.run` finalize timeout. Charge that work against the 16,002 ms margin; do not claim it is “inside the two timeouts.”
- “Waiting longer buys nothing” contradicts the long-lived credential case. Purchase duration also does not establish credential age. WET-12 must explicitly arrange issuance/expiry so the 29.9-second response has approximately 10 seconds remaining; a floor-lifetime credential alone does not establish that.
