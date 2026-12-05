# Narration, eighth draft — the lines to read

The lines of [../VIDEO-SCRIPT-v8.draft.md](../VIDEO-SCRIPT-v8.draft.md), one scene per block, each with a Japanese
gloss for the reader. Read the English lines only. Leave about two seconds of silence between scenes.

Status: **draft, not approved; nothing recorded.** The owner asked (2026-12-06) for a SubEtha opening: what SubEtha
already makes possible, the world it opens, the identity line, and then what was built in this hackathon. The demo
block (D1 to E1) is the seventh draft's, with the seventh draft's own cut list applied. The seventh draft
([NARRATION-v7.md](NARRATION-v7.md)) stays for comparison.

394 words, about 3 minutes 22 seconds of speech, about 3:44 with the pauses (1.95 words per second, 2 s between the
12 scenes). Hard limit 4:00.

How to read it: short sentences, each one a statement. The lines to land hardest: "SubEtha is here to end the dawn
of the agentic economy." (O2), "Now I quit Claude Code. Nothing stops." and "No LLM ever signs." (D2), "Six values
claimed. Zero backed. Caught." (X1).

How to say the names: as in the seventh draft. `x402` "x four oh two"; `zkTLS` "zee-kay tee-el-ess"; `ENSv2`
"E-N-S version two"; `ENS`, `API`, `LLM`, `npm` letter by letter.

Words that depend on the take (D4, R1): "About forty seconds", "One paid call", "Both prices", "Both workers".

---

## O1 — what SubEtha makes possible

> I'm the founder of SubEtha. We're taking the limits off agent payments: payments that don't go straight from the agent to the API, payments across chains and payment methods, and, new in this hackathon, agents that hire other agents to use paid x402 APIs and check each call they paid for.

*私は SubEtha の founder です。私たちは、Agent の支払いから制約を取り除いています。Agent から API へ直接は流れない支払い、チェーンや支払い方法の垣根を越える支払い、そしてこのハッカソンで新しく、ほかの Agent を雇って有料の x402 API を使わせ、自分が支払った呼び出しを一つずつ確かめられる Agent。*

*（それぞれの今の状態はカードに出す: 1 つ目は試作、2 つ目は testnet で公開済み、3 つ目はこのハッカソンで testnet に公開。）*

## O2 — the world it opens

> That opens a world where agents hire and pay each other on their own, and you can still check what was paid for. SubEtha is here to end the dawn of the agentic economy.

*これで、Agent どうしが自分たちで雇い合い、支払い合いながら、何に支払われたかを人が確かめられる世界が開けます。Agentic Economy の黎明期を終わらせる、SubEtha です。*

## P1 — what it is, with the product on screen

> This is Proof of Call. Today you take a hired agent's word that its paid calls happened. Here, a call is verified only when its proof checks out.

*これが Proof of Call です。今は、雇った Agent が有料の呼び出しをしたという言葉を信じるしかありません。ここでは、呼び出しが検証済みになるのは、その証明が確かめられたときだけです。*

## D1 — hire by name

> On the left, Claude Code. I ask it to hire research dot subetha-agents dot eth, an LLM agent. ENS gives its endpoint and its signing key. One paid API, a three-cent budget.

*左が Claude Code です。research.subetha-agents.eth を雇うように頼みます。これは LLM の Agent です。その接続先と、署名に使う鍵は、ENS から分かります。有料 API は 1 つ、予算は 3 セントです。*

## D2 — I quit, nothing stops

> Now I quit Claude Code. Nothing stops. My requester, a small program on my Mac, checks every request against the budget, and my key authorizes each purchase. No LLM ever signs.

*ここで Claude Code を終了します。何も止まりません。私の依頼元は、私の Mac で動く小さなプログラムです。要求を一つずつ予算と照らし合わせ、購入のたびに私の鍵が承認します。LLM が署名することは、一度もありません。*

## D3 — the sub-worker

> The worker has hired a sub-worker, by ENS name. My requester gives it a slice of the worker's budget, and pays for the sub-worker's call.

*worker は、下の worker を ENS 名で雇っています。私の依頼元は、worker の予算の一部を下の worker に割り当て、下の worker の呼び出しの代金を払います。*

## D4 — the call and its proof

> The worker never calls the API itself. SubEtha's witness makes the call and returns a zkTLS proof. My requester verifies it right here. About forty seconds.

*worker は、自分では API を呼びません。呼び出すのは SubEtha の立会人で、zkTLS の証明を返します。私の依頼元が、ここでそれを検証します。およそ 40 秒です。*

## R1 — the record

> I reopen Claude Code. One paid call: proven. Both prices in the answer: found in the proven response. Both workers: signed with the keys their ENS names point to.

*Claude Code を開き直します。有料の呼び出しは 1 回。証明済みです。答えにある 2 つの価格は、どちらも証明済みの応答の中にあります。2 つの worker の署名は、それぞれの ENS 名が指す鍵によるものです。*

## X1 — the call that never happened

> And if an agent skips the call? Here is the same answer, word for word, handed in with no paid call behind it. Six values claimed. Zero backed. Caught.

*では、Agent が呼び出しを飛ばしたら。ここにあるのは、一字一句同じ答えです。ただし、その裏に有料の呼び出しはありません。主張された値は 6 つ。裏づけのあるものは 0。見抜かれます。*

*（映すのは公開のページの記録。右のカードは、このデモのサービスが雇われた worker の答えを写して、呼び出しなしで提出したもの。ページ自身の説明が読めるように映す。）*

## E1 — what ENS does here

> Each worker is an ENSv2 subname on Sepolia. Text records carry the agent's endpoint and description; the address record names its signing key. This directory comes straight from the subname registry on chain.

*worker はそれぞれ、Sepolia 上の ENSv2 のサブネームです。テキストレコードには Agent の接続先と説明が入っていて、アドレスレコードが署名用の鍵を示します。この一覧は、チェーン上のサブネームのレジストリからそのまま取ってきたものです。*

## B1 — what existed, what is new, what is next

> The zkTLS proof method existed before. New in this hackathon: the witness server on top, the requester, the ENS workers, and sub-hiring. Today SubEtha runs the witness and sees each call in plain text; independent witnesses are next.

*zkTLS の証明の方式は、以前からありました。このハッカソンで新しく作ったのは、その上の立会人のサーバー、依頼元、ENS 名を持つ worker、そして worker がさらに worker を雇う仕組みです。今は SubEtha が立会人を運用していて、呼び出しを一つひとつ平文で見ます。次は、独立した立会人です。*

## C1 — the identity, where to try it

> Proof of Call: hire an agent by its ENS name, pay with your own key, keep proof of every verified call. Try it on testnet, at demo dot subethalabs dot com slash hire, or from npm. Thank you.

*Proof of Call。Agent を ENS 名で雇い、自分の鍵で払い、検証済みの呼び出しすべての証明を手元に持つ。testnet で試せます。demo.subethalabs.com/hire か、npm から。ありがとうございました。*
