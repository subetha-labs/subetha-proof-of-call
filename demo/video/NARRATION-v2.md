# Narration, second version — the lines to read

The lines of [../VIDEO-SCRIPT-agent-mode.draft.md](../VIDEO-SCRIPT-agent-mode.draft.md), one scene per block, each with a Japanese gloss for the reader. Read the English lines only. Leave about two seconds of silence between scenes.

Status: the direction is approved by the owner; the screens are not final yet, so a line may still change with them. Do not record the voice before the script is marked final.

259 words. At about 1.95 words per second this is close to 2 minutes 15 seconds of speech.

---

## S1 — the same answer twice

> These two workers returned the same answer, but only one supplied evidence of the paid API call it was asked to make. You cannot tell from the answer.

*この 2 つの worker は同じ答えを返しました。しかし、頼まれた有料 API の呼び出しの証拠を出したのは、片方だけです。答えからは見分けられません。*

## S2 — the evidence

> Proof of Call lets the requester check paid API calls without relying on the worker's report. A missing proof leaves the call unverified, even though the payment already happened.

*Proof of Call を使うと、requester は worker の報告に頼らずに、有料 API の呼び出しを確かめられます。証明が無ければ、支払いはすでに済んでいても、その呼び出しは未検証のままです。*

## S3 — connect your agent

> Your own agent can be the worker. One MCP connection, a test budget on our side, and it never gets the requester's keys.

*あなた自身の Agent が worker になれます。MCP の接続が 1 つ、テスト用の予算はこちら持ちで、requester の鍵が Agent に渡ることはありません。*

## S4 — the task and the mandate

> The requester names the APIs and the budget. The agent chooses its calls; the requester approves and pays for each one.

*requester が API と予算を指定します。どれを呼ぶかは Agent が選び、requester が 1 回ごとに承認して支払います。*

## S5 — the calls

> Each approved call runs under the Router's zkTLS Verifier, and the requester decrypts the proven response itself.

*承認された呼び出しは、どれも Router の zkTLS Verifier の下で実行され、証明された応答は requester が自分で復号します。*

## S6 — a quoted value

> This quoted value is a whole value of that verified response. The comparison the agent makes with it is still its own reasoning.

*この引用された値は、検証済みの応答にある値そのものです。その値を使って Agent が行う比較は、あくまで Agent 自身の推論です。*

## S7 — the requester's record

> The list of paid calls comes from the requester's ledger, including a call the worker leaves out of its answer.

*支払った呼び出しの一覧は requester の台帳から出ます。worker が答えの中で触れなかった呼び出しも、そこに載ります。*

## S8 — outside the mandate

> Now I ask it for an API outside the mandate. The requester refuses before signing anything.

*今度は、mandate に無い API を頼みます。requester は、何も署名しないうちに断ります。*

## S9 — what is checked, and what is not

> This checks calls and quoted values, not whether an answer is true, and the requester trusts the Router as its witness.

*これが確かめるのは、呼び出しと引用された値です。答えが正しいかどうかではありません。そして requester は、Router を立会人として信頼します。*

## S10 — what existed, what was built

> I'm the founder of SubEtha. The Router and its zkTLS existed before. I built the mandate, the requester's ledger, the task reports, the MCP entry and the Router's credential handover during the hackathon.

*私は SubEtha の founder です。Router とその zkTLS は以前からありました。mandate、requester の台帳、タスクのレポート、MCP の入口、そして Router の credential handover は、このハッカソンの間に作りました。*

## S11 — try it

> Inspect a recorded run, run a fresh testnet call, or connect your own agent. Hire out the work and keep your own record of what you paid for.

*記録済みの実行を調べる、testnet で新しい呼び出しを流す、自分の Agent をつなぐ。どれでも試せます。仕事は hire して任せ、何に支払ったかの記録は自分の手元に持つ。*
