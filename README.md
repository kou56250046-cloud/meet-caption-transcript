# 会議の録音と文字起こし（Chrome 拡張）

会議を録音し、拡張の中の Whisper（transformers.js ＋ ONNX）で文字にして保存します。外部とは通信しません。

- ブラウザの会議（Zoom・Teams・Meet など）、デスクトップアプリの会議、対面の会議に使える
- 会議中から、発言の区切りごとに Whisper で順に文字にして表示する
- 止めると音声（`.webm`）と文字起こし（`_whisper.md`）を `ダウンロード/meet-transcripts/` に保存する

v0.3.0 で Meet の字幕の読み取りはやめました。以前の字幕記録は、ポップアップから保存・削除だけできます。

## ダウンロード

**配布ページ: https://kou56250046-cloud.github.io/meet-caption-transcript/**

ボタンから zip を落として展開し、`chrome://extensions` の「パッケージ化されていない拡張機能を読み込む」で
中の `meet-caption-transcript` フォルダを選びます。

- 標準版（Whisper small のみ・約 270MB）: [meet-caption-transcript-standard.zip](https://github.com/kou56250046-cloud/meet-caption-transcript/releases/latest/download/meet-caption-transcript-standard.zip)
- 全部入り（small と large-v3-turbo・約 1GB）: [meet-caption-transcript-full.zip](https://github.com/kou56250046-cloud/meet-caption-transcript/releases/latest/download/meet-caption-transcript-full.zip)

## 開発中に読み込む

1. `node tools/build.mjs` で `dist/meet-caption-transcript` を作る
2. Chrome で `chrome://extensions` を開き、右上の「デベロッパー モード」をオンにする
3. 「パッケージ化されていない拡張機能を読み込む」→ `dist/meet-caption-transcript` を選ぶ

## 作り方

```bash
node tools/fetch-assets.mjs        # 初回だけ。transformers.js・ORT の wasm・Whisper モデル（約 1GB）を取る
node tools/build.mjs               # dist/meet-caption-transcript を作る（拡張として読み込むフォルダ）
node tools/build.mjs --zip --full  # 配布用。モデル入りの zip（展開してそのまま読み込める）
node tools/build.mjs --zip         # 配布用。コードだけ（モデルは前の版のものを使い続ける人向け）
```

`fetch-assets.mjs` は取ったファイルのサイズと sha256 を `tools/assets.lock.json` に残し、2回目以降は照合だけします。
取得元:

| ファイル | 取得元 |
|---|---|
| `vendor/transformers.min.js` | `@huggingface/transformers@4.3.2`（jsDelivr） |
| `vendor/ort-wasm-simd-threaded.asyncify.{mjs,wasm}` | `onnxruntime-web@1.31.0-dev.20260914-8d85527a0`（jsDelivr） |
| `models/whisper-large-v3-turbo/` | Hugging Face `onnx-community/whisper-large-v3-turbo`（encoder・decoder とも q4、約 760MB） |
| `models/whisper-small/` | Hugging Face `onnx-community/whisper-small`（q8、約 250MB） |

コードを更新したら `node tools/build.mjs` を実行し、`chrome://extensions` で拡張の「再読み込み」を押してください。

## 配布する（新しい版を出す）

1. `manifest.json` の `version` を上げてコミットし、push する
2. `git tag v<版>` → `git push origin v<版>`
3. GitHub Actions（`.github/workflows/release.yml`）がモデルを取ってハッシュを照合し、
   標準版と全部入りの zip を作って Releases に置く。配布ページのボタンは自動で新しい版を指す

zip の中身は拡張フォルダ（モデル込み）と `はじめにお読みください.txt`（元は `share/`）。
手元で作るときは `node tools/build.mjs --zip --full`（全部入り）、`--zip --full --models small`（標準版）。
配布ページは `docs/index.html`（GitHub Pages、main ブランチの `/docs`）。

## 使い方

ポップアップで種類を選ぶと、録音の画面（小さなウィンドウ）が開きます。録音・逐次の文字起こし・保存はこの画面が行います。

| 種類 | 左チャンネル | 右チャンネル | 取り方 |
|---|---|---|---|
| このタブ | マイク＝自分 | タブの音＝相手 | `tabCapture`（ポップアップを開いたタブ）。録音中もタブの音はスピーカーに流す |
| PC の音 | マイク＝自分 | PC の音＝相手 | `getDisplayMedia` で「画面全体＋システムの音声」（映像はすぐ止める）か、ステレオミキサーなどの入力 |
| マイクだけ | マイク | なし | 話者は「マイク」と出る |

- 断片は 10 秒ごとに IndexedDB に書きます（ウィンドウが閉じても残る）
- 逐次の文字起こし: 16kHz に落とした左右の音を `vad.js` の `createSegmenter` で区切り、順番待ちに入れて Whisper にかけます。
  空いていれば1区間ずつすぐ起こし、溜まったら同じチャンネルで続く区間を 28 秒までまとめて起こします
  （Whisper は短い区間でも 30 秒分の計算をするため）。起こした結果は IndexedDB の録音にも書きます
- 「会議中に文字起こしする」を外すと録音だけにして、停止後に「録音の一覧」のページで録音全体を起こします
- 停止すると `rec_日付-時刻_種類.webm` と `rec_日付-時刻_種類_whisper.md` を保存します
- 「録音の一覧と Whisper 文字起こし」では、録音を別のモデルで起こし直したり、途中で閉じた録音の逐次の結果を保存したりできます

出力例:

```
# 会議の録音（Whisper 文字起こし）

- 種類: PC の音
- 開始: 2026-12-14 14:00 / 終了: 15:02
- モデル: whisper-small（WASM）

[14:00:00] 相手: それでは定例ミーティングを始めます。

[14:00:13] 自分: 売上は前年比で1割ほど伸びました。
```

## 試験

```bash
node --test tests/*.test.mjs
node tests/serve.mjs [port]   # COOP/COEP 付き
#   /tests/fixtures/recorder-harness.html?mode=tab|mic[&live=0]   録音の画面（音の入力と chrome API を差し替え）
#   /tests/fixtures/transcribe-harness.html?model=whisper-small   録音の一覧と文字起こしのページ
#   /tests/fixtures/bench.html                                    Whisper の速さ比べ（window.__bench）
```

音声は Windows の読み上げで作った合成音声（`tests/fixtures/audio/`、`node tests/fixtures/make-stereo.mjs [--repeat N]`）。

速さの実測（開発 PC・12 コア）: small / WASM で 1 区間（声 約 10 秒）あたり約 10.6 秒。

## 制限

- 会議中の文字起こしの遅れは PC 次第です。追いつかないときは順番待ちが溜まり、停止後に残りを起こします
- 「PC の音」の選択画面では、「画面全体」を選んだときだけシステムの音声が取れます（Windows）
- 声から人を分けることはしません。話者は 自分／相手（マイクだけのときは「マイク」）です
- 録音していることは相手には表示されません。参加者に一言伝えてください
