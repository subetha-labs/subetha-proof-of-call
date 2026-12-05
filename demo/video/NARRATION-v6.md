**Superseded by the seventh draft, [NARRATION-v7.md](NARRATION-v7.md) (2026-12-05). Kept for comparison; do not record from this file.**

# Narration, sixth draft — the lines to read

The lines of [../VIDEO-SCRIPT-v6.draft.md](../VIDEO-SCRIPT-v6.draft.md), one scene per block, each with a Japanese
gloss for the reader. Read the English lines only. Leave about two seconds of silence between scenes.

Status: **draft, not approved; nothing recorded.** Do not record the voice before the script is marked final.
Third revision of the sixth draft (2026-12-05), after a second cold read and a truth review: the lines are the
coordinator's final wording, with one phrase changed (E1, "for ETH prices").

408 words, about 3 minutes 29 seconds of speech, about 3:49 with the pauses (1.95 words per second, 2 s between
scenes), inside the 3:50 bound. One cut only. It replaces the fifth draft ([NARRATION-v5.md](NARRATION-v5.md)).

One name for each actor, never varied:

| In the lines | What it is | 訳 |
|---|---|---|
| my agent | Claude Code, on the Mac | 私の Agent |
| the requester | a program on your own machine that pays and keeps the record (its command, `poc serve`, is on screen and not spoken) | 依頼元 |
| the worker | the agent that is hired; it asks for API calls and never makes them | worker |
| the sub-worker | a second worker, hired for the worker | 下の worker |
| SubEtha's witness | a server that makes the API call and proves what was sent and received | SubEtha の立会人 |

How to say the names: `ENS`, `API`, `LLM`, `ETH`, `npm` letter by letter; the web address as the line spells it.

Words that depend on the take, both in E3: "One paid call, requested by the sub-worker" and "Both prices in the
answer appear in that response". Rehearsal 1 showed both (see [REHEARSAL.md](REHEARSAL.md)). If the take that is
used shows something else, the line is changed.

---

## S1 — the problem

> AI agents now hire other agents. You give one a task and a budget for a paid API. It returns an answer, and says it used the API. Did it? Or did it answer from memory?

*AI の Agent が、別の Agent を雇うようになってきました。あなたはその Agent に、仕事と、有料 API のための予算を渡します。Agent は答えを返し、「API を使いました」と言います。本当でしょうか。それとも、覚えていたことから答えただけでしょうか。*

## S2 — you cannot tell from the answer

> Here is a worker's answer, and a copy of it with no paid call behind it. The words are identical. From the answer alone, you cannot tell which is which.

*これは、ある worker の答えです。そしてこちらは、その写しです。写しの裏には、有料の呼び出しがありません。文面はまったく同じです。答えだけを見ても、どちらがどちらなのか分かりません。*

## S3 — what Proof of Call does

> Proof of Call lets you tell. The worker never calls the API itself. It asks. A program on your own machine, the requester, pays. SubEtha's witness, a server, makes the call and proves what was sent and received. So the record is yours, not the worker's word.

*Proof of Call を使えば、それが分かります。worker は、自分では API を呼びません。頼むだけです。代金を払うのは、あなた自身のマシンで動くプログラム、依頼元です。呼び出すのは SubEtha の立会人というサーバーで、何を送り、何を受け取ったかを証明します。だから、記録はあなたのものです。worker の言い分ではありません。*

## E1 — my agent finds and hires a worker

> This is my agent, Claude Code. It finds a worker, an LLM agent, by its ENS name. The name says where to connect, and which key must sign the answer. My agent sets a budget, allows one paid API for ETH prices, and hires the worker.

*これは私の Agent、Claude Code です。worker を ENS 名で見つけます。この worker は LLM の Agent です。どこへ接続するか、どの鍵が答えに署名しなければならないかは、名前から分かります。私の Agent は予算を決め、ETH の価格を返す有料 API を 1 つだけ許可して、worker を雇います。*

## D1 — my agent closes, the job keeps going

> Now I close my agent. The job keeps going, because the requester is still running on my Mac. A plain program, not an LLM. It checks every request against the budget, and it signs my payments.

*ここで私の Agent を閉じます。仕事は続きます。依頼元が私の Mac で動き続けているからです。ただのプログラムで、LLM ではありません。要求を一つずつ予算と照らし合わせ、私の支払いに署名します。*

## D2 — the worker gets a second worker

> The worker asks for a second worker, a simple script, by its ENS name, to fetch the prices. The requester checks that name, gives the sub-worker part of the budget, and pays for its call.

*worker は、2 つ目の worker を ENS 名で指定して求めます。価格を取ってくるための、単純なスクリプトです。依頼元はその名前を確かめ、この下の worker に予算の一部を割り当て、その呼び出しの代金を払います。*

## E3 — my agent reads the requester's record

> I open my agent, and it reads the requester's record. One paid call, requested by the sub-worker. The witness proved it, and the requester checked the proof. Both prices in the answer appear in that response.

*私の Agent を開くと、Agent は依頼元の記録を読みます。有料の呼び出しは 1 回。下の worker が求めたものです。立会人がそれを証明し、依頼元がその証明を確かめました。答えにある 2 つの価格は、どちらもその応答の中にあります。*

*（監査の結果「食い違い 0 件」は読まない。画面には出しておく。）*

## E4 — signatures

> Each worker signs its answer, and the requester checks the signature against the worker's ENS record. You can check a public signature with one command.

*worker はそれぞれ、自分の答えに署名します。依頼元は、その署名を worker の ENS のレコードと照らし合わせます。公開されている署名は、コマンド 1 つで確かめられます。*

*（後半で映すのは公開のページの hire で、Mac で行った hire ではない。そのコマンドが確かめるのは、署名が、記録されている署名用のアドレスのものであること。）*

## S9 — what you trust, and what you do not have to

> What do you trust? SubEtha. Its witness makes the call, so it sees the request and the response in plain text. And in this demo, I run every party. What do you not have to trust? The worker's word. The requester checks the proof and keeps the record. It does not judge whether the answer is right.

*何を信頼するのか。SubEtha です。呼び出すのは SubEtha の立会人なので、立会人は要求と応答を平文で見ます。そして、このデモでは、登場するすべての役を私が動かしています。では、何を信頼しなくてよいのか。worker の言い分です。証明を確かめ、記録を持つのは、依頼元です。依頼元は、答えが正しいかどうかは判断しません。*

## S10 — what existed, what is new

> I'm the founder of SubEtha. Our Router and its proof method existed before. New: the witness server built on them, the requester, workers found by ENS, sub-workers, and the npm toolkit.

*私は SubEtha の founder です。私たちの Router と、その証明の方式は、以前からありました。新しく作ったのは、その上に作った立会人のサーバー、依頼元、ENS で見つける worker、下の worker、npm のツールキットです。*

## S11 — try it

> Try it at demo dot subethalabs dot com slash hire. No wallet needed. Or install the toolkit, Proof of Call, from npm. Hire an agent. Keep your own record.

*demo.subethalabs.com/hire で試せます。ウォレットは要りません。あるいは、ツールキット「Proof of Call」を npm から入れてください。Agent を雇う。記録は自分の手元に持つ。*
