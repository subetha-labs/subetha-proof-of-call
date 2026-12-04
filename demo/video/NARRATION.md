# Narration — the lines to read

The same lines as [../VIDEO-SCRIPT.md](../VIDEO-SCRIPT.md), one scene per block, each with a Japanese gloss for the reader. Read the English lines only. Leave about two seconds of silence between scenes.

406 words. At about 1.95 words per second this is close to 3 minutes 30 seconds of speech.

---

## C1 — title

> This is SubEtha Proof of Call.

*SubEtha Proof of Call を紹介します。*

## C2 — the problem

> AI agents are starting to hire other agents. Today, that means handing over money and trusting a report. Did the worker really call the paid API? From the report alone, the hiring agent cannot tell.

*AI Agent が別の Agent を hire し始めています。いまは、お金を渡して、報告を信じるしかありません。worker は本当に有料 API を呼んだのか。報告だけでは、hire した側には分かりません。*

## C3 — how it works

> I'm the founder of SubEtha, and I built Proof of Call for this hackathon. The requester writes a mandate: which paid API, and how much. It pays through the SubEtha Router. The worker calls the API under the Router's zkTLS Verifier. So the call can be checked afterwards. And the requester's keys never go to the worker.

*私は SubEtha の founder で、このハッカソンで Proof of Call を作りました。requester は mandate を書きます。どの有料 API を、いくらまで使うか。支払いは SubEtha Router を通します。worker は Router の zkTLS Verifier の下で API を呼びます。だから呼び出しを後から確かめられます。そして requester の鍵は worker に渡りません。*

## D1 — the mandate

> On the left is the requester. Its mandate allows one API, with a cap per call, a cap in total, and three calls in fifteen minutes. The task: report the ETH mark price.

*左が requester です。mandate が許すのは 1 つの API で、1 回あたりの上限、合計の上限、15 分のうちに 3 回まで、と決めています。task は、ETH の mark price を報告することです。*

## D2 — the refused call

> First, it tries an API outside the mandate. Refused, before anything is signed. No payment was made.

*まず、mandate に無い API を試します。署名の前に拒否されました。支払いは起きていません。*

## D3 — the allowed call

> Now the allowed call. The requester gets a quote from the Router, checks it against the mandate, and only then signs: a real x402 payment on Base Sepolia. The Router issues one payment credential and starts a Verifier. This is all the worker receives. No wallet key.

*次は許可された呼び出しです。requester は Router から見積もりを取り、mandate と照合し、その後で初めて署名します。Base Sepolia 上の実際の x402 の支払いです。Router は支払いの credential を 1 つ発行し、Verifier を起動します。worker が受け取るのはこれだけです。ウォレットの鍵はありません。*

## D4 — the worker

> On the right is the worker. It calls the API through the Verifier, produces a zkTLS proof of that session, and reports the price.

*右が worker です。Verifier を通して API を呼び、そのセッションの zkTLS の証明を作り、価格を報告します。*

## D5 — the verdict

> The requester does not ask the worker if it worked. It asks the Router, and decrypts the proven response with its own key. Verified: true. The right API, status 200, and the report refers to that response.

*requester は、うまくいったかを worker には聞きません。Router に聞き、証明された応答を自分の鍵で復号します。Verified: true。正しい API、ステータス 200、そして報告はその応答を指しています。*

## D6 — the worker that skips the API

> Now a worker that skips the API and just writes a report. Verified: false. There is no proof, so the work is not accepted. The ledger shows two calls paid, one proven.

*今度は、API を呼ばずに報告だけを書く worker です。Verified: false。証明が無いので、仕事は受け入れられません。ledger には、支払った呼び出しが 2 回、証明されたのは 1 回、と出ています。*

## R1 — the report and the two payments

> Here is the same run as one page: the requester's report. One call refused before payment, one verified, one not. Every check is listed, with the two payments on Base Sepolia: requester to Router, then Router to the API.

*同じ実行を 1 ページにまとめたものです。requester のレポートです。支払いの前に拒否された呼び出しが 1 回、検証された呼び出しが 1 回、検証されなかった呼び出しが 1 回。確認した項目がすべて並び、Base Sepolia 上の 2 つの支払いも載っています。requester から Router へ、次に Router から API へ。*

## C4 — what existed, what was built

> The Router and its zkTLS Verifier existed before this hackathon. Everything between the two agents, I built during the event: the mandate, the hand-off, the verdict. I also added a new entry to the public Router.

*Router と zkTLS Verifier は、このハッカソンの前からありました。2 つの Agent の間にあるものは、すべて会期中に作りました。mandate、受け渡し、verdict です。公開の Router にも、新しい入口を 1 つ足しました。*

## H1 — the live entry

> A standard x402 client pays the Router and receives a payment credential for the API. It is live on testnet. The repository has a forty-line client, so you can run it yourself.

*標準の x402 クライアントが Router に支払い、API 用の支払いの credential を受け取ります。testnet で稼働中です。リポジトリに 40 行のクライアントがあるので、ご自身で実行できます。*

## C5 — closing

> Hire an agent. Name the API. Verify the call. Thank you.

*Agent を hire する。API を指定する。呼び出しを検証する。ありがとうございました。*
