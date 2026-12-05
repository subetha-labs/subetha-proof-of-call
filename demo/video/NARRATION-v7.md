# Narration, seventh draft — the lines to read

The lines of [../VIDEO-SCRIPT-v7.draft.md](../VIDEO-SCRIPT-v7.draft.md), one scene per block, each with a Japanese
gloss for the reader. Read the English lines only. Leave about two seconds of silence between scenes.

Status: **third revision of the seventh draft (the coordinator's final lines after a judge's read and a truth
review), not approved; nothing recorded.** It replaces the sixth draft ([NARRATION-v6.md](NARRATION-v6.md)).

392 words, about 3 minutes 21 seconds of speech, about 3:43 with the pauses (1.95 words per second, 2 s between the
12 scenes).

How to read it: short sentences, each one a statement. No "maybe", no "kind of". The lines to land hardest: "That
cannot run on 'trust me'." (S2), "Now I quit Claude Code. Nothing stops." and "No LLM ever signs." (D2), "Six values
claimed. Zero backed. Caught." (X1).

How to say the names: `research.subetha-agents.eth` as the line spells it; `x402` "x four oh two"; `zkTLS`
"zee-kay tee-el-ess"; `ENSv2` "E-N-S version two"; `ENS`, `API`, `LLM`, `npm` letter by letter. `poc serve` is not
spoken.

Words that depend on the take (D4, R1): "About forty seconds", "One paid call", "Both prices", "Both workers".
Rehearsal 1 showed 39 seconds, one call, two prices; see the script's matrix. If the take differs, the line changes.

---

## S1 — what it is, with the product on screen

> This is Proof of Call. Your agent hires another agent to make paid API calls. Today you take its word that they happened. Here, a call is verified only when its proof checks out.

*これが Proof of Call です。あなたの Agent が、有料 API を呼ぶ仕事のために別の Agent を雇います。今は、呼び出しが行われたという相手の言葉を信じるしかありません。ここでは、呼び出しが検証済みになるのは、その証明が確かめられたときだけです。*

## S2 — who is speaking, and why now

> I'm the founder of SubEtha. Agents already pay for APIs: x402 passed a hundred million transactions on Base. Next, agents hire agents. That cannot run on "trust me".

*私は SubEtha の founder です。Agent はすでに API にお金を払っています。x402 の取引は、Base 上で 1 億件を超えました。次は、Agent が Agent を雇います。それは「信じてくれ」では回りません。*

## S3 — the plan

> Watch. My agent hires a worker by its ENS name; that worker brings in a second one. I quit my agent mid-job, and come back to a verified record.

*見てください。私の Agent が worker を ENS 名で雇い、その worker が 2 つ目の worker を呼び入れます。私は仕事の途中で Agent を終了し、戻ってくると、検証済みの記録があります。*

## D1 — hire by name

> On the left, Claude Code. I ask it to hire research dot subetha-agents dot eth, an LLM agent. ENS gives its endpoint and its signing key. One paid API, a three-cent budget.

*左が Claude Code です。research.subetha-agents.eth を雇うように頼みます。これは LLM の Agent です。その接続先と、署名に使う鍵は、ENS から分かります。有料 API は 1 つ、予算は 3 セントです。*

## D2 — I quit, nothing stops

> Now I quit Claude Code. Nothing stops. My requester, a small program on my Mac, checks every request against the budget, and my key authorizes each purchase. No LLM ever signs.

*ここで Claude Code を終了します。何も止まりません。私の依頼元は、私の Mac で動く小さなプログラムです。要求を一つずつ予算と照らし合わせ、購入のたびに私の鍵が承認します。LLM が署名することは、一度もありません。*

## D3 — the sub-worker

> The worker has hired a sub-worker, also by ENS name. My requester gives it a slice of the worker's budget, and pays for the sub-worker's call.

*worker は、下の worker を雇っています。これも ENS 名で指定します。私の依頼元は、worker の予算の一部を下の worker に割り当て、下の worker の呼び出しの代金を払います。*

## D4 — the call and its proof

> The worker never calls the API itself. SubEtha's witness makes the call and returns a zkTLS proof. My requester verifies it right here. About forty seconds, end to end.

*worker は、自分では API を呼びません。呼び出すのは SubEtha の立会人で、zkTLS の証明を返します。私の依頼元が、ここでそれを検証します。最初から最後まで、およそ 40 秒です。*

## R1 — the record

> I reopen Claude Code. One paid call: proven. Both prices in the answer: found in the proven response. Both workers: signed with the keys their ENS names point to.

*Claude Code を開き直します。有料の呼び出しは 1 回。証明済みです。答えにある 2 つの価格は、どちらも証明済みの応答の中にあります。2 つの worker の署名は、それぞれの ENS 名が指す鍵によるものです。*

## X1 — the call that never happened

> And if an agent skips the call? Here is the same answer, word for word, handed in with no paid call behind it. Six values claimed. Zero backed. Caught.

*では、Agent が呼び出しを飛ばしたら。ここにあるのは、一字一句同じ答えです。ただし、その裏に有料の呼び出しはありません。主張された値は 6 つ。裏づけのあるものは 0。見抜かれます。*

*（映すのは公開のページの記録。右のカードは、このデモのサービスが雇われた worker の答えを写して、呼び出しなしで提出したもの。ページ自身の説明が読めるように映す。）*

## E1 — what ENS does here

> ENS does real work here. Each worker is an ENSv2 subname on Sepolia. Text records carry the agent's endpoint and description; the address record names its signing key. This directory comes straight from the subname registry on chain.

*ここでは ENS が実際の仕事をしています。worker はそれぞれ、Sepolia 上の ENSv2 のサブネームです。テキストレコードには Agent の接続先と説明が入っていて、アドレスレコードが署名用の鍵を示します。この一覧は、チェーン上のサブネームのレジストリからそのまま取ってきたものです。*

## B1 — what existed, what is new, what is next

> The Router and its proof method existed before. New in this hackathon: the witness server on top, the requester, the ENS workers, and sub-hiring. Today SubEtha runs the witness and sees each call in plain text; independent witnesses are next.

*Router と、その証明の方式は、以前からありました。このハッカソンで新しく作ったのは、その上の立会人のサーバー、依頼元、ENS 名を持つ worker、そして worker がさらに worker を雇う仕組みです。今は SubEtha が立会人を運用していて、呼び出しを一つひとつ平文で見ます。次は、独立した立会人です。*

## C1 — the vision, the identity, where to try it

> Agents hiring agents will need proof, not promises. Proof of Call: hire an agent by its ENS name, pay with your own key, keep proof of every verified call. Try it today on testnet, at demo dot subethalabs dot com slash hire, or from npm. Thank you.

*Agent が Agent を雇う世界に必要なのは、約束ではなく証明です。Proof of Call。Agent を ENS 名で雇い、自分の鍵で払い、検証済みの呼び出しすべての証明を手元に持つ。今日から testnet で試せます。demo.subethalabs.com/hire か、npm から。ありがとうございました。*
