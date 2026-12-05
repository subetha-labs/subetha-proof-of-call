REQUEST_CHANGES

The two original contradictions are resolved, but §2’s real-binary variant introduces one: holding the Router **30 s after issuance** exceeds the **30 s purchase timeout** once issuance overhead is included. R therefore records `unknown` before receiving the answer, rather than exercising the early lifetime check. Shorten that hold (e.g. 29 s); a 42 s offer still leaves less than `T_register`.

WX-1 and WX-2a remain recorded **PASS for their stated scope**; WX-2b remains required. Revision 6 and matching task edits await this correction.

Reviewed design §2/WET-12, matching tasks, and reviews 6–7. No files changed or tests run.
