**My recommendation: lead with “Your agent says it checked. Did it?”, reveal a recorded contrast immediately, then let judges inspect a quoted value and connect their own agent.** Don’t make two fresh paid runs the entrance fee to understanding the product.

The strongest practical promise is: **delegate paid API work without relying on the worker’s account of what happened.** Market prices are the demonstration material, not the product.

I read the requested documents and skimmed the public frontend and both report renderers. The public URL could not be retrieved through my browsing tool, so deployment status and current timings below follow your description. No files changed; no tests run.

**Part 1 — six independent concepts**

These are alternative directions, before evaluating A–E. Estimates are incremental implementation/production hours with the existing backend, excluding general branch hardening.

**1. “The expense claim that writes itself”**

- **Hero interaction:** A worker completes a short market brief. Beside its answer, the requester’s expense record fills with API, amount, call verdict and matched quotes. Hide the worker’s claimed call history; the expense record remains.
- **Hook:** “Your agent writes the answer. Your requester keeps the books.”
- **First 10 seconds:** An answer says it consulted two sources; an adjacent receipt shows precisely which paid calls the requester recorded.
- **Why it lands:** Practicality and originality. This is recognisable procurement/accountability infrastructure, not another trading chatbot.
- **Honest-claims risk:** “Complete history” must mean calls funded through this mandate. A ledger entry also does not mean the call verified.
- **Cost:** 4–6 hours for a compact report summary and recorded walkthrough.

**2. “Give it a shopping list, not your wallet”**

- **Hero interaction:** Show three allowed API cards and a spending cap. The worker selects ETH and SOL. An explicitly requested fourth API is refused.
- **Hook:** “The agent chooses what to call; the requester controls what it funds.”
- **First 10 seconds:** A request crosses toward an unapproved API and stops at “Refused before payment.”
- **Why it lands:** Practicality and usability. The mandate becomes tangible without introducing protocol vocabulary first.
- **Honest-claims risk:** This limits spending through the requester; it does not sandbox all worker activity. Frame the refusal as a deliberate test, not spontaneous model misbehaviour.
- **Cost:** 3–5 hours using existing refusals and a simple visual mandate.

**3. “Delete the evidence from the story”**

- **Hero interaction:** An MCP worker makes two paid calls, then submits an answer mentioning only one. The requester still lists both.
- **Hook:** “An agent can edit its story. It cannot edit the requester’s ledger.”
- **First 10 seconds:** “Worker mentions: 1 call” sits beside “Requester recorded: 2 paid calls.”
- **Why it lands:** Originality and technicality. It demonstrates why independent accounting matters more clearly than another green check.
- **Honest-claims risk:** Say “omitted from its answer,” not “concealed all traces.” This is not proof of every activity the agent performed.
- **Cost:** 2–4 hours for a controlled run and presentation; no new endpoint.

**4. “Your agent, our test budget”**

- **Hero interaction:** Copy one MCP command; the judge’s agent retrieves a snapshot and returns a report link.
- **Hook:** “Bring the agent you already use. Give its paid API calls an independent record.”
- **First 10 seconds:** A familiar Claude Code window calls the tool; beside it is the resulting requester report.
- **Why it lands:** DX, practicality and WOW. It escapes the suspicion that this only works with your own scripted chatbot.
- **Honest-claims risk:** The hosted service supplies execution infrastructure. This does not prove a remote model itself ran a TLS session.
- **Cost:** 2–4 hours for clear instructions, a tested prompt and public rehearsal, assuming MCP hardening is complete.

**5. Video: “Follow one value backwards”**

- **Hero interaction:** Start on one highlighted price in an answer. Follow it backwards to a JSON field, verified call, payment credential binding and mandate.
- **Hook:** “Here is the evidence behind this value.”
- **First 10 seconds:** A value expands into its source field and a call marked verified.
- **Why it lands:** Technicality and usability. It explains the system through a concrete object instead of an architecture lecture.
- **Honest-claims risk:** The animation must represent recorded associations, not imply that matching a value proves how the model reasoned.
- **Cost:** 3–5 hours of screen capture and simple editing; no elaborate motion graphics.

**6. Video: “The payment succeeded. The evidence didn’t.”**

- **Hero interaction:** Open with an actual payment record. Then reveal that the worker returned no proof bundle and the call is not verified.
- **Hook:** “Paying for access is not evidence that the required call happened.”
- **First 10 seconds:** Two large statuses: “Payment recorded” and “Call not verified.”
- **Why it lands:** Originality and technicality. It makes the missing layer in agent commerce immediately legible.
- **Honest-claims risk:** Never imply payment was prevented, refunded or held in escrow. The uncomfortable fact that payment can precede failure is part of the explanation.
- **Cost:** 2–3 hours using an existing real record.

**Part 2 — your shortlist**

**A. Two agents, same answer**

**What works:** This is your strongest cold open. The audience understands the distinction before learning x402 or zkTLS.

**What backfires:**

- “Which one is lying?” suggests a lie detector. “Not verified” means insufficient evidence, not a verdict about dishonesty.
- Identical answers need controlled construction; independently generated live market answers will not reliably match.
- Two fresh runs consume scarce capacity. The skipped scenario can hold an unfinished session for 180 seconds; repeated comparisons can impair later demos.
- A green/red answer pair can imply one answer is true and the other false, even when their text is identical.

**Sharpen it:** Use **“Same answer. Different evidence.”** Label the pair “Controlled demonstration · recorded testnet runs.” Reveal **“Call verified”** versus **“No proof bundle”**, not “Honest” versus “Liar.”

Use genuine worker outputs. If you arrange identical wording, disclose that arrangement; don’t silently replace report text for the visual.

**Cost:** 3–5 hours for a recorded comparison with linked records. A robust fresh “Run both” experience is roughly 8–12 hours including orchestration and failure states. Cut that version.

**B. Every number has a receipt**

**What works:** This is the best interaction after the hook. Clicking a value turns infrastructure into something the judge can inspect.

**What backfires:** The headline exceeds the checker’s scope. Derived arithmetic can be legitimate without appearing in a response. Conversely, a real value can appear inside a false sentence and still match. Your specification explicitly permits that distinction.

Greying only sentences without matched quotes can also imply that every other sentence was checked semantically.

**Sharpen it:** Use **“Inspect the source of a quoted value.”** Highlight the exact matched literal, not its entire sentence. Its detail view should show:

- Submitted quote and matching JSON path(s).
- API and call number.
- “Call verified” separately from “Quote matched.”
- Recorded call cost and payment links.
- “Sentence meaning and reasoning not checked.”

Do not describe the call’s total cost as the price of that individual number. Preserve multiple matching paths when a value is ambiguous.

**Cost:** 4–6 hours for anchored details or a small disclosure panel; 7–10 for polished inline highlighting across arbitrary prose. Use the simpler version.

**C. Visual receipt**

**What works:** This gives the product a recognisable artifact and improves the existing report without inventing a new capability.

**What backfires:** “Verified receipt” can sound like a portable cryptographic proof or a financial settlement guarantee. A dramatic total can also hide Router fees or paid-but-unverified entries.

The service retains only a bounded number of runs, so existing URLs should not be promised as permanent without a retention decision.

**Sharpen it:** Title it **“Requester’s record”**, with “Paid API calls,” “Call verification” and “Submitted quotes” as separate summaries. Keep paid-but-unverified calls visible. Pin a few submission examples outside routine cleanup.

**Cost:** 3–5 hours for the summary and stable showcase records. Add 2–4 for per-run social previews; cut those. One generic preview image is enough.

**D. Try to fool it**

**What works:** High engagement, particularly for judges using their own assistants. It invites inspection instead of demanding trust.

**What backfires:** “Get a false value marked backed” is ambiguous. A true JSON value placed in a false claim can already pass the quote check by design. A judge discovering that under a broad “foolproof” challenge will feel misled.

A leaderboard encourages request volume precisely where you have limited budget and throughput. Failures could also reflect service limits rather than successful policy enforcement.

**Sharpen it:** Call it **“Test the boundaries.”** Offer three explicit experiments:

1. Submit a quote absent from the verified response.
2. Request funding for an API outside the mandate.
3. Put a real quoted value inside a misleading sentence—show that the value matches while meaning remains unchecked.

The third experiment is unusually persuasive: it demonstrates that you understand your own guarantee.

**Cost:** 2–3 hours for documented MCP experiments; 6–10 for an interactive challenge page; substantially more for a credible leaderboard. Ship instructions only.

**E. Taglines**

| Candidate | Verdict | Sharpening |
|---|---|---|
| “Receipts for agent work.” | Memorable, but broader than the product. | **“Receipts for paid API calls.”** Use as the descriptor. |
| “Your agent says it checked. Did it?” | Best headline: immediate tension and an intelligible problem. | Follow immediately with language about verifying calls. |
| “Don’t take your agent’s word for it.” | Good supporting line, but generic and slightly adversarial. | Use in narration, not as the main product definition. |

Copy changes cost under an hour; consistent terminology across page, report and video takes 1–2 hours.

**Part 3 — the package I would ship**

The hero is **A as an instant recorded reveal**, followed by **B as the inspection interaction**. Agent mode supplies the substantive demonstration; MCP supplies the “this works with my agent” payoff.

Your current video draft spends 47 seconds before showing the agent. Remove that delay. Your report also puts mandate details ahead of the answer. Put the result and its evidence first; let the mandate explain them afterwards.

Four supporting elements, in priority order:

1. **Compact requester record:** answer, exact quote matches, paid-call history and costs; one-click detail.
2. **One fresh verified-call action:** reuse the working scenario, show measured queue/time information, and keep the recorded example available throughout.
3. **Bring your own agent:** one copyable command, one constrained prompt, one report link.
4. **One refusal demonstration:** a short recorded beat plus the existing free boundary test.

The browser’s fresh single-call scenario and the MCP agent task should be labelled distinctly. Don’t imply the existing three-button page runs a hosted LLM.

**Thirty-hour allocation**

| Work | Hours | Deliverable |
|---|---:|---|
| Harden and rehearse public agent mode | 6 | External MCP session completes; results and failure states are readable |
| Hero comparison and pinned examples | 4 | Immediate reveal linked to real records |
| Report inspection and compact receipt | 5 | Exact value → JSON path → call → recorded cost |
| MCP instructions and assistant-readable entry points | 2 | Tested command, prompt, example records and precise limits |
| Human-narrated video | 7 | Approximately three minutes, captions, genuine captures |
| Release and submission checks | 3 | Mobile/desktop reading, links, queue/offline states, disclosure |
| Contingency | 3 | Fixes or re-recording |
| **Total** | **30** | |

If hardening overruns, cut inline highlighting first; existing claim rows with anchors still tell the story. Protect recording time.

Cut new APIs, a hosted freeform chatbot, fresh “Run both,” leaderboard, dynamic social images, elaborate animations and new partner integrations. Keep the third-party hello API available for technical inspection, but don’t force it into a market-analysis story.

**Exact first-screen copy**

> **SubEtha Proof of Call**  
> Receipts for paid API calls.
>
> **Your agent says it checked. Did it?**
>
> Two workers can return the same answer. Inspect the requester’s record of which paid API calls were verified and which quoted values matched their responses.
>
> **[Reveal the evidence]**
>
> Recorded testnet demonstration · No wallet needed  
> Call verification trusts the Router as witness. Answer correctness is not checked.

Show the two short answer cards immediately below the headline, within the first viewport. The button reveals existing evidence without starting a paid operation.

After the reveal, offer **“Run a fresh API call”** and **“Connect your agent.”** Label recorded examples with timestamps; never call them live market data.

**Video beat sheet — 3:05**

Human narration throughout. Use real captures, cut waiting with a visible “Waiting omitted” note, and do not speed footage up.

| Time | On screen | Narration |
|---|---|---|
| 0:00–0:10 | Two matching answers; evidence labels reveal. “Controlled demonstration” visible. | “These workers returned the same answer, but only one supplied evidence of the required API call—you cannot tell from the answer alone.” |
| 0:10–0:25 | Verified call beside skipped call; actual payment status visible on both. | “SubEtha lets the requester check paid API calls independently of the worker’s report; a missing proof leaves the call unverified, even if payment already happened.” |
| 0:25–0:40 | MCP command, then Claude Code connected. | “Your own agent can be the worker: one MCP connection gives it access to our test-funded requester, without giving it the requester’s keys.” |
| 0:40–0:58 | Task: “Report ETH and SOL 24-hour changes and say which has the larger absolute move.” Allowed APIs and cap visible. | “The requester sets the allowed APIs and budget; the agent chooses its calls, while the requester approves and funds each one.” |
| 0:58–1:15 | Actual ETH and SOL tool calls; edit marks between waits. | “Each approved call runs under the Router’s zkTLS Verifier, and the requester decrypts the proven response itself.” |
| 1:15–1:38 | Answer; click an exact change value; reveal JSON path and call. | “This quoted value matches a whole JSON value in that verified response; the comparison the agent makes with it is still its own reasoning.” |
| 1:38–1:56 | Requester’s two-call ledger and itemised recorded costs; briefly open one transaction. | “The paid-call history comes from the requester’s ledger, including calls the worker leaves out of its answer; the transaction links show the associated payments.” |
| 1:56–2:10 | Explicitly instructed out-of-mandate request and refusal. | “Now I ask it to request an API outside the mandate: the requester refuses before signing any payment.” |
| 2:10–2:28 | Three labels: call verified; quote matched; meaning not checked. Router trust statement. | “This checks calls and quoted values, not whether the answer is true, and the requester trusts the Router as its witness.” |
| 2:28–2:45 | Clear “Existing / Built this event” disclosure. | “The Router and zkTLS infrastructure predate this event; I built the delegation flow, mandates, requester ledger, task reports and MCP integration during the hackathon.” |
| 2:45–3:05 | Public page, report link and connection command. | “Inspect a recorded run immediately, run a fresh testnet call, or connect your own agent: delegate the work, and keep your own record of what you funded.” |

Remove the draft’s “No proof, so the work is not accepted.” Say **“The call remains unverified.”** There is no demonstrated worker-payment settlement mechanism to justify the broader wording.

**The 30-second link-only experience**

- **0–5 seconds:** Read the headline and two matching answer cards.
- **5–10 seconds:** Reveal “Call verified” versus “No proof bundle.” See that these are recorded runs.
- **10–20 seconds:** Open one quoted value and see its JSON path, source API and call record.
- **20–25 seconds:** Notice “Requester’s ledger” and “Meaning not checked.”
- **25–30 seconds:** Choose fresh call or copy the MCP command.

The complete story must work without waiting for a server job. For assistant visitors, put the same distinction—recorded example, fresh execution, trust boundary—in `/llms.txt` and `/api`, with direct links to pinned JSON and HTML records.

**Three likely judge questions**

**“Why isn’t an x402 receipt or tool log enough?”**  
A payment receipt establishes payment, not that the required call occurred. A worker’s tool log is its own account. Here the call is bound to the purchase credential in a Router-witnessed session, and the requester decrypts the proven response itself.

**“Can a wrong answer still get green?”**  
A call can verify and a quoted value can match inside a wrong answer. We do not check reasoning or sentence meaning. That is why the UI labels the call and exact quote separately instead of grading the whole answer.

**“Who must I trust, and is this practical today?”**  
The requester trusts the Router as witness; the public report is not a trustless portable proof. Today this is a narrow testnet prototype with small GET responses and roughly 10–25 seconds per verified call. Its immediate use case is bounded, asynchronous paid research where source-call accountability matters.

**The single biggest risk is that judges remember “green means true.”** That would turn your strongest visual into an overclaim. De-risk it with exact-value highlighting, separate call and quote statuses, and a brief example where a real value matches inside misleading prose. Before recording, show the first 30 seconds to someone unfamiliar with the project and ask what the green label guarantees. If they answer “the answer is correct,” revise the presentation.
