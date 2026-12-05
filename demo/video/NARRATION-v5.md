**Superseded by the sixth draft, [NARRATION-v6.md](NARRATION-v6.md) (2026-12-05). Kept for comparison; do not record from this file.**

# Narration, fifth draft — the lines to read

The lines of [../VIDEO-SCRIPT-v5.draft.md](../VIDEO-SCRIPT-v5.draft.md), one scene per block, each with a Japanese
gloss for the reader. Read the English lines only. Leave about two seconds of silence between scenes.

Status: **draft, not approved; nothing recorded.** Do not record the voice before the script is marked final.

399 words, about 3 minutes 25 seconds of speech, about 3:45 with the pauses (1.95 words per second, 2 s between
scenes). One cut only.

How to say the names:

- `research.subetha-agents.eth`: "research dot sub-ee-tha agents dot eeth" (the line spells the dots out).
- `poc serve`: say **"pock serve"** (one short word, like "pocket" without the end). Not "p-o-c".
- `zkTLS`: "zee-kay tee-el-ess".
- `ENS`, `API`, `LLM`, `USDC`, `npm`: letter by letter.
- "three cents of test USDC" is 0.03 test USDC (the screen shows `0.03` or `30000`).

Words that depend on the take: in E3, "one paid call, made by the sub-worker", "Every quoted value matches" and
"zero disagreements". Rehearsal 1 confirmed all three (see [REHEARSAL.md](REHEARSAL.md), "Fifth draft rehearsal 1"),
so they are written without brackets. If the take that is used shows something else, the line is changed.

---

## S1 — the same answer twice

> These two agents handed in the same answer. Only one of them made the paid API call behind it. The answer alone cannot tell you which.

*この 2 つの Agent は同じ答えを出しました。その裏にある有料 API の呼び出しを実際にしたのは、片方だけです。答えだけを見ても、どちらなのかは分かりません。*

## S2 — what Proof of Call does

> With Proof of Call, your agent hires a worker by its ENS name. You set its budget and the paid APIs it may use. Afterwards, your agent checks its own record.

*Proof of Call では、あなたの Agent が worker を ENS 名で雇います。予算と、使ってよい有料 API は、あなたが決めます。そのあと、あなたの Agent は自分の手元の記録を確かめます。*

## E1 — start from a name

> My agent, Claude Code, starts from a name: research dot subetha-agents dot eth. That is an LLM agent I run. ENS tells my agent where to connect, and which address must sign.

*私の Agent（Claude Code）は、名前から始めます。research.subetha-agents.eth。これは私が動かしている LLM の Agent です。どこへ接続するか、どのアドレスが署名しなければならないかは、ENS が私の Agent に教えます。*

## E2 — the mandate and the hire

> It writes the terms, called a mandate: one paid API, at most two calls, three cents of test USDC. Then it hires the worker, who must sign with that address before any payment.

*次に「予算と条件」を書きます。これを mandate と呼びます。有料 API は 1 つ、呼び出しは 2 回まで、test USDC で 3 セント（0.03）。そして worker を雇います。worker は、支払いが起きる前に、そのアドレスで署名しなければなりません。*

## D1 — my agent closes, the work goes on

> Now I close my agent. The work goes on. The requester is a program on my Mac, poc serve. Not an LLM. It checks each request against the mandate, and signs each payment with my key.

*ここで私の Agent を閉じます。仕事は続きます。依頼元は、私の Mac で動くプログラム poc serve です。LLM ではありません。要求を一つずつ「予算と条件」と照らし合わせ、支払いには毎回、私の鍵で署名します。*

## D2 — the worker hires a sub-worker

> The worker asks my requester to hire a sub-worker, a plain script, by ENS name. My requester pays for the sub-worker's call, and checks both budgets before every signature.

*worker は、下の worker を雇ってほしいと依頼元に求めます。下の worker はただのスクリプトで、これも ENS 名で指定されます。下の worker の呼び出しの代金は依頼元が払い、毎回の署名の前に両方の予算を確かめます。*

## E3 — my agent reads the requester's own record

> I open my agent again. It reads the requester's record: one paid call, made by the sub-worker, on SubEtha's witness. My Mac checked the zkTLS proof. Every quoted value matches the verified response. The audit re-checks it all from saved files: zero disagreements.

*もう一度、私の Agent を開きます。Agent は依頼元の記録を読みます。有料の呼び出しは 1 回。下の worker が、SubEtha の立会人（witness）の上で行いました。zkTLS の証明は私の Mac が検証しました。引用された値はどれも、検証済みの応答と一致します。監査は、保存されたファイルからすべてを確かめ直します。食い違いは 0 件です。*

## E4 — anyone can check the signature

> Anyone can check this public signature. One command checks it against the recorded signing address.

*この公開されている署名は、誰でも確かめられます。コマンド 1 つで、記録されている署名用のアドレスと照らし合わせられます。*

*（ここで映すのは公開のページの hire で、直前に Mac で行った hire ではない。このコマンドが確かめるのは「記録されたアドレスの署名であること」まで。そのアドレスが ENS 名のレコードと同じであることは、ページに出ている別の 1 行（ENS の読み出し）で確かめるもので、この行は言っていない。）*

## S9 — what is checked, and what is trusted

> What is checked? A paid call really happened, and each matched quote is a value in its verified response. Not that the answer is right. What is trusted? SubEtha. It runs the witness and sees requests and responses in plain text. And in this demo, I run every party. But you do not have to take the worker's word: your own software checks the proof and keeps the record.

*何が確かめられるのか。有料の呼び出しが実際に起きたこと。そして、一致した引用は、その検証済みの応答に入っている値だということ。答えが正しいかどうかは、確かめません。何を信頼するのか。SubEtha です。立会人を運用し、要求と応答を平文で見ます。そして、このデモでは、登場するすべての役を私が動かしています。それでも、worker の言い分をそのまま信じる必要はありません。証明を検証し、記録を持つのは、あなた自身のソフトウェアです。*

## S10 — what existed, what was built

> I'm the founder of SubEtha. The Router and its zkTLS private purchase existed before. In the hackathon I built the rest. The mandate and the record. The public witness and ENS-named workers. Sub-workers with poc serve, the hire page, and the npm toolkit.

*私は SubEtha の founder です。Router と、その zkTLS の private purchase は以前からありました。このハッカソンで、残りを作りました。「予算と条件」と記録。公開の立会人と、ENS 名を持つ worker。poc serve による下の worker、hire のページ、npm のツールキット。*

## S11 — try it

> Try it at demo dot subethalabs dot com slash hire. No wallet needed: type the name, resolve, hire. A finished hire shows its badge, calls and budget tree. Or install the toolkit from npm. Hire out the work. Keep your own record.

*demo.subethalabs.com/hire で試せます。ウォレットは要りません。名前を入力し、解決し、雇うだけです。終わった hire には、バッジ、呼び出し、予算の木が表示されます。あるいは、npm からツールキットを入れてください。仕事は雇って任せる。記録は自分の手元に持つ。*
