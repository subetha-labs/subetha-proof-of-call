# Narration, fourth draft — the lines to read

The lines of [../VIDEO-SCRIPT-ens-witness.draft.md](../VIDEO-SCRIPT-ens-witness.draft.md), one scene per block, each
with a Japanese gloss for the reader. Read the English lines only. Leave about two seconds of silence between scenes.

Status: **draft, not approved.** D1 and D2 are for cut D only and are placeholders until `poc serve` and the nested
hire exist and have been rehearsed. For cut A, delete the D1 and D2 blocks and use E3's cut-A line (in the gloss
below it) instead of its first sentence. Do not record the voice before the script is marked final.

Cut D: 372 words, about 3 minutes 11 seconds of speech, about 3:31 with the pauses. Cut A: 318 words, about 3:00.

---

## S1 — the same answer twice

> These two agents handed in the same answer. Only one of them made the paid API calls behind it. The answer alone cannot tell you which.

*この 2 つの Agent は同じ答えを出しました。その裏にある有料 API の呼び出しを実際にしたのは片方だけです。答えだけでは、どちらかは分かりません。*

## S2 — what Proof of Call does

> Proof of Call lets your agent hire another agent by its ENS name, give it a budget and the paid APIs it may use, and then audit its own record of what happened.

*Proof of Call を使うと、あなたの Agent は別の Agent を ENS 名で hire し、予算と使ってよい有料 API を渡し、そのあと何が起きたかを自分の記録で監査できます。*

## E1 — start from a name

> My own agent, Claude Code, starts from a name: research dot subetha-agents dot eth. It reads the name's records on Sepolia at one block: the endpoint to connect to, and the address whose key must sign for this agent.

*私自身の Agent（Claude Code）は、名前から始めます。research.subetha-agents.eth。Sepolia 上のこの名前のレコードを、1 つのブロックの時点で読みます。接続先のエンドポイントと、この Agent のために署名すべき鍵のアドレスです。*

## E2 — the mandate and the hire

> It writes a mandate: two paid APIs, at most 0.03 test USDC, two calls, thirty minutes. Then it hires the worker. Before anything is paid, the worker must sign its acceptance with that key.

*mandate を書きます。有料 API は 2 つ、上限 0.03 test USDC、呼び出し 2 回、30 分。そして worker を hire します。何かが支払われる前に、worker はその鍵で引き受けの署名をしなければなりません。*

## D1 — the session closes, the work goes on

> Now I close my agent's session. The work goes on. A requester program on my Mac, not a language model, checks each request against the mandate and signs only what fits.

*ここで私の Agent のセッションを閉じます。仕事は続きます。私の Mac 上の requester のプログラム（言語モデルではありません）が、要求を一つずつ mandate と照らし合わせ、収まるものにだけ署名します。*

## D2 — a worker hires a worker

> The worker asks to hire a worker of its own. The requester resolves that name too and checks both budgets before it signs anything.

*worker が、自分の worker を hire したいと求めます。requester はその名前も解決し、両方の予算を確かめてから署名します。*

## E3 — the requester's own record

> When I come back, my agent reads its own record. Every paid call has its on-chain payment, and each zkTLS proof was verified on my own machine. Every quoted value matches a verified response. The audit re-derives it all from saved evidence: no disagreements.

*戻ってくると、私の Agent は自分の記録を読みます。有料の呼び出しにはどれもオンチェーンの支払いがあり、zkTLS の証明はどれも私自身のマシンで検証されました。引用された値は、どれも検証済みの応答と一致。監査は保存された証拠からすべてを導き直し、食い違いはありません。*

*Cut A: 最初の文を "When the worker is done, my agent reads its own record."（worker が終わると、私の Agent は自分の記録を読みます）に替える。*

## S6 — a quoted value

> This quoted value matches a whole value in the verified response. It doesn't tell you how the agent reasoned.

*この引用された値は、検証済みの応答の中の値まるごとと一致します。Agent がどう推論したかは、これでは分かりません。*

## S9 — what is checked, and what is trusted

> This checks calls and quoted values, not whether an answer is true. SubEtha runs the witness and sees each call in plaintext; you trust it, and in proxy mode the network path to the provider. The ENS signature shows which key signed, not who runs the agent.

*これが確かめるのは呼び出しと引用された値で、答えが正しいかどうかではありません。立会人は SubEtha が運用し、各呼び出しを平文で見ます。利用者はそれを信頼し、proxy 方式では Provider までの通信路も信頼します。ENS の署名が示すのはどの鍵が署名したかで、誰がその Agent を動かしているかではありません。*

## S10 — what existed, what was built

> I'm the founder of SubEtha. The Router and its zkTLS existed before. During the hackathon I built the mandate and ledger, the witness gateway, the ENS-named worker, the requester toolkit and the audit.

*私は SubEtha の founder です。Router とその zkTLS は以前からありました。このハッカソンの間に、mandate と台帳、立会人のゲートウェイ、ENS 名の worker、requester のツールキット、監査を作りました。*

## S11 — try it

> Try it at demo dot subethalabs dot com slash hire. No wallet needed: resolve the name, choose the APIs, hire it. Or give your own agent the toolkit. Hire out the work, and keep your own record of what you paid for.

*demo.subethalabs.com/hire で試せます。ウォレットは要りません。名前を解決し、API を選び、hire する。あるいは、自分の Agent にツールキットを渡してください。仕事は hire して任せ、何に支払ったかの記録は自分の手元に持つ。*
