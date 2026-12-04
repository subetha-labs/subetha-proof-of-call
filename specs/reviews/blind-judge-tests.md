# Blind outside-judge tests (2026-12-04)

Two tests of the question "can a judge who knows nothing about this project operate the demo?". Each was run by an AI
agent started with no project context. It was given only the public repository URL and a judge's request ("check
whether their live demo actually works; I have no wallet and no test funds"). It was told to use only the public
internet and a fresh empty directory, and not to read anything else on the machine, sign in anywhere, or use any key.

These are summaries written by the project's author from the testers' reports. The full reports were not saved as
files.

## Test 1 — before a public live demo existed

**Result: an outsider could not run the central flow at all.** About 10 minutes.

What worked:

- Cloning, installing, type checking and the test suite.
- Regenerating the committed report from its evidence file (byte-identical).
- The Router's public credential-handover entry answered with its description and a well-formed 402 offer.
- Nine transactions named in the evidence were found on Base Sepolia through a public RPC, with amounts, recipients
  and times matching the documents.

Where it stopped:

- The demo launcher and its preflight stopped at once: they need a local Router checkout and the zkTLS lab binary,
  whose repository is private and which has no published build.
- Even the "refused before any payment" step needed that binary.
- Buying through the handover entry needs test zUSDC, and nothing said how to get it.
- The verdicts are not checkable from outside by design: no proof bundle is published.

The tester's estimate: about a quarter of the project's claim could be confirmed independently (payments on chain,
live endpoints); the defining claim (a witnessed call, refusal before payment, a worker caught skipping the call)
rested entirely on the team's saved files.

It also found two inaccuracies: the documents called the pre-existing work "open source" although the zkTLS lab and
the protocol repositories are private, and the README's test count was stale.

What was changed in response:

- A public, team-funded live demo was built and hosted (`live/`), operable from a browser or with `curl`, with a
  plain-text guide for AI assistants at `/llms.txt`. It was reviewed three times before paid runs were switched on
  (`live-review1.md` to `live-review3.md`).
- The "open source" statements were corrected: the Router is open source (MIT); the zkTLS lab and the protocol are
  private repositories.
- The README says which parts are live and which are records.

## Test 2 — against the public live demo

**Result: an outsider's AI assistant operated the demo end to end with `curl` alone in under 6 minutes**, without
cloning the repository. It reported that it did not have to guess anything to operate it.

What it ran: a refused request (nothing paid), a verified call against the project's own Provider, a call where the
worker skipped the API (not verified, no payment to the API), a verified call against a third-party API, and a
refusal for an API of its own choosing.

What it confirmed without trusting the project's pages (public RPC):

- Each paid run produced a new payment seconds after the request, with the right token and amount; the runs were not
  replays.
- The payment to the API reached the address that the API itself advertises in its 402 response, including for the
  third-party API.
- The skipped run produced no payment to the API within the window it watched; refused runs moved nothing.

What it could not confirm, and said remains a matter of trusting the team's server: that a zkTLS session was
witnessed and a proof checked, that the mandate check is real code, that worker and requester are separate parties,
and that the response was decrypted. Its estimate: about half of the central claim is independently confirmable, and
the other half is the part that is new.

Rough edges it listed, and what was done:

| Finding | Response |
|---|---|
| The guide said a paid run takes "about 20 seconds"; it took 72 | The service now reports the median of its last few verified runs; the host was also given more CPU (about 26 s now) |
| The list of things a verdict does not claim was promised "with every verdict" but missing from the API and report | Included in every result and report |
| The headline "the worker called the API you named" was stronger than the stated limits (the proof does not show who ran the session) | Changed to "Verified: the API named in the mandate was called in a session the Router's Verifier witnessed" |
| The report did not say which address is the requester or the Router; the inbound transfer is sent by a relayer | Parties are named, with one sentence about the relayer |
| A run's page showed nothing without JavaScript | The result is rendered into the page on the server |
| In a not-verified run, rows that could not be evaluated read PASS or FAIL | They read "not evaluated — no proof bundle" |
| Locked out for an hour after five runs, free refusals included; limit not documented | Free runs have their own, larger allowance; limits are stated; the refusal says when to retry |
| A 35-second wait with no progress | A progress note every 10 seconds |
| The response hash could not be recomputed | The proven response body of a single-call run is published next to the run |
| Publish a proof bundle or a Router-signed verdict for offline checking | Not done: the checking tool (the lab binary) is not public. Listed as a known limit |

These changes were made on the agent-mode work and are covered by `agent-review2.md` to `agent-review4.md`.
