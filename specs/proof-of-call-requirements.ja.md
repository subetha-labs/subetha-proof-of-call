# API を指定した Agent 間の委託と、zkTLS による事後検証（Proof of Call）要件定義 v1.1（下書き）

対象: worktree `subetha-router/credential-handover`（branch `task/credential-handover`）。要件フェーズの成果物であり、設計・実装は含まない。
オーナーの依頼（2026-12-04）: 「Router の今回の対応が終われば、本来の、Agent が他の Agent に利用する API を指定したうえでタスクを依頼して、その API を利用したことを後から zkTLS で検証できるようにするという部分を進めて欲しい」。
ハッカソン（ETHGlobal Agentic Markets）の期間中で、通常の確認では止めないという指示なので、**判断の要る点には既定を置き、【決定(既定)】として記録する。オーナーはどれも覆せる**。testnet だけ。
v1 は Codex（`gpt-6-astra`、CLI、`.claude_workflow/local/ad-req-review1.md`）の独立レビューで **REVISE**（must-fix 4、should-fix 3。役割の分け方そのものは成り立つとの評価）。v1.1 は全件を反映した（§10）。再レビューはしていない。
印: 【事実】出典付き（Router は branch `task/credential-handover`、lab は `subetha-zktls-router` の `origin/main` `2e51fbb`）。【決定】オーナーが決めたこと。【決定(既定)】本書が置いた既定。【提案】本書の案。【未確認】確かめていない。

## 0. 目的と範囲

**目的**: 発注元の Agent A が、受託の Agent B に「この API を使ってこの仕事を」と依頼し、**B がその API を実際に呼んだこと**を、A が B の申告に頼らずに確かめられるようにする。API の利用料は A が認めた範囲でだけ A の資金から出る。A の鍵は B に渡さない。

| # | 内容 | ハッカソンのスライス |
|---|---|---|
| S-1 | A が API（host・path・メソッド）と上限額を決め、1 回の呼び出しごとに Router への支払いを自分で署名する | 対象 |
| S-2 | B が Router の Verifier と一緒に TLS セッションを実行し、証明（bundle）を作る | 対象 |
| S-3 | A が Router から直接、検証の結果（`delivered_private`）を読む。A が証明された応答を自分の鍵で復号する | 対象 |
| S-4 | 対象の API は **公開の GET**（応答本文 ≤ 704 B、`Content-Length`、TLS 1.2）で、上流が x402（EVM、Base Sepolia の USDC） | 対象 |
| S-5 | A・B・Router が**同じホストの別プロセス** | 対象 |
| S-6 | B が別のマシンにいる構成（Verifier の公開） | 対象外（§4 D-d4） |
| S-7 | 秘匿本文の POST（lab の `/select` 契約の Provider に限る） | 対象外（自社 Provider C/F でだけ成り立つ。次） |
| S-8 | Router が署名する受領証（第三者に持ち運べる証拠）、A が Verifier を自分で動かす構成 | 対象外 |
| S-9 | B への仕事の報酬の支払い、通算の予算を Router が持つこと、`@subetha/payer` の対応、hosted Router での秘匿購入の有効化 | 対象外 |
| S-10 | 新しい「署名を返す口」（credential handover）と zkTLS の検証の組み合わせ | 対象外（§4 D-d6） |

## 1. これまでの決定と、この要件との関係

- 【決定】（2026-12-04、`docs/credential-handover-requirements.md` D-1〜D-8）Router は上流を実行せず上流用の署名を返す口を足す; ハッカソンでは上流が x402 だけ; 買い手は zUSDC か Base Sepolia の USDC で払う; 既存の経路は残す。
- 【事実】秘匿購入（zkTLS）は、もともと「Router は上流へ送らずに署名を 1 件発行し、要求は買い手側の executor が実行する」形で、今回の委託はこの**既存の経路**の役割を A と B に分けるもの（`docs/zktls-router-design.md` §1）。
- 【事実】新しい口（handover）は、発行した署名が使われたこと・応答が届いたことを**検証しない**（同要件 SR-H3）。「API を呼んだことを確かめる」には秘匿購入の Verifier と attest が要る。
- したがって本書は handover の実装に依存しない。共有するのは考え方（Router は上流を叩かない）だけ。

## 2. 前提の事実

- **秘匿購入の流れ**【事実】: intent（買い手が作る封筒）→ quote → 受信の支払い → Router が送信の署名を 1 件発行して Verifier を起動 → executor が TLS セッション → bundle → attest → `delivered_private` → record → 復号（`docs/zktls-router-design.md` §1・§2）。
- **TLS の型**【事実】: 既定は proxy 型（executor は Verifier にだけ接続し、Verifier が固定した宛先の Provider へ接続して暗号文を中継する）。`private.mpcProfiles` に載せたプロファイルだけ MPC 型（executor が Provider へ直接接続し、Verifier と 2 者計算）
  （`docs/zktls-router-proxy-requirements.md` FR-X01、`src/config.ts` の `tlsModeOf`）。proxy 型の主張は「Router↔Provider の経路を信頼する」前提が 1 つ多い（同 SR-X2）。
- **executor は復号鍵を要らない**【事実】: `payer-keygen` だけが Grumpkin の秘密鍵を作り、`executor-prove` は注文の `payer_pk` に宛てて応答を暗号化するだけ。`payer-decrypt` だけが秘密鍵を使い、bundle を検証してから復号する（lab `phase3/runner/src/main.rs:176-272, 730-783, 1020-1103`）。
  一方、**executor は応答の平文を見る**（`private/secret.json` の `payload_hex`。`phase3/runner/src/types.rs:100`）。支払いヘッダ（bearer）も executor が送る。
- **GET は私的な入力を持たない**【事実】: GET の `payer-keygen` は本文を取らず、`executor-session`・`executor-prove` は `--request-private` を拒む（同 `main.rs:187-200, 595-598, 740-741`）。
- **Verifier は loopback 専用**【事実】: Router の設定は `verifierListen` を `127.0.0.1:0` に固定し（`src/config.ts`）、lab のバイナリも `verifier-serve` の listen と `executor-session` の接続先を loopback に限る（同 `main.rs:447, 584`）。受入も Router と Payer を同一ホストで行っている（`docs/zktls-router-acceptance.md` §1）。
- **lab は委任実行を主張していない**【事実】: `phase5/DESIGN.md` の "Not claimed" に "offline delegated execution"。同文書は executor を "Payer-owned" としている。
- **hosted では無効**【事実】: 公開中の Router に秘匿購入の設定は無い（`docs/DEPLOY.md` 2026-11-21 の記録）。
- **第三者 Provider の条件**【事実】: 公開 GET だけ; 有料応答は `HTTP/1.1 200 OK`・`Content-Length` 1 つ・本文 1..=704 B・TLS 1.2 の 2 suite・領収ヘッダの payer が Router の送信鍵。応答の大きさは払うまで分からない（`docs/zktls-router-thirdparty.md` §1）。
  実績（testnet、2026-10-22、MPC 型）: tollbooth `/hello`（326 B）・fx・shelf が `delivered_private`、joke は 938 B で不成立（同 §9・§9.1）。proxy 型の実績は自社 Provider C・F（2026-10-26。`docs/zktls-router-acceptance.md` §12.3）。
- **証拠は無署名、読めるのは持ち主だけ**【事実】: release 文書は無署名（`docs/zktls-router-requirements.md` FR-Z21）。status・attest・record は「所有 principal + `ownerKey`」を要り、第三者向け・読み取り専用の口は無い（同 FR-Z19、`src/http/app.ts`）。Router が署名する受領証は別増分のまま未着手（`docs/zktls-router-proxy-requirements.md` §3 P4）。
- **承認対象と束縛**【事実】: intent は host・443・path・メソッド・`payer_pk`・`order_id`（64 hex）と、`outbound.{payTo, maxAmount}`・`inbound.maxTotal` を持ち、Router は quote でこれらを上流の条件と照合する。受信の offer の `routeBinding` は `intentSha256` を含む（`docs/zktls-router-design.md` §3.1・§5.1）。
  秘匿プロファイルの x402 受信は nonce 束縛が有効で、ある quote のための受信の署名は別の quote で通らない（`src/adapters/inbound/x402.ts`、`src/main.ts` の動的・秘匿の実体）。
- **一意性**【事実】: 1 つの intent につき発行 1 回、1 つの受信支払いにつき発行 1 回（FR-Z06）。発行後の失敗は耐久的な `unknown`、返金・再署名なし（FR-Z09）。
- **払い手ごとの許可リスト・予算は無い**【事実】: `private.profiles` は運用者の allowlist、上流の URL は deny list のみ。Router の `budget` は運用者自身の支出上限（`src/core/budget.ts`）。
- **無人の承認の仕組みは無い**【事実】: `@subetha/payer` は購入ごとに人の dialog を要り、envelope 承認（`docs/agent-payer-requirements.md` FR-A17）は未実装、秘匿購入にも未対応（`packages/payer/README.md`）。秘匿購入の道具 `tools/private-payer.ts` は 1 プロセスが資金の鍵・復号鍵・bearer を持ち、人が `--approve` で再実行する。

## 3. 役割と流れ

### 3.1 役割と鍵【決定(既定)】

| 当事者 | 持つもの | すること |
|---|---|---|
| **A（発注元）** | 資金のウォレットの鍵; Grumpkin の鍵（`payer-keygen`）; `ownerKey`; 委任条件（mandate）と発注の台帳 | intent を作る; quote; 条件の検査; 受信の支払いに署名; purchase; B に実行を渡す; attest; status・record を Router から読む; `payer-decrypt` |
| **B（受託）** | 何の鍵も持たない。受け取るのは最終注文（支払いヘッダを含む）と Verifier の接続先だけ | `executor-session`（TLS セッション）→ `executor-prove` → bundle と仕事の成果物を A に返す |
| **Router** | 受信の受取先; 送信の鍵; Verifier | 既存の秘匿購入のまま（受信の成立 → 署名を 1 件発行 → Verifier → attest の検証 → 記録） |
| **Provider** | — | 既存のまま（有料要求に 200 と領収） |

- **Router の API を呼ぶのは A だけ**。B は Router の principal も `ownerKey` も持たない。B が触れるのは Verifier の loopback の接続先だけ。
- **読めるもの**: 要求全体（支払いヘッダを含む）と応答の平文は B が読む（実行者なので避けられない）。Router の Verifier は要求全体（支払いヘッダを含む）と TLS のメタデータを見るが、応答本文は見ない。A は bundle を自分の鍵で復号して読む。
- この割り方は、既存の 1 当事者の手順（`tools/private-payer.ts`）を「鍵と Router の操作 = A」「TLS セッションと証明 = B」に切るだけで、Router の core・lab のバイナリは変えない【提案】。

### 3.2 1 回の API 呼び出しの流れ

```
A                                   Router                                B                         Provider
1 payer-keygen（GET、order_id = 発注から導く）→ intent
2 private quote（intent）────────▶ 上流を未払いで読む・価格
  ◀──────────────────────────────  quote + ownerKey
3 mandate の検査（host・path・メソッド・額・期限・回数）→ 受信の支払いに署名
4 private purchase ──────────────▶ 受信の成立 → 署名 1 件の発行 → Verifier 起動
  ◀──────────────────────────────  verifier.address・支払いヘッダ・release・期限
5 payer-finalize-order → 作業指示（最終注文 + verifier.address + sessionBy）──────▶
6                                   Verifier ◀──── executor-session ────（型に応じて）────▶ 200 + 領収
7                                                                         executor-prove → bundle
  ◀───────────────────────────────────────────────────── bundle + 成果物
8 attest（bundle）───────────────▶ 検証 → delivered_private / unknown
9 status・record を Router から読む（A 自身が ownerKey で）
10 payer-decrypt（自分の鍵）→ 証明された応答。成果物と突き合わせる
```

- **proxy 型（既定）**: 6 で B の executor は Verifier にだけ接続し、Verifier が Provider へ接続する。Provider から見える送信元は Router。
- **MPC 型（`mpcProfiles` のプロファイル）**: 6 で B の executor が Provider へ直接接続し、Verifier とは別の接続で 2 者計算をする。送信元は B。
- どちらの型でも 1〜5・7〜10 と A・B の持ち物は同じ。

## 4. 要件（提案）と既定の決定

### 4.1 既定の決定（オーナーが覆せる）

- **D-d1【決定(既定)】A は SubEtha が運営する Router を証人として信用する。A は検証の結果を Router から直接読む（認証付きの読み取り）。** B からは受け取らない。
  A が信用するもの: Router（Verifier の実行と journal）、公開 PKI、lab の回路とバイナリ、proxy 型では Router↔Provider の経路。**B は信用しない。** 新しい実装が要らず、今ある検証をそのまま使える最小の形。
  Router 署名の受領証（持ち運べる証拠）と、A が Verifier を動かす形は対象外（S-8）。
- **D-d2【決定(既定)】A が Grumpkin の鍵を持ち、証明された応答を A も受け取る。** 公開 GET は私的な入力が無いので、`payer-keygen` を A が行うだけで成り立つ。
  B の成果物が「API の応答に基づく」ことを、A は自分で復号した応答と突き合わせて確かめられる。
- **D-d3【決定(既定)】予算の委任は「A 側の条件付きの自動署名」。** A のプロセスが mandate（許可する host・path・メソッド、1 回の上限、通算の上限、回数、期限、発注 ID）を持ち、
  条件に合う quote にだけ受信の支払いを自動で署名する。B に支出枠・鍵・session key を渡さない。Router 側に委任条件を持たせない。
  **支出の前に止まるもの**: 許可外の host・path・メソッド（A が intent を作るので、B は選べない）; 1 回の上限（intent の `outbound.maxAmount`・`inbound.maxTotal` と quote の合計の照合）; 通算の上限・回数・期限（A の台帳）。
  **事後にしか分からないもの**: その支払いで本当に API が呼ばれたか（attest の結果）; B が支払いヘッダを検証の外で使わなかったか（Router は主張しない。損失は 1 回分まで）。
- **D-d4【決定(既定)】デモは同一ホストの別プロセス**（A・B・Router）。B を別マシンに置くには Verifier の公開（lab のバイナリと Router の両方の変更、認証）が要り、対象外。
  ssh のポート転送で loopback に届かせる方法は【未確認】で、製品の形としては数えない。
- **D-d5【決定(既定)】B への報酬は対象外。** 上流の API 料・Router の手数料・B の報酬を別々の金額として記録するところまで。
- **D-d6【決定(既定)】委託の購入は、既存の秘匿購入（zkTLS で検証する経路）を使う。** 新しい口（handover）は検証を持たないので、このスライスでは使わない。
  両者の組み合わせ（標準の x402 クライアントで払い、発行の時に Verifier を立てて attest まで行う）には、handover の注文に `payer_pk`・`order_id`・本文の commitment を持たせること、
  発行の後に Verifier を起動して期限を管理すること、attest と record の口を持ち主の値で開くことが要り、ほぼ秘匿購入の受信側を標準クライアント対応にする作業になる。ハッカソン後（`docs/credential-handover-requirements.md` §6 T-A3）。
- **D-d7【決定(既定)】TLS の型は proxy 型（Router の既定）。** A への開示に「Router↔Provider の経路を信頼する」を含める。証明者は B なので、この前提は「B が Router の経路上の攻撃者と組まない」ことを意味する。MPC 型は設定で選べるまま。

### 4.2 機能要件
- FR-D1【提案】**発注の記録**: A は発注（task）ごとに、発注 ID、B の識別、mandate、作った呼び出しの一覧（`order_id`・`intentSha256`・`quoteId`・`paymentId`・状態・金額の 3 区分）を、自分の耐久の台帳に持つ。
- FR-D2【提案】**`order_id` の導出**: lab は `order_id` を曲線の体の正準な元として読み、範囲の外の整数を拒む【事実】（lab `phase3/runner/src/main.rs:179`、`crypto.rs:22-39`。今の道具は上位 16 byte を 0 にした 128 bit の乱数を使う: `tools/private-payer.ts:519`）。
  したがって `order_id = 0 を 32 桁 ‖ sha256("subetha-proof-of-call-v1" ‖ 発注 ID ‖ 呼び出しの番号 ‖ A の乱数) の先頭 16 byte（32 桁）`（小文字 hex 64 字。入力の区切りは長さ付き）。必ず体の範囲に入り、発注・呼び出しごとに一意（128 bit）。
  A だけが元の値を持つ。`order_id` は intent に入るので `intentSha256` に束縛される。
- FR-D3【提案】**mandate の検査は署名の前**: A は quote の承認対象（受信・送信の額と資産と受取先、host・path・メソッド、`payer_pk`、`intentSha256`、期限、開示）を自分の intent と mandate に照合し、1 つでも外れたら署名しない。
  通算の上限は「署名した時点で消費」として数える（結果が `unknown` でも戻さない）。
- FR-D4【提案】**作業指示**: A は purchase の応答（支払いヘッダ・`headerFile`・release・`credentialExpiresAt`・`sessionBy`。`src/core/private.ts:716-724`）から、B を経ずに自分で最終注文を作る（`payer-finalize-order`。今の道具と同じ: `tools/private-payer.ts:668-681`）。
  A が B に渡すのは、発注の内容、最終注文（支払いヘッダを含む）、Verifier の接続先、対象の host・443・path、TLS の型と trust、3 つの期限（支払いヘッダの期限・`sessionBy`・bundle を A に返す期限）。**A の資金の鍵・`ownerKey`・Router の principal・Grumpkin の秘密鍵は渡さない。**
  **時間の条件**: B は支払いヘッダの期限の前に有料要求を送り、**`sessionBy` までにセッションを完了**し（開始ではない）、A が `attestBy`（record の完成 + 方針）の前に attest を出せるだけの余裕を残して bundle を返す。どれかを外すと送信レグは `unknown`（§6）。
  支払いヘッダは bearer なので、B はログに書かず、セッションの後に消す。
- FR-D5【提案】**B の実行**: B は自分の書き込める executor の作業ディレクトリで `executor-session` と `executor-prove` を実行し（`executor-prove` はセッションが残した B 自身の私的なファイルを使う。lab `main.rs:571-598, 730-745`。証明の生成には lab のバイナリと SRS が要る）、bundle（平文を含まない）と成果物を A に返す。B は Router の API を呼ばない。
  B は自分のセッションの秘密（TLS の鍵・応答の平文）を自分で作り、持つ。「B は鍵を持たない」は **A の持ち物の鍵を持たない**という意味。
- FR-D6【提案】**A の判定**（B の「成功した」という申告を使わない）: A は自分で attest を呼び、次の**全部**が成り立つ呼び出しだけを「検証済み」とする。
  (a) Router の応答と status（`src/core/orchestrator.ts:189-234` の `private` 欄）: 状態が `delivered_private`; `private.intentSha256` が A の持つ intent のバイト列の sha256; `private.verifier.target` の host・443・path が A の intent と一致;
  `private.verifier.requestLine` が `GET <path> HTTP/1.1`; `status200` と領収ヘッダ; `proof.delivery`; TLS の型（proxy 型は `private.tls.mode = "proxy"`。**MPC 型には `private.tls` 欄が無い**ので、欄が無いことを MPC 型として読む）。
  **`payer_pk` は status に出ない**【事実】ので、(a) では確かめない。
  (b) A の手元: Router から取った record と、B から受け取った bundle を、A の鍵のディレクトリ・A が作った最終注文・期待する host・443・path で `payer-decrypt` にかけ、**`--intent` と `--release` を必ず付ける**（付けないと intent・release への束縛の検査が省かれる。lab `main.rs:274-289, 1060-1075`）。
  成功すれば、bundle が A の `payer_pk` と A の注文に結び付いていることと、応答の中身が確かめられる。`payer-decrypt` は executor の私的なファイルを要らない。
- FR-D7【提案】**成果物との突き合わせ**: A は復号した応答（とその sha256）を発注の記録に残し、B の成果物がそれを参照していることを確かめる手段を持つ（少なくとも、成果物に添えられた応答の sha256 が一致すること）。一致が示すのは「成果物がその応答を指している」ことまでで、成果物の文章がその応答から導かれたことは示さない。内容の正しさ・品質の判定はしない（§7）。
- FR-D8【提案】**道具**: `tools/private-payer.ts` の段を役割で分けた 2 つの道具（発注元用・受託用）を足す。既存の道具と Router の core・HTTP・MCP は変えない。A の資金の鍵は env からだけ読み、証跡に書かない（今の道具と同じ規則）。Grumpkin の秘密鍵は lab の `payer-keygen` が A の鍵のディレクトリのファイル（`secret.json`、0600）に書き、`payer-decrypt` がそこから読む【事実】（lab `main.rs:263, 1061-1062`）。A の道具が起動する lab のバイナリは A の信頼する子プロセスとして扱う。
- FR-D9【提案】**開示**: A の道具は、署名の前に、返金が無いこと・`unknown` があり得ること・proxy 型の前提・B が平文を読むこと・支払いヘッダを B が持つこと（検証の外で使われ得ること）を出力する。

### 4.3 安全要件
- SR-D1【提案】Router の既存の束縛（承認・offer の完全一致・verify-before-settle・二重の一意性・`unknown` の永続化）を一切変えない。Router のコードを変えずに成立させる。
- SR-D2【提案】A の資金の鍵と Grumpkin の秘密鍵は、A のプロセス・A が起動する子プロセス・A の私的な保管（0700 のディレクトリ）の外に出ない。A が B に渡す秘密は支払いヘッダ 1 件だけ。
  **同一ホストでの限界**: デモでは A と B が同じ OS の利用者で動くので、悪意のある B が A のファイルを読むことを OS は止めない。本スライスは「A が B に渡さない」ことを保証し、**同じホスト・同じ利用者の悪意のあるプロセスからの隔離は保証しない**（lab も同じ隔離を主張の外にしている: `phase5/DESIGN.md` の "Not claimed"）。
  隔離が要るなら B を別の OS の利用者・別のマシンで動かす（後者は S-6）。
- SR-D3【提案】A は Router の応答を信頼し、B から受け取るもの（bundle・成果物）は信頼しないデータとして扱う。bundle は Router の attest と `payer-decrypt` の検査を通ったときだけ使う。

## 5. 発注との結び付き

| つなぐもの | 仕組み | 既存か |
|---|---|---|
| 発注 → 注文 | `order_id` を発注から導く（FR-D2）。A の台帳 | 新（A 側だけ） |
| 注文 → API の要求 | intent の host・path・メソッドと `order_id` → `intentSha256` | 既存 |
| 注文 → A の支払い | 受信の offer の `routeBinding` が `intentSha256` を含み、署名の nonce が quote に束縛される | 既存 |
| 支払い → 送信の署名 | 1 intent 1 発行、1 受信支払い 1 発行（FR-Z06）。release が `intent_sha256`・ヘッダの sha256・受信の tx を持つ | 既存 |
| 送信の署名 → TLS セッション | Verifier の record の `intent_binding` と公開 prefix（支払いヘッダ 1 行を含む） | 既存 |
| セッション → 応答 | 配送証明（応答本文の commitment）と `payer_pk` 宛ての暗号文。A の `payer-decrypt` | 既存 |
| 応答 → 成果物 | A が復号した応答の sha256 と成果物の突き合わせ（FR-D7） | 新（A 側だけ） |

- **使い回しの防止**: 同じ証拠を 2 つの発注に使えないことは、(a) Router の一意性（同じ intent は 2 度発行されない）と、(b) A の台帳（`order_id` は 1 つの発注の 1 つの呼び出しにだけ対応し、「検証済み」にできるのは 1 度）で成り立つ。(b) は A の責任。
- A が記録するもの: 発注 ID、mandate、`order_id` の元の値、intent のバイト列と sha256、quote と承認対象の sha256、`paymentId`、署名した時刻と額、Router の status の写し、record と bundle の sha256、復号した応答の sha256、判定。`ownerKey` と鍵は証跡に書かない。

## 6. 失敗・再試行・予算

金額は 3 つに分けて記録する: **上流の API 料**（Router が上流に払う）、**Router の手数料**（A が Router に払う額のうち上流の額を超える分）、**B の報酬**（本スライスでは 0 として欄だけ持つ）。

| 起きたこと | Router の状態 | A の予算（通算の上限）の扱い | 再試行 |
|---|---|---|---|
| quote が条件に合わない・A が署名しない | 何も動かない | 消費しない | 新しい quote を取ってよい |
| A が署名した後、受信の verify・settle の前で Router が止めた | `awaiting_payment`／`rejected` | **消費済みのまま**（署名は期限まで有効で、未払いの証明にならない） | 同じ呼び出しは再試行しない。新しい呼び出し = 新しい `order_id`・新しい署名 |
| 受信は成立、**発行の予約の前**に止まった（上流の条件の変化、承認期限、容量、予約の前の中断） | `paid_undelivered`（未発行） | 消費済み（返金なし） | 同上 |
| **発行の予約の後**、引き渡しの前に止まった（署名の失敗、支払いヘッダの寿命不足、release の記録の失敗、その間の再起動） | `unknown`（署名したか・使われたかは不明。予約は消費済み） | 消費済み | 同上 |
| 引き渡しの後、セッションが `sessionBy` までに完了しない | `unknown`（`private_session_timeout`） | 消費済み。上流に払われたかは不明 | 同上。**原因は B とは限らない**（Verifier・経路・Provider の障害でも同じ理由になる）。A は「未検証」として記録するだけで、B の過失とは断定しない |
| record はあるが、A が `attestBy` までに attest を出せない | `unknown`（`private_attest_timeout`）。record は保持期限まで取れる | 消費済み | 同上 |
| 引き渡しの後に Router が再起動した | `unknown`（`interrupted_after_release`）。再起動の後は attest を受け付けない | 消費済み | 同上 |
| attest が通らない・bundle が別物 | `unknown`（`private_attest_invalid`）または状態不変の拒否 | 消費済み | 同上 |
| 応答が 704 B を超える・chunked | `unknown`（両レグ決済済みのことがある。record・bundle は残らない） | 消費済み | その API は対象から外す |
| `delivered_private` だが A の復号が失敗 | `delivered_private` | 消費済み | 「未検証」として記録（Router の主張と A の受領は別のゲート） |

- **並行**: A は 1 つの発注で複数の呼び出しを並行に出してよいが、通算の上限と回数は**署名の前に**台帳で予約する（予約 → 署名の順。予約は戻さない）。Router 側の同時セッション数（`maxConcurrentSessions`、既定 2）を超える分は `private_capacity` で受信の前に止まる。
- **期限**: mandate の期限を過ぎたら A は新しい署名をしない。進行中の呼び出しは Router の期限（credential の寿命・`sessionBy`・`attestBy`）で終わる。
- **取消**: A は未署名の呼び出しをいつでもやめられる。署名した後は取り消せない（authorization は期限まで有効）。発行後は Router も取り消せない。
- **自動の再試行はしない**（Router の規則と同じ）。再試行は常に新しい呼び出しで、通算の上限から新しく引く。
- 上流への支払いを証明の失敗で取り消せるとは仮定しない。

## 7. 主張しないこと

- B の成果物の品質・正しさ。応答の内容の正しさ（Provider が何を返したかは示すが、それが真実かは示さない）。
- B が**ほかの API を使っていない**こと。示すのは「この API がこの支払いで 1 回呼ばれ、200 と領収が返った」ことだけ。
- **誰が executor を動かしたか**。証拠が結び付けるのは承認した要求・セッション・応答で、実行した Agent の身元ではない（B はさらに別の者に実行を任せられる）。
- 成果物の文章が、証明された応答から導かれたこと（示せるのは、成果物がその応答の sha256 を指していることまで）。
- B が Router↔Provider の経路上の攻撃者と組んでいないこと（proxy 型の前提。「B を信用しない」はこの前提の下での話）。
- 同じホスト・同じ利用者で動く悪意のあるプロセスからの A の鍵の隔離（SR-D2）。
- 上流の実行がちょうど 1 回であること（B は支払いヘッダを検証の外でも使える。lab の記録では、未使用の credential が別の注文の URL でも通った: `phase5/DESIGN.md:93-95`。Provider 側の再生防止は別の保証）。
- B が応答を誰にも見せていないこと（B は平文を読む）。
- チェーンの finality（`onChainFinality: not_checked`）。
- Router を信用しない第三者に対する証明（証拠は無署名で、A が Router から直接読むことに依る）。

## 8. 受入条件と、最小のデモ

- AC-D1（ローカル、synthetic）: lab の実バイナリ・fixture CA・合成 facilitator・Provider の fixture で、A と B を**別プロセス**として動かし、§3.2 の 1〜10 が通る。A の道具が B に渡すもの（作業指示のファイル・引数・環境）に、A の資金の鍵・`ownerKey`・principal の token・Grumpkin の秘密鍵が無い（canary）。これは「A が渡さない」ことの確認で、同一ホストでの隔離の証明ではない（SR-D2）。
  lab のバイナリが無ければ skip（skip は合格ではない）。
- AC-D2 mandate の外（別の host、別の path、上限超え、期限切れ、回数超え、通算超え）の呼び出しは、A が署名せず、Router の受信の verify・settle が 0 回。
- AC-D3 B が bundle を出さない・別の呼び出しの bundle を出す・改変した bundle を出す → A の判定が「未検証」になり、「検証済み」が 1 件も増えない。B が API を呼ばずに成果物だけを返しても同じ。
- AC-D4 同じ証拠を 2 つの発注・2 つの呼び出しに使えない（A の台帳と Router の一意性）。
- AC-D5 A の判定は「Router の検証（FR-D6 (a)）」**と**「A の手元の `payer-decrypt` の成功（FR-D6 (b)）」の両方で決まり、B の申告（「成功した」という文）を入力に取らない（道具の入力に B の状態の欄が無いこと）。片方だけでは「検証済み」にならない。
- AC-D6 予算: §6 の表の各行（発行の予約の前後、支払いヘッダの寿命不足、セッションの期限、attest の期限、再起動を含む）で、通算の上限の消費と A の記録が表どおり。3 つの金額が別々に記録される。
- AC-D7 既存の試験と golden が変更なしに通る（Router のコードを変えない）。
- AC-D8（testnet、オーナーの包括の許可 2026-12-04 の範囲。実行の前に支払い範囲を記録する）: 実合成の Router × lab の proxy 対応バイナリ × 実 PKI で 1 件以上 `delivered_private`、A が復号まで成立。受信決済・送信決済・秘匿配送・A の受領・finality を別のゲートとして記録する。

**最小のデモの案**【提案】:
- 仕事: 「ETH の参考価格を、指定の API から取って 1 行の報告にして」。A が API と上限（例: 1 回 0.012 USDC、通算 0.03 USDC、3 回まで、10 分）を決める。
- API の候補（どれも過去に testnet で `delivered_private` の実績がある公開 GET）: 自社 Provider A `GET https://provider-x402.subethalabs.com/v1/eth/snapshot`（`docs/zktls-router-acceptance.md` §1・§8）、
  第三者 `GET https://tollbooth-hello-testnet.sjwilliams8.workers.dev/hello`（326 B。`docs/zktls-router-thirdparty.md` §9）。第一候補は自社 Provider A（ETH の参考価格を返す API で、応答の形を自分で保てる）。ただし過去の実績は MPC 型で、今の上流・proxy 型での成立は**新しく確かめる必要がある**（§9）。tollbooth は挨拶を返すだけの API なので、「API を呼んだことの検証」の実演には使えるが、価格の報告の仕事には使えない。
- 見せるもの: (1) B が正しく実行 → A が Router から `delivered_private` を読み、復号した応答と報告が一致; (2) B が API を呼ばずに報告だけ返す → A は「未検証」として受け取らない; (3) B が別の API を呼ぼうとする → A の作った intent と合わず、証明が通らない。

## 9. 未決定・未確認

- 【未確認】自社 Provider A の今の応答の大きさと framing。2026-11-26 に静的 route の上流が自前の facilitator の Provider に切り替わっている（`docs/DEPLOY.md` §2g-2）。秘匿購入の受入に使った URL が今も 704 B 以内・`Content-Length` で返るかは、払う前の事前検査（`tools/private-provider-precheck.ts`）と 1 件の実購入で確かめる。
- 【未確認】lab の proxy 対応バイナリ（sha256 `610c7bca…`）と SRS が手元で今も使えるか。Router は起動時に両方の sha256 を照合する。
- 【未確認】lab の担当が「委任実行」を主張の範囲に入れることに同意するか。本書は lab のバイナリを変えず、役割の分け方だけを変える。主張は Router の側（A が Router から読む検証の結果）に限る。
- 【未確認】秘匿購入の受信に使う facilitator（`x402.org` か自前か）の今の設定と残高。testnet の実行の前に確かめる。
- 未決定（既定を置いたもの）: D-d1〜D-d7。特に D-d4（同一ホスト）は、ハッカソンの審査で「別の Agent」と言えるかに関わる。A と B を別プロセス・別の作業ディレクトリ・別の権限（B に鍵が無い）にすることで示す。
- 次の増分の候補: B を別マシンに（Verifier の公開）; Router 署名の受領証; handover との組み合わせ（D-d6）; POST; B の報酬; hosted での有効化。

## 10. v1 → v1.1 の対応（Codex 要件レビュー 1 回目、REVISE）

| 指摘 | 対応 |
|---|---|
| must: `order_id` の導出が lab の体の範囲に入らない | FR-D2: 上位 16 byte を 0、下位 16 byte を導出値に（今の道具と同じ大きさ） |
| must: status に `payer_pk` が無い | FR-D6: 実在する欄の名前に直し、`payer_pk` の確認は A の手元の `payer-decrypt`（`--intent`・`--release` 必須）に。MPC 型は `private.tls` 欄が無いこと |
| must: 失敗の表が発行の予約の境界を取り違えている | §6: 予約の前（`paid_undelivered`）と後（`unknown`）に分け、寿命不足・attest の期限・再起動を追加。セッションの期限切れを B の過失と断定しない。AC-D6 |
| must: 鍵の扱いと隔離の主張が今の道具を超えている | FR-D5・FR-D8・SR-D2・AC-D1: 「B は A の鍵を持たない」に限定。Grumpkin の秘密鍵はファイルにあること、同一ホストの悪意のあるプロセスからの隔離は保証しないことを明記 |
| should: 引き渡しの時間と復号の入力 | FR-D4・FR-D5・FR-D6: A が最終注文を作る（確認済みに変更）、B の入力、3 つの期限、`payer-decrypt` の入力 |
| should: 帰属と成果物の主張 | §7 に 4 項目を追加（実行者の身元、成果物の由来、経路の共謀、同一ホストの隔離） |
| should: 受入とデモ | AC-D5 を「Router の検証 + A の復号」の両方に。デモの候補の条件を明記 |
