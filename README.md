# cut-app — Premiere Pro 用 編集パネル

| パネル | 内容 | 説明 |
| --- | --- | --- |
| 無音カット | 無音部分を自動でカットして詰める | [silence-cut/README.md](silence-cut/README.md) |
| テロップ | 自動で文字起こしして、デザイン付きテロップを並べる | [telop/README.md](telop/README.md) |

どちらも Windows / Premiere Pro 2025 以降用の CEP パネルです。ffmpeg が必要です（`winget install Gyan.FFmpeg`）。

## 構成
```
silence-cut/extension/   無音カットパネル
telop/extension/         テロップパネル
  js/core.js             文字起こし結果 → テロップ（区切り・時間の割り振り・SRT）
  js/engine.js           whisper.cpp のセットアップ、音声の書き出し、文字起こし
  js/main.js             画面
  jsx/host.jsx           Premiere の操作（.mogrt の配置）
test/                    `npm test`
```

## 開発
- テスト：`npm test`
- デバッグ：Premiere 起動中に Chrome で `http://localhost:8088`（無音カット）/ `http://localhost:8089`（テロップ）

## アップデート
パネルを開くと GitHub 上の新しいバージョンを確認し、あればパネルの上に「アップデート」ボタンが出ます。
押すと最新版に入れ替えて、パネルを再読み込みします（manifest.xml が変わったときだけ Premiere の再起動が必要）。
右上のバージョン表示をクリックすると、手動で確認できます。

変更を配るとき：
1. 変えたパネルの `extension/version.json` の `version` を上げる（`note` に一言）
2. `./scripts/build.sh` で `downloads/*.zip` を作り直す
3. commit して push
