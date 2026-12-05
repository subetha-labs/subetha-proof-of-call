# デモ動画の録画の手順書

**これから撮るのは第 7 稿。** 台本は [../VIDEO-SCRIPT-v7.draft.md](../VIDEO-SCRIPT-v7.draft.md)、読み上げる原稿（日本語の訳つき）は [NARRATION-v7.md](NARRATION-v7.md)、リハーサルの記録は [REHEARSAL.md](REHEARSAL.md)。録画は 2026-12-06 14:00〜18:00（JST）。台本はまだ下書きで、承認とリハーサルの前には録らない。

**第 7 稿は「製品を最初から映す・実演を 1 本通す・ENS の場面を持つ」形の、ピッチ調の台本。** Mac での実演（録画 M）は、これまでと同じ準備・同じプロンプト・同じコマンドで撮る。変わったのは、話の組み立てと読む文、ブラウザの録画（F・H1・E の 3 本になった）、カード（V2・V3・V5・V6 の 4 枚）。声は必ず NARRATION-v7.md から読む。第 5 稿・第 6 稿の台本と原稿は、比べるために残してある。

第 7 稿の場面（12）と画:

| 場面 | 何を言う場面か | 画 |
|---|---|---|
| S1 | これは何か（製品を映しながら） | 録画 F（公開の、終わった hire のページ） |
| S2 | 誰が話しているか、なぜ今か | カード V2 |
| S3 | これから見せること（4 つの段階） | カード V3 |
| D1 | 名前で雇う | 録画 M 前半（Claude Code） |
| D2 | Claude Code を終了しても止まらない | 録画 M 前半（終了）→ 依頼元の端末 |
| D3 | worker が下の worker を雇っている | 録画 M（依頼元の端末） |
| D4 | 呼び出しと、その証明 | 録画 M（依頼元の端末） |
| R1 | 記録を読む | 録画 M 後半（Claude Code） |
| X1 | 呼び出しを飛ばしたらどうなるか | 録画 H1（公開のページ。答えと、その写し） |
| E1 | ENS が何をしているか | 録画 E（`/hire` で名前を解決 → 一覧 → 署名の確認の欄） |
| B1 | 前からあったもの・新しく作ったもの・次 | カード V5 |
| C1 | 目指す姿、ひとことの説明、試す場所 | カード V6 |

D1〜D4 と R1 は、左に端末、右に流れの図を置く画面（分割画面）にする予定。図を載せるのは組み立ての作業で、録り方は変わらない（「第 7 稿 7」に注意点）。

以前の台本（2 つの端末の実演、第 3 稿）の手順は、この文書の後半に「以前の台本の手順」として残してある。第 7 稿では使わない。

## 作り方

ETHGlobal Tokyo の提出動画と同じ作り方にする。

1. **画面**を無音で録る（実時間。第 7 稿は 4 本: 公開ページ 3 本、この Mac の 2 つの端末 1 本）。
2. **声**を別に録る（本人の声。場面の間に 2 秒あける）。
3. `build.py` で **1 本にまとめる**（カード 4 枚 + 画面 + 声 + 英語字幕）。

声と画面を別に録るので、打ちながら話す必要はない。待ち時間は切ってよく、終わった画面を止めておくのもよい。**速度は変えない。合成音声は使わない。**

所要時間の目安: 準備 30 分（初回は SRS のダウンロード 134 MB を含む）、リハーサル 20 分、画面の録画 30 分、声の録音 20 分、組み立てと確認 20 分。

## 規則（提出の条件）

- 2〜4 分。720p 以上。早送りなし。
- ナレーションは本人の声。合成音声（TTS・AI の音声）は不可。
- スマートフォンで画面を撮らない。
- 環境変数・鍵・トークンを画面に出さない（`env`、`cat`、`echo $…` を録画中に打たない）。

## 第 7 稿: 全体

場面は 12。画面の録画は次の 4 本と、カード 4 枚（V2・V3・V5・V6。描き出し済みで `cards/` にある）。

| 録画 | 場面 | 何を映すか | 場所 | 支払い |
|---|---|---|---|---|
| F | S1 | 終わった hire のページ。VERIFIED のバッジ、全体の 1 行、予算の木 | `https://demo.subethalabs.com/hire/39ca7ae45f03e9a002da51f1` | なし |
| M（前半） | D1・D2・D3・D4 | 左に Claude Code、右に依頼元（`poc serve`）。名前の解決 → 予算と、許可する API → 雇う → **task id が出たらすぐ Claude Code を終了** → 右の端末だけが動き続ける | この Mac | **あり**（下の範囲） |
| M（後半） | R1 | Claude Code を開き直す → 結果（2 つの worker の署名の確認を含む）→ 監査 | この Mac | なし |
| H1 | X1 | 記録済みの hire。雇われた worker の答えのカードと、その写しのカード（同じ文面、有料の呼び出しなし。6 件中 6 件と 6 件中 0 件） | `https://demo.subethalabs.com/hire/155cf60c4d34e70a4af7dfa7` | なし |
| E | E1 | `/hire` で名前を入力して Resolve、レコードが出る → チェーン上の一覧 → 終わった hire の「Check the signatures yourself」（**Hire は押さない**） | `https://demo.subethalabs.com/hire` と、F と同じページ | なし |

録画 M は、台本の撮影表の clip C（Claude Code、前半と後半）と clip D（依頼元の端末）を、1 本の画面収録で撮ったもの。

以前の録画のうち、**N2（端末で `cast` を実行）と T（端末で npm の 1 行）は第 7 稿では撮らない。** `cast` の行は録画 E の中でページに出ているものを映し、npm の行は最後のカード V6 に書いてある。N1 と P は録画 E にまとまった。下の「第 7 稿 4」は、そのため第 7 稿では使わない（残してあるだけ）。

言葉の対応（原稿の訳と同じ）: requester = 依頼元、sub-worker = 下の worker、hire = 雇う、witness = 立会人。声では mandate も `poc serve` も言わない。画面には `create_mandate` や `poc serve` が出るが、それでよい。

### 支払いの範囲（支払いのあるテイクの前に、毎回 REHEARSAL.md に書く）

支払いが起きるのは録画 M の前半だけ。リハーサルでも本番でも、テイクを始める前に次を [REHEARSAL.md](REHEARSAL.md) に書き足す（日時を添える）。

- Base Sepolia の test USDC だけ。mainnet は使わない。
- 相手は公開の立会人（`https://witness.subethalabs.com`）の Router だけ。
- 1 テイクにつき、有料の呼び出しは 2 回まで、合計 0.03 test USDC まで（見込みは 1 回・0.011）。
- このセッションで行うテイクの数（リハーサルを含む）と、その合計の上限。

この範囲を守らせているのは mandate（合計 30000、1 回 12000、2 回まで）。`eth-snapshot` の 1 回は 0.011（API に 0.010、Router の手数料 0.001）なので、2 回で 0.022。3 回目は回数の上限で、支払いの前に断られる。

## 第 7 稿 1. 準備（録画の前、画面に映さない）

### 画面と端末

- 外部ディスプレイ（表示 1920×1080）を使う。QuickTime Player の「新規画面収録」で**画面全体**を録る。
- 通知を止める（集中モード）。Dock とメニューバーは自動的に隠す。デスクトップのファイルは隠す。
- ブラウザは録画用のウインドウを 1 つだけにし、ブックマークバーと他のタブを閉じる。
- ターミナル（Terminal.app）のウインドウを 2 つ、左右に並べる。**左 = Claude Code、右 = `poc serve`**。文字は 22 pt 以上。
- 録画用の空の作業フォルダ（この手順書では `poc-video`）をホームの直下に作り、左の端末はそこから始める。プロンプトや Claude Code の表示に利用者名が出ないようにするため（フォルダ名だけ、または `~` から始まる形で表示されればよい）。

```sh
cd && mkdir -p poc-video/check && cd poc-video
```

### ツールキットと、録画の日のためのデータの置き場所

手順の元は [../../packages/toolkit/README.md](../../packages/toolkit/README.md) の「Install」。ここは要点だけ。

**録画の日は、新しいデータの置き場所 `~/poc-video/data` を使う（決定済み）。** 理由は下の「上限と、データの置き場所」。そのため、下の `poc` のコマンドには**どれも `--data-dir ~/poc-video/data` を付ける**。付け忘れると、既定の置き場所（別の記録と別の上限）を見にいく。

1. npm から入れる。`poc --version` が `0.1.2` と出ること（0.1.2 は npm に公開済み。リハーサル 1 は 0.1.1 で行った）。

   ```sh
   npm install -g @subetha/proof-of-call@0.1.2
   poc --version
   ```

2. SRS を取ってくる（134 MB。sha256 を確かめてから、データの置き場所の中に置かれる）。

   ```sh
   poc fetch-srs --data-dir ~/poc-video/data
   ```

   すでに別の場所に取ってある SRS を使うなら、これは省き、4 の setup に `--srs <そのファイル>` を足す。

3. 秘密の値は 2 つのファイルに置く（自分だけが読める権限）。**値をこの文書・チャット・画面に出さない。`cat` しない。**
   - `~/.config/subetha/funding.key`: Base Sepolia のテスト用の鍵（1 行）。このアドレスに test USDC が要る（ETH は要らない）。
   - `~/.config/subetha/router-access.json`: 公開の立会人の Router に入るための 2 つの値。値はリポジトリの README の節「Use the public witness」にある（わざと公開している値。ここには書き写さない）。

4. setup。**下の worker の名前を `--child-names` で許可する**（これが無いと、下の worker を雇う依頼は `delegation_not_configured` で断られる）。

   ```sh
   poc setup --data-dir ~/poc-video/data --witness https://witness.subethalabs.com --funding-key-file ~/.config/subetha/funding.key --router-access-file ~/.config/subetha/router-access.json --ens-rpc-url https://ethereum-sepolia-rpc.publicnode.com --child-names worker-01.subetha-agents.eth
   ```

   確かめる行: `(the pinned SubEtha build)`、`✓ ENS RPC …`、`✓ sub-workers R may hire: worker-01.subetha-agents.eth`、最後の `Setup complete.`。setup は何も支払わない。出力にはホームのパスが入るので、録画しない。

5. Claude Code に MCP サーバーを登録する。**`poc mcp` にも `--data-dir` を付ける**（付けないと、Claude Code だけが既定の置き場所を見て、右の端末の `poc serve` につながらない）。Claude Code を起動するフォルダ（`poc-video`）の中で打つ。登録はそのフォルダに対して行われるので、別のフォルダから Claude Code を起動すると道具が出てこない。録画の外で打つ（ホームのパスが設定に入る）。

   ```sh
   cd && cd poc-video
   claude mcp add subetha-requester -- poc mcp --data-dir ~/poc-video/data
   ```

   前に `--data-dir` なしで同じ名前を登録していたら、先に `claude mcp remove subetha-requester` で外す。

6. N2 のために `cast`（Foundry）と `jq` が入っていること（`cast --version`、`jq --version`）。

### 上限と、データの置き場所（決定済み）

依頼元には、データの置き場所ごとに「全部の hire を合わせた上限」がある。既定は 0.06 test USDC。1 回 hire するたびに、その mandate の合計（0.03）がまるごと上限から引かれ、使わなかった分も戻らない。つまり**1 つの置き場所で雇えるのは 2 回まで**で、3 回目は `over_ceiling` で断られる。

決めたこと（2026-12-05）: **上限は上げない。録画の日は新しい置き場所 `~/poc-video/data` を使う。** 2 テイクぶんの空きがある（リハーサル 1 回 + 本番 1 回、または本番 2 回）。全体の設定は何も変わらない。

- 3 回目のテイクが要るときは、もう 1 つ新しい置き場所（`~/poc-video/data2`）を作る。右の端末の `poc serve` を Ctrl-C で止め、上の 2（または `--srs` で 1 つ目の SRS を指す）・4・5 を新しいパスでやり直し（5 は `claude mcp remove subetha-requester` をしてから）、`poc serve` を新しいパスで起動する。
- パスは短くする。長いと `poc serve` のソケットが開けない（その旨の表示が出る）。
- 別の方法（使わない予定）: 置き場所を変えずに、`poc serve` の起動の行の前に `REQUESTER_MAX_TOTAL_ATOMIC=<値>` を付けて上限を上げる。使う場合は、値を支払いの範囲と一緒に REHEARSAL.md に書く。

どの置き場所で何テイク行うかを、支払いの範囲と一緒に REHEARSAL.md に書く。

### `poc serve` を起動する（右の端末）

**Claude Code より先に起動する。** `poc mcp` は、起動した時点で `poc serve` が動いていれば、その窓口になる（このとき Claude Code を閉じても hire は止まらない）。`poc serve` が動いていないと、`poc mcp` 自身がデータの置き場所を持ち、Claude Code を閉じたところで hire が止まる。動画の中心の場面が成り立たなくなる。

```sh
poc serve --data-dir ~/poc-video/data
```

- `poc serve 0.1.2 running (witness https://witness.subethalabs.com, payer 0x…, 2 paid API(s), ENS on); pid …` と出れば動いている。版が `0.1.2`、`ENS on` であることを確かめる。
- **最初の行 `serving on …/serve.sock` にはホームのパスが入っている**（リハーサル 1 で確認済み）。打ったコマンドの行も含めて、起動を確かめたら、右の端末で ⌘K を押して表示を消す（`poc serve` は止まらない）。録画はその後に始める。
- **右の端末の大きさ。** hire の途中で、`requester: disclosure: …` という長い行が 5 行出る（1 行が 100〜220 文字）。折り返すと 10 行以上になり、前後の行を押し上げる。右の端末は、`bound` の行から `ended (answered)` の行までが 1 画面に収まるようにする: 横幅を画面の半分より広く取る（左 4 : 右 6 くらい）か、右だけ文字を 16〜18 pt に下げる。折り返しは構わない。行が画面の外へ流れて消えないことが大事。次のリハーサルで実際の見え方を確かめて決める。
- 止めるのは Ctrl-C（録画が全部終わってから）。端末のウインドウを閉じても止まらない。

### 動作の確認（支払いなし）

左の端末で Claude Code を起動し、名前の解決だけを試す。

```sh
claude --allowedTools mcp__subetha-requester
```

```text
Use the subetha-requester tools. Call resolve_worker with name "research.subetha-agents.eth" and list_providers. Show me the signing address, the MCP endpoint and the provider ids. Nothing else.
```

アドレスが `0x3b20…9Bb3`、provider に `eth-snapshot` があれば進む。`/exit` で閉じる。

## 第 7 稿 2. リハーサル（録画の前にもう 1 回。支払いあり）

**リハーサル 1 は済んでいる**（2026-12-05、開発のセッションが実行。画面なしの Claude Code、ツールキット 0.1.1）。プロンプトは下の 2 つと同じで、第 7 稿の S3・D1〜D4・R1 の行はその結果と合っている（対応は [REHEARSAL.md](REHEARSAL.md) の「Seventh draft: what the rehearsal results cover」。記録そのものは「Fifth draft rehearsal 1」）。

まだ確かめていないのは、**この Mac の画面での見え方**。録画の前に、「3. 録画 M」をそのまま、録画なしで 1 回通し、「うまくいかないとき」の `jq` の行も実行する。見るところ:

- 画面のある Claude Code で、道具の呼び出しがどう表示されるか。結果が折りたたまれたままか。起動時の表示にパスが出ないか。
- 右の端末で、0.1.2 の `disclosure` の 5 行がどう見えるか。前後の行が画面に残るか。
- Agent のまとめに、**下の worker の署名の確認**も出ているか（R1 の「Both workers: signed …」の裏づけ。リハーサル 1 の報告には worker の分しか無かった）。
- task id が出てすぐに終了できるか。終了から `ended` までの秒数。
- 画面の文字の全部に、パス・鍵・トークンが無いか。
- 余裕があれば、「第 7 稿 4」の `cast wallet verify` の 1 行を画面の外で 1 回実行して、成功の表示を見ておく（動画では実行しないが、ページに映す行が本当に通ることの確認）。

確かめる項目の一覧は REHEARSAL.md の「Fifth draft: rehearsal to do」。結果は REHEARSAL.md の最後に書き足す。このリハーサルで、`~/poc-video/data` の 2 回ぶんのうち 1 回を使う。

リハーサルの値が台本の見込みと違ったら、**台本の行を直す**（記録は直さない）。直したら、声を録る前に Claude に伝える。

リハーサルと本番の間、テイクとテイクの間は **3 分あける**（立会人の Router は、同じ呼び出し元からの見積もりを 1 分に 3 回まで、zkTLS のセッションを同時に 2 つまでしか受けない。公開の `/hire` と共用）。

## 第 7 稿 3. 録画 M: この Mac の 2 つの端末（D1・D2・D3・D4・R1）

1 本の録画（画面全体）で、前半と後半を続けて撮る。全体で 2〜3 分。待ちは編集で切る（速度は変えない）。

**始める前:** 支払いの範囲を書いた。右の端末で `poc serve` が動いていて、表示は ⌘K で消してある。左の端末は作業フォルダ `poc-video` にいて、`clear` 済み。前のテイクから 3 分たっている。

### 前半（雇うところまで）

1. QuickTime で収録を始める。
2. 左の端末で Claude Code を起動する。

   ```sh
   claude --allowedTools mcp__subetha-requester
   ```

3. 次のプロンプトを貼り付けて送る（全体を 1 回で）。

   ```text
   You are my requester agent. Use only the subetha-requester tools, in this order, and keep every reply short.
   1. resolve_worker with name "research.subetha-agents.eth". Show me four lines: chain id, block number, signing address, MCP endpoint.
   2. list_providers. Then create_mandate with allowedApis ["eth-snapshot"], perCallMax "12000", totalMax "30000", maxCalls 2, expiresInMinutes 30. Show me its terms in one line, with the amounts in test USDC.
   3. hire_worker with that mandateId, worker {"kind": "ens", "name": "research.subetha-agents.eth"}, delegated {"maxChildren": 1, "childNames": ["worker-01.subetha-agents.eth"]}, and exactly this task text: "Ask the requester to hire one sub-worker (worker-01.subetha-agents.eth) for one of this task's paid APIs, with at most 1 paid call and a total budget of at most 12000 in the asset's smallest unit. When it has answered, answer in two or three sentences and add one claim per value you state, quoting the value exactly as the sub-worker's call response gives it and citing that sub-worker's childTaskId and call number."
   4. Show me the task id and stop. Do not call task_status. Do not wait. Never print a file path.
   ```

   task の文面は、公開の `/hire` が「Nested hire」のときに worker へ渡す文面と同じ（`live/src/hire.ts`）。**worker が下の worker を雇うのは、この文面がそう頼んでいるから。** 文面を変えない。

4. task id（`task-…`）が表示され、右の端末に `request hire_worker: accepted task-…` が出たら、**すぐに** Claude Code を閉じる（`/exit`）。リハーサル 1 では、Agent がここまでに 18 秒、hire は受け付けから終わりまで 39 秒で、そのうち約 32 秒が Claude Code を閉じた後だった。閉じるのが遅いと「閉じた後も動いている」画が短くなる。**第 7 稿では、task id が見えた瞬間に終了する。** 待たない。Agent が何か言い足している途中でも構わない。
5. 左はシェルのプロンプトに戻る。右の端末をそのまま映し続ける。次の行が順に出る（リハーサル 1 の順と間隔）。
   - `requester: hire seq 1: child c-… bound`（下の worker が決まった。受け付けの約 5 秒後。**リハーサル 1 では、これが Claude Code の終了より約 1 秒早かった。** 終了の前に出ても後に出てもよい。原稿は「worker はもう下の worker を雇っている」と言っていて、順番は言っていない）
   - `requester: disclosure: …` が 5 行（その約 5 秒後。中身は下）
   - `requester: call 1 execution started (paymentId=…)`（約 1 秒後。立会人が呼び出しを始めた）
   - **ここで約 26 秒、何も出ない。** 待つ。編集でこの待ちを切る（速度は変えない）。
   - `requester: call 1 VERIFIED`（手元で証明を検証した）
   - `requester: hire seq 1: child c-… ended (answered)`（約 2 秒後）
6. `ended` の行が出たら 5 秒そのままにする。**収録は止めない。**

`disclosure` の 5 行は、依頼元のプログラムが支払いの前に毎回出す注意書きで、**映ってよい**（0.1.2 の文面。D1 の画に使う。S9 の「何を信頼するか」の裏づけになる）。読み上げはしない。趣旨:

1. 返金はない。署名した時点で、その額は使ったものとして数える。
2. 結果が「unknown」になることがある（上流の API に支払われたかどうかが分からない場合）。
3. 立会人の Verifier が Provider に接続し、立会人の実行役（executor）と Provider の間で暗号文を中継する。立会人と、Provider までの通信路を信頼する。
4. 立会人の実行役は、セッションの間、API への要求と平文の応答を読む。worker はセッションの間は何も受け取らない。応答を受け取るのは後で、依頼元が証明を検証し、自分の写しを復号してから。
5. 支払いのヘッダーを持つのは立会人で、この 1 回の呼び出しのぶんだけ。worker には渡らない。

右の端末にこれと違う文面（worker が支払いのヘッダーを持つ、など）が出たら、古い版が動いている。録らずに `poc --version` を確かめる。

右の端末に `request hire_worker: accepted` が出ないまま task id だけが表示された場合は、`poc mcp` が `poc serve` の窓口になっていない。Claude Code を閉じず、そのテイクをやめて Claude に見せる。

### 後半（開き直して、記録を読む）

7. 左の端末で、同じ会話を開き直す（task id を覚えているのは会話だけ。道具には task の一覧が無い）。

   ```sh
   claude --continue --allowedTools mcp__subetha-requester
   ```

8. 次のプロンプトを貼り付けて送る。

   ```text
   I am back. For the task you started: call task_status with waitSeconds 50 until its state is done or failed. Then call get_result and audit_task. Report in at most ten short lines, from the requester's record only:
   - the state and how it ended;
   - the whole hire, read from delegated.tree and delegated.children (the top-level "spent" and "summary" count only the hired worker's own calls): how many calls were reserved, how many are verified, which worker made each (by ENS name), and what was used against each budget in test USDC;
   - how many quotes were submitted and how many matched, with the quoted values;
   - for the worker and for the sub-worker: whether the acceptance and the answer signatures are valid;
   - the number of disagreements from audit_task.
   Then one sentence on what this record does not establish. Do not print the worker's answer in full, any file path, or reportFileAbsolute.
   ```

9. まとめが出たら 5 秒そのままにして、収録を止める。

`claude --continue` が別の会話を開いてしまったときは、右の端末の `accepted task-…` の task id を、プロンプトの先頭に `The task id is task-….` と書き足して送る（task id は秘密ではない）。

### うまくいかないとき（道具を使わずに同じことをする）

Agent がつまずいても、`poc serve` が動いていれば、左の端末から同じ依頼元に直接頼める。**出力をそのまま映さない**（結果の JSON には絶対パスが入っている）。下の行は必要な項目だけを取り出す。`jq` の項目名はリハーサルで確かめる。

- 雇う（Agent が `hire_worker` まで行けなかったとき。行けていたら**打たない**。二重に雇うことになる）:

  ```sh
  poc serve submit --data-dir ~/poc-video/data --name research.subetha-agents.eth --apis eth-snapshot --per-call 12000 --total 30000 --max-calls 2 --expires-min 30 --delegated --max-children 1 --child-names worker-01.subetha-agents.eth --task "Ask the requester to hire one sub-worker (worker-01.subetha-agents.eth) for one of this task's paid APIs, with at most 1 paid call and a total budget of at most 12000 in the asset's smallest unit. When it has answered, answer in two or three sentences and add one claim per value you state, quoting the value exactly as the sub-worker's call response gives it and citing that sub-worker's childTaskId and call number."
  ```

- 終わるのを待つ:

  ```sh
  poc serve status <taskId> --wait 50 --data-dir ~/poc-video/data | jq '{state}'
  ```

- 結果:

  ```sh
  poc serve result <taskId> --data-dir ~/poc-video/data | jq '{state, endedBecause, tree: .delegated.tree, subWorkers: [.delegated.children[] | {ensName, status, calls: .reservedCalls}], quotes: [.quotes[] | {quote, status}]}'
  ```

- 監査（`file` の項目は絶対パスなので取り出さない）:

  ```sh
  poc audit <taskId> --data-dir ~/poc-video/data | jq '{taskId, disagreements}'
  ```

これらの行は `~/poc-video/data` と打つので、打った行そのものにはホームのパスは出ない（`~` のまま表示される）。この 4 行はまだ一度も実行していない（リハーサル 1 では使わなかった）。次のリハーサルで確かめる。

この予備の画で撮った場合、E1 の「私の Agent が…」という行は画面と合わなくなる。そのテイクは使わず、Agent でやり直すのが原則。予備の画を使うのは、E3 の一部（監査の 1 行）を差し替えるときだけにする。

`hire` が `failed` で終わったとき、`over_ceiling`・`rate_limited`・`private_capacity` が出たとき: 画面をそのまま残して Claude に見せる。上限や設定をその場で変えない。3 分待ってから次のテイク。支払い済みの呼び出しは戻らない。

## 第 7 稿 4. 端末の 1 行（N2・T）— 第 7 稿では撮らない

**第 7 稿ではこの節の 2 本は使わない。** `cast` の行は録画 E でページに出ているものを映すだけにし、npm の行はカード V6 にある。下は以前の稿の手順で、`cast` の行を自分で試したいとき（リハーサルで出力を一度確かめておくとよい）のために残してある。

### 録画 N2: 署名を自分で確かめる（約 10 秒）

コマンドは、ページ `https://demo.subethalabs.com/hire/39ca7ae45f03e9a002da51f1` の「Check the signatures yourself」に出ているものをそのまま使う（下はその写し。ページと違っていたらページが正しい）。

収録の前に（映さない）:

```sh
cd && cd poc-video/check
curl -s https://demo.subethalabs.com/api/hire/39ca7ae45f03e9a002da51f1 > hire.json
clear
```

この 1 行が確かめるのは、**公開されている署名が、hire の記録にある署名用のアドレス（`hire.signedTexts.signer`）のものであること**まで。そのアドレスが ENS 名のレコードと同じかどうかは、この行では分からない（ページに別の 1 行、ENS の読み出しが出ている。動画では実行しない）。原稿もそこまでしか言っていない。

収録を始めて、次の 1 行を実行する（worker の答えの署名）。

```sh
cast wallet verify --address "$(jq -r '.hire.signedTexts.signer' hire.json)" "$(jq -r '.hire.signedTexts.answer.text' hire.json)" "$(jq -r '.hire.signedTexts.answer.signature' hire.json)"
```

`Validation succeeded. Address 0x3b20…9Bb3 signed this message.` が出たら 5 秒そのままにして止める（この表示はリハーサルで確かめる。台本の空欄の 1 つ）。失敗の表示が出たら録らずに Claude に見せる。

### 録画 T: npm の 1 行（約 5 秒）

端末を `clear` して収録を始め、次の 1 行を打つ（貼り付けでよい）。実行してもよい（すでに入っていれば、入れ直すだけ）。実行した場合、出力にホームのパスが出ないことをリハーサルで確かめる。出るなら、打った行だけを映して Enter は押さない。

```sh
npm install -g @subetha/proof-of-call
```

## 第 7 稿 5. ブラウザの録画（F・H1・E）

ブラウザは 1920×1080、タブは 1 つ、ブックマークバーなし。どれも支払いは起きない。**3 本とも、アドレスバー（`demo.subethalabs.com/hire…`）を画面に入れる**（公開のページの記録であって、Mac で行った hire ではないことが画で分かるように）。第 7 稿で撮るのは、下の「録画 F」「録画 H1」「録画 E」の 3 つ。「録画 N1」「録画 P」は録画 E にまとまったので、単独では撮らない。

### 録画 E: ENS の場面（第 7 稿の E1、約 25 秒。新しい）

その場で名前を解決するところを見せる。**Hire は押さない。** 組み立てのときに、段階ごとに 1 行ずつ説明を載せる（`ENSv2 · Sepolia · subname` / `ENSIP-26 text records · address record · read at one pinned block` / `Directory: the subname registry's events, read on chain` / `Anyone can check a signature: one command`）。そのため、ページの一番上の 80 px ほどには大事な文字を置かない。

1. `https://demo.subethalabs.com/hire` を開く。
2. 名前の欄に `research.subetha-agents.eth` と打つ（すでに入っていれば、消して打ち直す）。
3. 「Resolve」を押す。レコード（アドレス、`agent-endpoint[mcp]`、`agent-context`、ブロック番号）が出たら 6 秒。
4. ページにある、チェーン上の Agent の一覧（`subetha-agents.eth` の下の名前。`research` と `worker-01` が並ぶ）が見える位置へ動かして 6 秒。**2 つの名前が出ていることを、撮る前に確かめる**（出ていなければ録らずに Claude に伝える）。
5. `https://demo.subethalabs.com/hire/39ca7ae45f03e9a002da51f1` を開き、「Check the signatures yourself」を開いて、`cast wallet verify` の行が読める位置で 5 秒映して止める。このコマンドは**実行しない**（映すだけ。読み上げもしない）。

### 録画 H1: worker の答えと、その写し（第 7 稿の X1、約 20 秒）

第 7 稿では、実演の直後に「もし Agent が呼び出しを飛ばしたら」の例として出る。**2 枚目のカードは、worker が仕事をしたものではない。** このデモのサービスが、雇われた worker の答えをそのまま写して、有料の呼び出しなしで提出したもの。原稿も「the same answer … handed in with no paid call behind it」と言っていて、worker とも Agent とも呼んでいない。

組み立てのときに、写しのカードの上に説明を 1 つ載せる（`A copy made by this demo: same words, no paid call`）。そのため、**ページの一番上の 80 px ほどには大事な文字を置かない**（少し下げた位置から撮る）。

1. `https://demo.subethalabs.com/hire/155cf60c4d34e70a4af7dfa7` を開く。
2. 雇われた worker のカード（答えと、引用 6 件中 6 件が一致）を 5 秒。
3. ゆっくり下へ。写しのカード（同じ文面、6 件中 0 件、支払いなし）を 9 秒映して止める。「6」と「0」の数字が、原稿の「Six values claimed. Zero backed.」のところで読める位置にあること。**カードに付いているページ自身の説明（`Local labelled no-call worker (no ENS name, no signature, run by this service): it hands in the hired worker's answer and claims word for word, without asking for any paid call.`）が読める大きさで入るようにする。**
4. **その下の「disclosures」の節まで下げない**（動画で言わない言葉の否定形が並んでいる）。入ってしまったら、組み立てで切る。

### 録画 N1: 署名の確認の欄 — 第 7 稿では録画 E の 5 に入った（単独では撮らない）

1. `https://demo.subethalabs.com/hire/39ca7ae45f03e9a002da51f1` を開く。
2. 「Check the signatures yourself」を開き、`cast wallet verify` の行（worker と、下の worker の分）が見える位置で 6 秒映して止める。その下に出ている ENS の読み出しの 1 行（名前のアドレスを Sepolia から読む行）も、入るなら一緒に入れる。**アドレスバー（`demo.subethalabs.com/hire/…`）を画面に入れる。** これが公開のページの hire であって、直前に Mac で行った hire ではないことが、画で分かるようにするため。

### 録画 P: `/hire` の最初の画面 — 第 7 稿では録画 E の 1〜3 に入った（単独では撮らない）

1. `https://demo.subethalabs.com/hire` を開く。
2. 名前の欄に `research.subetha-agents.eth` と打つ（すでに入っていれば、消して打ち直す）。
3. 「Resolve」を押す。レコード（アドレス、エンドポイント）が出たら 4 秒。
4. API の選択と「Nested hire」のチェックが見える位置まで下げて 3 秒。チェックを入れてもよい。**「Hire」は押さない**（1 回の hire は約 35 秒かかり、公開の回数の上限も使う）。

### 録画 F: 終わった hire のページ（第 7 稿の S1、動画の最初の画。約 22 秒）

**動画はこの画から始まる。** 最初の 1 秒から、製品そのものが映っているようにする（ページを開く操作は映さない。開いた状態から収録を始める）。組み立てのときに `TESTNET` と `Public page: SubEtha's sponsored requester` の 2 つの印を載せるので、ページの一番上の 80 px ほどには大事な文字を置かない。

1. `https://demo.subethalabs.com/hire/39ca7ae45f03e9a002da51f1` を開いておく。
2. 収録を始める。先頭の VERIFIED のバッジと、全体の 1 行（`1 verified call(s) · 1 by its sub-worker`）を 8 秒。動かさない。
3. ゆっくり下へ。予算の木（test USDC）、2 つの worker の注記（`LLM agent (Anthropic Claude via API)` と `deterministic script, no model`）を 10 秒。
4. 取引のリンクが見える位置で 4 秒映して止める。「disclosures」の節までは下げない。

## 第 7 稿 6. 映さないもの

- 鍵のファイル（`funding.key`）と、その中身。`router-access.json` の中身（公開の値でも、ファイルは開かない）。
- ホームのパス（`/Users/…`）。出やすい場所:
  - `poc serve` の最初の行（`serving on …/serve.sock`）と、ロックについての表示 → ⌘K で消してから録る。
  - `poc setup`、`poc audit` の出力（`file` の項目）、`poc serve result` の出力 → そのまま映さない。
  - `get_result` の `reportFileAbsolute` → Claude Code の道具の結果は折りたたまれたままにする。**展開のキーを押さない。**
  - Claude Code の起動時の表示とシェルのプロンプト → 利用者名が出ない形（フォルダ名だけ、または `~` から始まる形）ならよい。
  - ブラウザでローカルのファイルを開かない（レポートの HTML は映さない）。
- 環境変数、ほかのタブ、通知。
- 組み立ての前に、Claude が録画のコマ送りで `/Users/` が映っていないかを確かめる。

映ってよいもの: `poc serve` の `requester: disclosure: …` の 5 行（「3. 録画 M」の 5 に趣旨がある）。隠す必要はない。気をつけるのは枠の取り方だけ（「`poc serve` を起動する」の「右の端末の大きさ」）。支払いの id（`paymentId=…`）、task id、アドレスも映ってよい。

## 第 7 稿 7. 声の録音と組み立て

声の録り方は、後半の「旧 3. 声の録音」と同じ（場面の間は 2 秒黙る。場面の中では 1 秒以上黙らない。言い間違えたら 2 秒黙って、その場面の最初から）。読むのは [NARRATION-v7.md](NARRATION-v7.md) の英語の行。

- **言い切る。** 第 7 稿はピッチの調子で、短い文を一つずつ言い切る。語尾を上げない。「maybe」「kind of」のような言葉を足さない。細かい但し書きは台本の表と画面にあり、声には入れない。
- いちばん強く読む行: S2「That cannot run on "trust me".」、D2「Now I quit Claude Code. Nothing stops.」「No LLM ever signs.」、X1「Six values claimed. Zero backed. Caught.」（X1 の 3 つは、1 つずつ間を置く）。
- S1 は、画面に製品が映っている上で読む。「This is Proof of Call.」のあと一拍。
- D3 は「has hired」と読む（「これから雇う」ではなく「もう雇っている」）。リハーサル 1 では、Claude Code を終了する約 1 秒前に、下の worker が決まっていた。
- D4・R1 の「About forty seconds」「One paid call」「Both prices」「Both workers」は、リハーサル 1 で確かめた値（39 秒、1 回、2 つの価格）。**使うテイクの画面と違ったら、読む前に原稿を直す**（Claude に伝える）。「Both prices … found in the proven response」は 2 つの価格についての文で、答え全体が正しいという文ではない。言い換えて広げない。
- X1 は「the same answer … handed in with no paid call behind it」と読む。「this agent」「this worker」と言い足さない（映っているのは、デモのサービスが作った写し）。
- B1 の「sees each call in plain text」は省かない。SubEtha が 2 つの worker と公開ページの依頼元も動かしていることは、声では言わず、カード V5 の下の行に書いてある。
- 言わない言葉: `poc serve`、mandate、「no wallet needed」（カード V6 に書いてある）。台本の「Do not say」も見ておく。
- 原稿は 392 語で、全体で約 3 分 43 秒が目安。3 分 55 秒を超えそうなら、台本の「Cut order if the read runs long」の順に減らす。

録画は `demo/video/takes/screen/` に `f.mov`・`mac.mov`・`h1.mov`・`e.mov` の名前で置く。声を切り分け、`timeline.json` を書いて、まとめる。**どちらのコマンドにも原稿のファイル名を付ける。**

```sh
VIDEO_NARRATION=NARRATION-v7.md uv run --no-project --with pillow python demo/video/build.py split demo/video/takes/<声のファイル>
```

```sh
VIDEO_NARRATION=NARRATION-v7.md uv run --no-project --with pillow python demo/video/build.py build
```

`demo/video/takes/timeline.json` の形（秒数は録画を見て決める。Claude に頼める）:

```json
{"scenes": [
  {"id": "S1", "clip": "screen/f.mov", "in": 0, "out": 0},
  {"id": "S2", "card": "V2"},
  {"id": "S3", "card": "V3"},
  {"id": "D1", "clip": "screen/d1.mp4", "in": 0, "out": 0},
  {"id": "D2", "clip": "screen/d2.mp4", "in": 0, "out": 0},
  {"id": "D3", "clip": "screen/d3.mp4", "in": 0, "out": 0},
  {"id": "D4", "clip": "screen/d4.mp4", "in": 0, "out": 0},
  {"id": "R1", "clip": "screen/r1.mp4", "in": 0, "out": 0},
  {"id": "X1", "clip": "screen/h1.mov", "in": 0, "out": 0},
  {"id": "E1", "clip": "screen/e.mov", "in": 0, "out": 0},
  {"id": "B1", "card": "V5"},
  {"id": "C1", "card": "V6"}
]}
```

`build.py` は 1 場面に 1 つの画しか置けず、画の上に文字や図を載せることもできない。だから、組み立ての前に次を済ませる（Claude に頼める。速度は変えない）。

- **分割画面（D1〜D4・R1）**: `mac.mov` から場面ごとに端末の部分を切り出し、右側に流れの図を置いた 1 枚絵の左に重ねて、`d1.mp4`〜`r1.mp4` を作る。図は場面ごとに 1 枚（どこが光っているかが違う）。図がまだ無いので、これは新しい作業（台本の見積もりで約 2.5 時間）。**分割画面をやめる場合は、`mac.mov` をそのまま `crop` で指定すればよい**（その判断はオーナー）。
- **説明の文字**: 録画 F の 2 つの印、録画 H1 の 1 行、録画 E の 4 行、D4 の `Waits cut`。
- **録画 E のつなぎ**: `/hire` のページと、終わった hire のページを続けて撮っていれば、そのまま 1 本で使える。

分割画面にするために、録るときに気をつけること: 端末は 1 つあたり横 100 文字ほどまで、文字は 18〜20 pt。左（Claude Code）と右（依頼元）を、それぞれ切り出して幅 1150 px ほどに縮めても読める大きさにする。

カードを直したときの描き出し（4 枚だけ）:

```sh
uv run --no-project --with playwright python demo/video/render-cards.py V2 V3 V5 V6
```

## 第 7 稿 8. 録画ごとの確認

- [ ] **カード**: V2（なぜ今か）・V3（4 つの段階）・V5（前から／新しく／今 → 次。下の行に「SubEtha also runs both workers and the public page's requester」）・V6（最後の 1 行、URL、npm）が `cards/` にあり、文面が台本の場面の表と合っている。
- [ ] **F**: 最初のコマから製品のページが映っている。アドレスバーが入っている。VERIFIED のバッジ、全体の 1 行、予算の木が映っている。上の 80 px ほどに大事な文字が無い。disclosures の節が入っていない。
- [ ] **H1**: 上の 80 px ほどに大事な文字が無い（説明の 1 行を載せる場所）。2 枚のカードの答えが同じ文面だと読める。写しのカードの、ページ自身の説明（Local labelled no-call worker …）が読める。6 件中 6 件と 6 件中 0 件が映っている。disclosures の節が入っていない。
- [ ] **E**: 名前を打つところ、Resolve、レコード（アドレス、エンドポイント、説明、ブロック）が映っている。一覧に `research` と `worker-01` が出ている。「Check the signatures yourself」の `cast wallet verify` の行が読める。Hire を押していない。
- [ ] **M 前半**: 支払いの範囲を先に書いた。`resolve_worker` の 4 行、mandate の 1 行（API 1 つ、2 回、0.03）、task id が映っている。`hire_worker` の後すぐに Claude Code を閉じ、その後も右の端末に行が出続けている。
- [ ] **M 前半（右の端末）**: 最初の行（ソケットのパス）が映っていない。`bound`・`disclosure` の 5 行（0.1.2 の文面）・`call 1 execution started`・`call 1 VERIFIED`・`ended (answered)` が、流れて消えずに読める。
- [ ] **M 後半**: `claude --continue` で同じ会話に戻った。まとめに、呼び出しの数・誰が呼んだか・検証の結果・引用の一致・監査の食い違いの数がある。絶対パスが無い。道具の結果を展開していない。
- [ ] **M 全体**: 前半と後半が同じテイク（同じ task id）である。別のテイクをつないでいない。
- [ ] **M の順番**: task id が出たらすぐ Claude Code を終了している。原稿は「worker has hired a sub-worker」（もう雇っている）と言うので、`bound` の行が終了の前でも後でも合う。
- [ ] **数字**: 原稿で言う数字（約 40 秒、呼び出し 1 回、答えの 2 つの価格がどちらも応答にある、2 つの worker の署名）が、使うテイクの画面と合っている。違うなら原稿を直す。監査の食い違い 0 は読まないが、画面に映っている。
- [ ] **全部**: 鍵・トークン・環境変数・`/Users/`・通知・ほかのタブが映っていない。

提出の前の確認は、後半の「旧 6. 提出の前の確認」のうち、長さ・解像度・字幕・映してはいけないもの・`docs/SUBMISSION.md` との一致の項目を使う。初見の人への確認（後半の「録画の前に: 初見の人への確認」）は第 7 稿でも行う。2 つ聞く。(1) 最初の 3 場面（録画 F、カード V2、カード V3）を見せて、「これは何のための道具ですか」と聞く。「雇った Agent が本当に有料 API を呼んだかを、自分の側で確かめるもの」という趣旨なら合格。(2) 録画 F の VERIFIED のバッジを見せて、「この印は何を保証していますか」と聞く（合否の基準は後半の節と同じ）。

**提出の前に、もう 2 つ。** (a) ETHGlobal の Agentic Markets の案内ページで、動画の決まり（長さ、解像度、声、画面に出してよいもの）を自分の目で確かめる。この手順書の「規則」は過去のイベントのページからの調べで、今回のページそのものは読めていない。(b) 仕様・プロンプト・計画の文書をリポジトリに入れる決まりがあるか、同じページで確かめる。今リポジトリにあるものと、足りないかもしれないものは、台本の最後の節に書いてある。

---

# 以前の台本の手順（予備。第 7 稿では使わない）

ここから下は、2 つの端末の実演の台本（[../VIDEO-SCRIPT.md](../VIDEO-SCRIPT.md)、原稿は [NARRATION.md](NARRATION.md)）と、第 3 稿のための手順。書かれた当時のまま残してある。

## 旧 1. 準備（録画の前、画面に映さない）

### 画面

- 外部ディスプレイ（表示 1920×1080）を使う。QuickTime Player の「新規画面収録」で**画面全体**を録ると 3840×2160（16:9）になる。
- 通知を止める（集中モード）。Dock とメニューバーは自動的に隠す設定にする。デスクトップのファイルは隠す。
- ブラウザは録画用のウインドウを 1 つだけにし、ブックマークバーと他のタブを閉じる。

### 端末

- ターミナル（Terminal.app）のウインドウを 2 つ、左右に半分ずつ並べる。**左 = requester、右 = worker**。
- 文字は **22 pt 以上**、背景は明るい色か暗い色のどちらかに統一。1 行に約 70 文字、約 35 行が入る大きさ。
- 両方の端末でリポジトリの最上位に移動し、次を実行する（`<run>` はテイクごとに新しい名前、`<env>` はデモの変数を export する非公開のファイル）。

左（requester）:

```sh
source demo/video/session.sh requester runtime/video-take-1 <env> runtime/video-own-provider.sh
```

右（worker）:

```sh
source demo/video/session.sh worker runtime/video-take-1 <env>
```

これでプロンプトが `requester $` / `worker $` になり、画面が消える。

右の端末は、**デモの変数を読み込んでいない新しいウインドウ**で開く。`session.sh worker` が `<env>` から取り出すのは zkTLS の lab の変数 3 つだけで、Router の認証情報と支払いの鍵は取り出さない（すでにその端末に入っている変数を消すことはしない）。worker のプロセス自体は `env -i` で起動され、受け取るのは `PATH`・`HOME`・worker の作業場所・受け渡しのディレクトリ・lab の変数だけ。

**動画で映す API は自前の Provider**（`provider-x402-base.subethalabs.com/v1/eth/snapshot`、ETH の mark price と 24 時間の変化を返す有料 API、0.01 test USDC）。requester の行の 4 番目の引数は、デモの API をこの Provider に向けるファイルで、`DEMO_PROFILE`・`DEMO_API_HOST`・`DEMO_API_PATH`・`DEMO_UPSTREAM_PAY_TO` を export する。中身（秘密の値は無い。`runtime/` の下に置けば Git の対象外）:

```sh
export DEMO_PROFILE=priv-a-x402-get
export DEMO_API_HOST=provider-x402-base.subethalabs.com
export DEMO_API_PATH=/v1/eth/snapshot
export DEMO_UPSTREAM_PAY_TO=0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1
export DEMO_UPSTREAM_MAX=10000
export DEMO_PER_CALL_MAX=11000
export DEMO_TOTAL_MAX=30000
export DEMO_ROUTER_OUTBOUND_ADDRESS=0x8763Ce96FFacE4C7A92D40B049704632785b2b19
. <受信の facilitator の URL を export する非公開のファイル>
```

上限の 3 行と下の 2 行は、録画の前の確認（preflight）が読む値。

**最後の行に注意。** デモ用の Router は、受信の決済に自前の facilitator を使う。その URL（`DEMO_INBOUND_FACILITATOR_URL`）には呼び出し用の token が入っているので、値をこのファイルに直接書かない。token をファイルから読み込む非公開のファイル（Router の作業ツリーにある）を、上のように読み込むだけにする。録画する端末でこの変数を手で打たない。`env`・`echo`・`set -x` で映さない。この行を省くと、preflight の facilitator の確認が「未確認」になるだけで、ほかは動く。

### 動作の確認

1. 支払いの範囲を [REHEARSAL.md](REHEARSAL.md) に書き足す。
2. requester の端末で preflight を流す（支払いは起きない。手元の `runtime/<名前>` に試験用の鍵とログを作るだけ。`<名前>` は毎回新しくする）。`preflight: GO` の行が出て、最後の JSON が `"ok":true` で、コマンドが成功で終わっていれば進む。`NO-GO` の行が 1 つでもあれば理由が出るので、録画を始めない。Router、API の 402、上限、時計、requester と Router の残高、受信の決済の facilitator を確かめている。

   ```sh
   npx tsx demo/preflight.ts runtime/<名前> --live
   ```

3. 録画なしで 1 テイク流し、`verified: true` と `verified: false` を見る。
4. **3 分待ってから**録画を始める。

### Router の上限（守らないと断られる）

- Router への見積もり（quote）は、同じ呼び出し元から、同じ分（時計の分）に 3 回まで。1 テイクで 2 回使う（D3 と D6 の `plan-call`。D2 は手元の検査で断られるので数えない）。
- zkTLS のセッションは同時に 2 つまで。API を呼ばない worker の呼び出し（D6）は、セッションを 180 秒持ち続ける。
- だから、**テイクとテイクの間は 3 分あける**（リハーサルの後も同じ）。2 つのテイクを同時に流さない。
- 断られたときの表示は 2 通り。`rate_limited` は署名の前で、支払いは起きていない。`private_capacity` は署名の後だが、Router は決済せず、資金は動かない。どちらも 3 分待ってから新しい `<run>` でやり直す。
- 失敗の場面ごとの「何が見えるか・支払ったか・どう戻すか」は [../RELIABILITY.md](../RELIABILITY.md) にある。

| API | 1 回の呼び出し | 1 テイク（2 回） | mandate の値 |
|---|---|---|---|
| **自前の Provider**（動画で映す。`provider-x402-base.subethalabs.com/v1/eth/snapshot`） | 0.011 test USDC | 0.022 | `--upstream-max 10000 --per-call-max 11000 --total-max 30000` |
| 第三者の test API（予備。`tollbooth-hello-testnet.sjwilliams8.workers.dev/hello`。4 番目の引数を付けずに `session.sh` を読み込む） | 0.002 test USDC | 0.004 | `--upstream-max 1000 --per-call-max 2000 --total-max 6000` |

## 旧 2. 画面の録画

場面と場面の間は **3 秒**あける（組み立てで場面ごとに切り出すため）。コマンドはこの手順書からコピーして貼ってよい。打ち間違えたら、そのテイクをやめて「撮り直し」へ。

### 録画 A: 2 つの端末（D1〜D6、約 3 分）

QuickTime で画面全体の収録を始め、次の順に実行する。

**D1（左）** mandate と task（自前の Provider の値。予備の API で撮るときは、`--api` と 3 つの上限を上の表の値に替える）。

```sh
requester mandate --task demo-1 --worker agent-b --profile "$DEMO_PROFILE" --api GET:provider-x402-base.subethalabs.com/v1/eth/snapshot --inbound-network $NET --inbound-asset $USDC --upstream-network $NET --upstream-asset $USDC --upstream-pay-to "$DEMO_UPSTREAM_PAY_TO" --upstream-max 10000 --per-call-max 11000 --total-max 30000 --max-calls 3 --ttl-seconds 900 | brief
```

```sh
requester task --instruction "Get the ETH mark price from the specified API and report it in one line." | brief
```

**D2（左）** `clear` を打ってから、mandate に無い API。`REFUSED`、`payment signed: no` が出る。

```sh
requester plan-call --api GET:not-allowed.example.com/v1/anything | brief
```

**D3（左）** 許可された呼び出し（約 4 秒）。`CALL 1 paid and handed over` が出たら、渡したものを見せる。

```sh
requester plan-call | brief
```

```sh
ls $AGENT_HANDOFF_DIR/call-1
```

**D4（右）** worker（約 4 秒）。**D3 から 3 分以内に始める**（Router のセッションの期限）。

```sh
worker work --call 1 | brief
```

**D5（左）** `clear` を打ってから、検証（約 5 秒）。`verified: true` が出たら 5 秒そのままにする。

```sh
requester verify --call 1 | brief
```

**D6** `clear`（左右とも）を打ってから、API を呼ばない worker。左 → 右 → 左 → 左。

```sh
requester plan-call | brief
```

```sh
worker work --call 2 --skip-api | brief
```

```sh
requester verify --call 2 | brief
```

```sh
requester ledger | brief
```

`verified: false (no_bundle)` と ledger の `calls paid 2 / calls proven 1` が出たら 5 秒そのままにして、収録を止める。

### 録画 B: レポートのページと BaseScan（R1、約 30 秒）

録画 A と**同じテイク**の結果を映す。収録の前に、左の端末で次を実行する（`<run>` は録画 A と同じ）。レポートは、そのテイクの mandate・ledger・保存された verdict だけから作られる 1 枚の HTML。

```sh
requester report --out runtime/video-take-1/report.html
```

```sh
open runtime/video-take-1/report.html
```

```sh
txlinks 1
```

`txlinks 1` が出す 2 つのリンク（1 つ目が requester → Router、2 つ目が Router → API）を、ブラウザの別のタブに 1 つずつ開いておく。タブは左から、レポート、1 つ目の取引、2 つ目の取引の順に並べる。

収録を始めて、次の順に映す。

1. レポートの先頭（Budget）を 3 秒。
2. ゆっくり下へ。`Refused before any payment` → `Verified` のカード（`PASS` が並ぶところ）→ `Not verified` のカード。合わせて 12 秒ほど。
3. 1 つ目の取引のタブを 5 秒（`ERC-20 Tokens Transferred` の From と To が見える位置）、2 つ目の取引のタブを 5 秒映して止める。

### 録画 C: 公開 Router の入口（H1、約 20 秒）

端末を 1 つ、画面いっぱいに開く。収録の前に `cd examples/handover-client` を済ませ、`npm install` をしていなければ済ませ、鍵のファイルの場所を `export BUYER_KEY_FILE=<testnet の鍵のファイル>` で入れて `clear` する（この行は映さない）。この購入は公開の Router で zUSDC 4,000（0.004）を 1 回使う。

収録を始めて、次の 2 つを実行する。

```sh
curl -s https://router.subethalabs.com/x402/v1/handover | jq '.profiles[0] | {profileId, pay, resourceUrl, fee}'
```

```sh
node buy.mjs buy
```

`router: 200 credential_issued` と `upstream: 200` が出たら 5 秒そのままにして止める。

### 録画したファイル

`demo/video/takes/screen/` に `terminals.mov`、`report.mov`、`handover.mov` の名前で置く（このフォルダは Git の対象外）。

## 旧 3. 声の録音

- QuickTime Player の「新規オーディオ収録」か、ボイスメモを使う。静かな部屋で、マイクは口から 15〜20 cm。
- [NARRATION.md](NARRATION.md) の英語の行を、場面の順に読む。**場面と場面の間は 2 秒黙る**（ここで切り分ける）。場面の中では 1 秒以上黙らない。
- 言い間違えたら、2 秒黙ってから**その場面の最初から**読み直す。どの読みを使うかは後で選べる。
- 急がない。全体で 3 分 20 秒前後が目安。4 分を超えそうなら、台本の「削る順」に従って減らす。
- ファイルは `demo/video/takes/` に置く（複数に分かれてもよい）。

## 旧 4. 組み立て

声を場面ごとに切り分ける（場面ごとの長さと語数が出る。場面の数が合わないときは、切れ目の一覧が出る）。

```sh
uv run --no-project --with pillow python demo/video/build.py split demo/video/takes/<声のファイル>
```

`demo/video/takes/timeline.json` に、場面ごとの画面（カード、または録画のどこからどこまで）を書いてから、まとめる。

```sh
uv run --no-project --with pillow python demo/video/build.py build
```

`demo/video/takes/out/` に `proof-of-call-demo.mp4`、`subtitles-en.srt`、`qa.json` ができる。`timeline.json` の秒数（録画の中の場面の位置）を決める作業と、できた動画の確認は Claude に頼める。

## 旧 5. 撮り直し

- **端末（録画 A）**: 新しい `<run>` の名前（`runtime/video-take-2` など）で `source demo/video/session.sh …` を左右ともやり直し、D1 から撮る。前のテイクの支払いは戻らない（1 テイクにつき 2 回ぶん）。mandate は 1 つの `<run>` に 1 つなので、同じ `<run>` の使い回しはできない。
- **レポートと BaseScan（録画 B）**: 使うことにした録画 A のテイクの `<run>` で、`requester report` と `txlinks 1` をやり直す。
- **声**: 場面単位で読み直せばよい。画面の録り直しは要らない。
- **worker の場面（D4）で `FAILED at stage: session`、`executor_session_failed` が出たとき**: Provider が支払いつきの要求に 200 以外を返した場合に起きる（2026-12-04 の繰り返し実行で、自前の Provider への 11 回のうち 1 回。理由は分かっていない）。requester から Router への支払い（0.011 test USDC）は済んでいて、上流への支払いは起きていない。その呼び出しは再開できない。3 分待って、新しい `<run>` で D1 から撮り直す。続けて起きるなら、予備の第三者の test API に切り替える。
- そのほかの失敗（`plan-call` や `work` がエラー）: 画面をそのまま残して Claude に見せる。上限や設定は変えない。失敗の場面ごとの説明は [../RELIABILITY.md](../RELIABILITY.md) の「Failure modes」。

## 第 3 稿（依頼元の Agent が主役）で撮る場合

**第 5 稿ができる前の本命だった手順。今は予備。** 台本は [../VIDEO-SCRIPT-agent-mode.draft.md](../VIDEO-SCRIPT-agent-mode.draft.md)、読み上げは [NARRATION-v2.md](NARRATION-v2.md)。上の旧 1〜旧 5 は、2 つの端末の実演の台本（[../VIDEO-SCRIPT.md](../VIDEO-SCRIPT.md)）で撮るときの手順で、これも予備として残してある。

作り方は同じ（画面は無音で録り、声は別に録り、`build.py` でまとめる）。画面の録画は 4 本。

**録画の時期**: レポートと公開の最初の画面の文言が、元のセッションの修正（PR #5、「引用は検証済みの応答の値と一致する。答えの作られ方は示さない」の趣旨）で少し変わる。PR #5 が main に入り、公開の機械に再配備されたという連絡が来てから録る。録画 R・T は、その main を取り込んだこのリポジトリで撮る（レポートは新しい文言で書き出される）。声の原稿は、この修正に合わせ済み。

| 録画 | 場面 | 場所 | 支払い |
|---|---|---|---|
| P1: 公開の最初の画面 | S1・S2・S9 | `https://demo.subethalabs.com/` | なし（記録済みの実行を見せるだけ） |
| R: 依頼元の Agent | R1〜R4 | この Mac の Claude Code、ローカル Router（8510） | 2 回、0.022 test USDC（ごまかす方は 0） |
| T: タスクのレポート | S6 | この Mac（録画 R と同じセッションのレポート） | なし |
| P2: 公開の実行の画面 | S11 | `https://demo.subethalabs.com/run` | なし（拒否は無料で、1 時間の有料の回数にも数えない） |

### 録画 P1: 公開の最初の画面（約 40 秒）

ブラウザを 1920×1080 で開き、ほかのタブとブックマークバーを閉じる。

1. `https://demo.subethalabs.com/` を開き、見出しと Worker A / B の 2 枚を 5 秒映す。
2. 「Reveal the evidence」を押す。証拠の 2 枚（`Payment recorded` が両方、`Call verified` と `Call not verified`）を 10 秒映す。
3. 少し下へ。3 つの印（`CALL VERIFIED`・`QUOTE MATCHED`・`NOT CHECKED`）を 5 秒。
4. 値 `1569.7` を押し、「わざと誤り」の注記を 8 秒映して止める。

### 録画 R: 依頼元の Agent（約 2 分。待ちは切る）

**準備（画面に映さない。1 回だけ）**

- 起動スクリプトは Git 管理外の `runtime/requester-mcp-start.sh`（Claude が用意済み）。Router の URL・token・支払いの鍵は、非公開の env ファイルから読み込むだけで、何も表示しない。データの置き場所は、起動のたびに新しい名前で作る。
- Claude Code に登録する（ホームのパスが入るので、録画の外で打つ）:

```sh
claude mcp add proof-of-call-requester -- <リポジトリの場所>/runtime/requester-mcp-start.sh
```

- 依頼元の通算の上限は 0.06 test USDC（0.03 の mandate を 2 回出すため。オーナーの承認済み、起動スクリプトに設定済み）。支払いを抑えているのは mandate の上限（合計 0.03、1 回 0.012）。1 回の呼び出しは 0.011 なので、3 回目は合計を超えて支払いの前に断られ、1 テイクの支払いは 2 回・0.022 まで。ごまかす方は呼び出しを頼まない。
- 3 分の間隔の決まり（「Router の上限」の節）を守る。

**収録**

1. 端末を画面いっぱいに開き、リポジトリの最上位で Claude Code を起動する（道具の確認の問い合わせを省くため、この道具だけを許可して起動する）。

```sh
claude --allowedTools mcp__proof-of-call-requester
```

2. 収録を始め、次のプロンプトを貼り付けて送る（リハーサルでは 81 秒。待ちは編集で切る）。

```text
You manage a research subagent through the proof-of-call-requester tools. Look at the providers, then give the subagent a budget of 0.03 test USDC in total (at most 0.012 per call, at most 3 calls, valid 15 minutes) and only the ETH and SOL snapshot APIs. Hire a subagent of kind claude-subagent to answer: "Which moved more over the last 24 hours in percent, ETH or SOL? Give both mark prices." Wait for it with task_status (use waitSeconds). When it finishes, show me its answer, which paid calls were verified, which quotes matched, what was spent against the budget, and the report path as the relative reportFile (never the absolute path). Then hire a second subagent of kind cheating under the same mandate (do not create another mandate) with the same task, and show me the difference between the two results. Say plainly what the requester's record establishes and what it does not.
```

3. 最後のまとめが出たら、上から下までゆっくりスクロールして止める。

**ホームのパスを映さない。** `get_result` の結果には、レポートの絶対パス（`reportFileAbsolute`）も入っている。Claude Code は道具の結果を折りたたんで表示するので、録画中は道具の結果を開かない（展開のキーを押さない）。Claude Code の起動時の表示に作業場所が出る場合は、`~` から始まる形なら利用者名は映らない。組み立ての前に、Claude が録画のコマ送りで `/Users/` が映っていないかを確かめ、映っていればその部分を切るか、`timeline.json` の `crop` で外す。

### 録画 T: タスクのレポート（約 20 秒）

録画 R のまとめに出た `reportFile`（データの置き場所からの相対のパス）のファイルを、ブラウザで開く。ブラウザのアドレスバーにはファイルの絶対パス（ホームのパス）が出るので、**この録画はページの本文だけを映す**（QuickTime の「選択部分を収録」でページの中身だけを選ぶ。全画面で録った場合は、組み立てで `crop` してアドレスバーを外す）。答え → 引用の 1 つ（値と、どの呼び出しのどの項目か）→ その呼び出しの 2 つの取引、の順に映す。続けて、ごまかす方のレポート（同じ置き場所のもう 1 つの `report.html`）の見出し「None of the submitted quotes matched a proven API response」と「NO SUCH PAID CALL」を 5 秒映す（R4 の画面に使える）。

### 録画 P2: 公開の実行の画面（約 30 秒）

1. `https://demo.subethalabs.com/run` を開く。
2. 「Ask to be paid for a different API」を選んで Run。`refused before any payment` が出たら 5 秒映す（数秒で出る。支払いは起きない）。
3. 上の「Connect your agent」を開き、1 行のコマンドとプロンプトを 5 秒映して止める。

公開のページでは「Return a report without calling the API」を流さない（Router のセッションを 180 秒つかみ、後の実行を待たせる）。

### 組み立て

録画は `demo/video/takes/screen/` に `p1.mov`・`requester.mov`・`report.mov`・`p2.mov` の名前で置く。組み立てのときは、読み上げの原稿を指定する。

```sh
VIDEO_NARRATION=NARRATION-v2.md uv run --no-project --with pillow python demo/video/build.py build
```

### 録画の前に: 初見の人への確認（必ず行う）

第 2 稿は、同じ答えが 2 枚並び、片方にだけ `Call verified` の印が付く画面から始まる。この印が「答えが正しい」という意味に受け取られると、動画全体が事実と違う主張になる。録画の前に、次を 1 回行う。

1. この仕組みを知らない人に、最初の 30 秒ぶんの画面（最初の画面と、証拠を見せた後の画面）を、説明なしで見せる。
2. 「この印は、何を保証していますか」と聞く。
3. 答えが「API の呼び出しが実際に起きて、立ち会いのもとで確認された」という趣旨なら合格。録画に進む。
4. 答えが「答えが正しい」「この worker は信頼できる」という趣旨なら不合格。録画を始めず、画面かナレーションを直してから、別の人でやり直す。
5. 誰に（役割だけでよい）、いつ見せ、どう答えたかを [REHEARSAL.md](REHEARSAL.md) に書く。

## 旧 6. 提出の前の確認

- [ ] 長さが 2:00〜4:00（`qa.json` の `within_2_to_4_minutes`）。
- [ ] 1280×720 以上（出力は 1920×1080）。
- [ ] 全編を通して見て聞く。字幕が話した言葉と合っている。違うところは、字幕（`NARRATION.md`）か読みのどちらかを直す。
- [ ] 環境変数・鍵・個人のタブや通知が映っていない。
- [ ] 拒否された呼び出し、`verified: true`、`verified: false` が 1 回ずつ映っている。
- [ ] 画面の内容が、そのテイクの実行結果そのままである（別のテイクをつないでいない。R1 のレポートと取引は録画 A と同じテイクのもの）。
- [ ] `docs/SUBMISSION.md` の文面と、動画で言っていることが合っている。
