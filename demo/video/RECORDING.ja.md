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
```

`DEMO_PROFILE` の値は Router の記録からの推定で、この手順ではまだ流していない。違っていれば Router が署名の前に断り、支払いは起きない。

### 動作の確認

- ローカルの Router が動いていること（`curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8510/health` が `401` を返せば起動している）。
- requester の test ウォレットに、1 テイクぶんの test USDC があること（下の表）。
- 支払いの範囲を [REHEARSAL.md](REHEARSAL.md) に書き足してから始める。
- 本番の録画の直前に、録画なしで 1 テイク流す。受信の決済は第三者の facilitator を通るので、そこが止まっていると `plan-call` が通らない。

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
- 途中で失敗したとき（`plan-call` や `work` がエラー）: 画面をそのまま残して Claude に見せる。上限や設定は変えない。

## 6. 提出の前の確認

- [ ] 長さが 2:00〜4:00（`qa.json` の `within_2_to_4_minutes`）。
- [ ] 1280×720 以上（出力は 1920×1080）。
- [ ] 全編を通して見て聞く。字幕が話した言葉と合っている。違うところは、字幕（`NARRATION.md`）か読みのどちらかを直す。
- [ ] 環境変数・鍵・個人のタブや通知が映っていない。
- [ ] 拒否された呼び出し、`verified: true`、`verified: false` が 1 回ずつ映っている。
- [ ] 画面の内容が、そのテイクの実行結果そのままである（別のテイクをつないでいない。R1 のレポートと取引は録画 A と同じテイクのもの）。
- [ ] `docs/SUBMISSION.md` の文面と、動画で言っていることが合っている。
