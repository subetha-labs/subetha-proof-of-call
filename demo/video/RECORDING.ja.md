# デモ動画の録画の手順書

台本は [../VIDEO-SCRIPT.md](../VIDEO-SCRIPT.md)、読み上げる原稿（日本語の訳つき）は [NARRATION.md](NARRATION.md)、リハーサルの記録は [REHEARSAL.md](REHEARSAL.md)。

## 作り方

ETHGlobal Tokyo の提出動画と同じ作り方にする。

1. **画面**を無音で録る（実時間。3 本: 2 つの端末、レポートのページと BaseScan、公開 Router の入口）。
2. **声**を別に録る（本人の声。場面の間に 2 秒あける）。
3. `build.py` で **1 本にまとめる**（カード 5 枚 + 画面 + 声 + 英語字幕）。

声と画面を別に録るので、打ちながら話す必要はない。待ち時間は切ってよく、終わった画面を止めておくのもよい。**速度は変えない。合成音声は使わない。**

所要時間の目安: 準備 15 分、画面の録画 15 分（1 テイク約 3 分）、声の録音 15 分、組み立てと確認 15 分。

## 規則（提出の条件）

- 2〜4 分。720p 以上。早送りなし。
- ナレーションは本人の声。合成音声（TTS・AI の音声）は不可。
- スマートフォンで画面を撮らない。
- 環境変数・鍵・トークンを画面に出さない（`env`、`cat`、`echo $…` を録画中に打たない）。

## 1. 準備（録画の前、画面に映さない）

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

## 2. 画面の録画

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

## 3. 声の録音

- QuickTime Player の「新規オーディオ収録」か、ボイスメモを使う。静かな部屋で、マイクは口から 15〜20 cm。
- [NARRATION.md](NARRATION.md) の英語の行を、場面の順に読む。**場面と場面の間は 2 秒黙る**（ここで切り分ける）。場面の中では 1 秒以上黙らない。
- 言い間違えたら、2 秒黙ってから**その場面の最初から**読み直す。どの読みを使うかは後で選べる。
- 急がない。全体で 3 分 20 秒前後が目安。4 分を超えそうなら、台本の「削る順」に従って減らす。
- ファイルは `demo/video/takes/` に置く（複数に分かれてもよい）。

## 4. 組み立て

声を場面ごとに切り分ける（場面ごとの長さと語数が出る。場面の数が合わないときは、切れ目の一覧が出る）。

```sh
uv run --no-project --with pillow python demo/video/build.py split demo/video/takes/<声のファイル>
```

`demo/video/takes/timeline.json` に、場面ごとの画面（カード、または録画のどこからどこまで）を書いてから、まとめる。

```sh
uv run --no-project --with pillow python demo/video/build.py build
```

`demo/video/takes/out/` に `proof-of-call-demo.mp4`、`subtitles-en.srt`、`qa.json` ができる。`timeline.json` の秒数（録画の中の場面の位置）を決める作業と、できた動画の確認は Claude に頼める。

## 5. 撮り直し

- **端末（録画 A）**: 新しい `<run>` の名前（`runtime/video-take-2` など）で `source demo/video/session.sh …` を左右ともやり直し、D1 から撮る。前のテイクの支払いは戻らない（1 テイクにつき 2 回ぶん）。mandate は 1 つの `<run>` に 1 つなので、同じ `<run>` の使い回しはできない。
- **レポートと BaseScan（録画 B）**: 使うことにした録画 A のテイクの `<run>` で、`requester report` と `txlinks 1` をやり直す。
- **声**: 場面単位で読み直せばよい。画面の録り直しは要らない。
- **worker の場面（D4）で `FAILED at stage: session`、`executor_session_failed` が出たとき**: Provider が支払いつきの要求に 200 以外を返した場合に起きる（2026-12-04 の繰り返し実行で、自前の Provider への 11 回のうち 1 回。理由は分かっていない）。requester から Router への支払い（0.011 test USDC）は済んでいて、上流への支払いは起きていない。その呼び出しは再開できない。3 分待って、新しい `<run>` で D1 から撮り直す。続けて起きるなら、予備の第三者の test API に切り替える。
- そのほかの失敗（`plan-call` や `work` がエラー）: 画面をそのまま残して Claude に見せる。上限や設定は変えない。失敗の場面ごとの説明は [../RELIABILITY.md](../RELIABILITY.md) の「Failure modes」。

## 第 3 稿（依頼元の Agent が主役）で撮る場合

**これから撮る本命はこちら。** 台本は [../VIDEO-SCRIPT-agent-mode.draft.md](../VIDEO-SCRIPT-agent-mode.draft.md)、読み上げは [NARRATION-v2.md](NARRATION-v2.md)。上の 1〜5 は、2 つの端末の実演の台本（[../VIDEO-SCRIPT.md](../VIDEO-SCRIPT.md)）で撮るときの手順で、予備として残してある。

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

## 6. 提出の前の確認

- [ ] 長さが 2:00〜4:00（`qa.json` の `within_2_to_4_minutes`）。
- [ ] 1280×720 以上（出力は 1920×1080）。
- [ ] 全編を通して見て聞く。字幕が話した言葉と合っている。違うところは、字幕（`NARRATION.md`）か読みのどちらかを直す。
- [ ] 環境変数・鍵・個人のタブや通知が映っていない。
- [ ] 拒否された呼び出し、`verified: true`、`verified: false` が 1 回ずつ映っている。
- [ ] 画面の内容が、そのテイクの実行結果そのままである（別のテイクをつないでいない。R1 のレポートと取引は録画 A と同じテイクのもの）。
- [ ] `docs/SUBMISSION.md` の文面と、動画で言っていることが合っている。
