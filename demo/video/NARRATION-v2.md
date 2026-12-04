# Narration, third draft — the lines to read

The lines of [../VIDEO-SCRIPT-agent-mode.draft.md](../VIDEO-SCRIPT-agent-mode.draft.md), one scene per block, each with a Japanese gloss for the reader. Read the English lines only. Leave about two seconds of silence between scenes.

Status: the direction is approved by the owner. Lines R1–R4 hold against rehearsal take 2 and are checked again against the recorded take before the voice is recorded. Do not record the voice before the script is marked final.

339 words. At about 1.95 words per second this is close to 2 minutes 55 seconds of speech.

---

## S1 — the same answer twice

> These two workers returned the same answer, but only one supplied evidence of the paid API call it was asked to make. You cannot tell from the answer.

*この 2 つの worker は同じ答えを返しました。しかし、頼まれた有料 API の呼び出しの証拠を出したのは、片方だけです。答えからは見分けられません。*

## S2 — the evidence

> Proof of Call lets the requester check paid API calls without relying on the worker's report. A missing proof leaves the call unverified, even though the payment already happened.

*Proof of Call を使うと、requester は worker の報告に頼らずに、有料 API の呼び出しを確かめられます。証明が無ければ、支払いはすでに済んでいても、その呼び出しは未検証のままです。*

## R1 — my agent writes the mandate

> Now the main part. My own agent is the requester. It reads the list of paid APIs and writes a mandate: only the ETH and SOL APIs, at most 0.03 test USDC, at most three calls.

*ここからが本題です。私自身の Agent が requester です。有料 API の一覧を読み、mandate を書きます。使ってよいのは ETH と SOL の API だけ、上限は 0.03 test USDC、呼び出しは 3 回まで。*

## R2 — it hires a subagent

> Then it hires a subagent. The subagent is a separate process with no key and no Router login. It can only ask for paid calls inside the mandate, and each call runs under the Router's zkTLS Verifier.

*次に、サブエージェントを hire します。サブエージェントは別のプロセスで、鍵も Router のログインも持ちません。できるのは mandate の範囲で有料の呼び出しを頼むことだけで、呼び出しはどれも Router の zkTLS Verifier の下で実行されます。*

## R3 — the result and the record

> Back come two things: the subagent's answer, which my agent treats as untrusted, and the requester's own record. Two paid calls, both verified. Every quoted value matches a verified response. 0.022 spent of 0.03.

*返ってくるのは 2 つです。サブエージェントの答え（私の Agent はこれを信頼できないものとして扱います）と、requester 自身の記録です。有料の呼び出しは 2 回、どちらも検証済み。引用された値は、どれも検証済みの応答と一致。0.03 のうち 0.022 を使いました。*

## R4 — a subagent that does not call

> Now the same mandate and the same task, for a subagent that answers without calling anything. It still says it checked the APIs, and it gives prices. The record shows no paid call, no matched quote, and nothing spent.

*今度は、同じ mandate と同じタスクを、何も呼ばずに答えるサブエージェントに渡します。それでも「API を確かめた」と言い、価格も挙げます。記録には、有料の呼び出しも、一致した引用も、使った額もありません。*

## S6 — a quoted value

> This quoted value matches a whole value in the verified response. It doesn't tell you how the agent reasoned.

*この引用された値は、検証済みの応答の中の値まるごとと一致します。Agent がどう推論したかは、これでは分かりません。*

## S9 — what is checked, and what is not

> This checks calls and quoted values, not whether an answer is true. The requester trusts the Router as its witness, and these runs use proxy mode, which also trusts the network path from the Router to the provider.

*これが確かめるのは、呼び出しと引用された値です。答えが正しいかどうかではありません。requester は Router を立会人として信頼します。また、今回の実行は proxy 方式なので、Router から Provider までの通信路も信頼しています。*

## S10 — what existed, what was built

> I'm the founder of SubEtha. The Router and its zkTLS existed before. I built the mandate, the requester's ledger, the task reports, the MCP entry and the Router's credential handover during the hackathon.

*私は SubEtha の founder です。Router とその zkTLS は以前からありました。mandate、requester の台帳、タスクのレポート、MCP の入口、そして Router の credential handover は、このハッカソンの間に作りました。*

## S11 — try it

> Try it yourself at demo dot subethalabs dot com. Run a fresh call, like this request for an API outside the mandate: refused before anything is signed. Or connect your own agent. Hire out the work, and keep your own record of what you paid for.

*demo.subethalabs.com で、ご自身で試せます。新しい呼び出しを流せます。たとえば、mandate に無い API を求めるこの要求は、何も署名しないうちに断られます。あるいは、自分の Agent をつなげます。仕事は hire して任せ、何に支払ったかの記録は自分の手元に持つ。*
