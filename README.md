# 無音カット（Premiere Pro パネル）

Premiere Pro の中で動く、無音部分を自動でカットするパネルです（CEP 拡張機能・Windows / Premiere Pro 2025 以降）。

![パネル](docs/panel-preview.png)

## できること
- アクティブなシーケンスの、選んだオーディオトラック（初期値 A1）の音声を解析
- 無音の部分で **ロックされていない全トラック**（映像・音声）をカットし、無音部分をリップル削除
- 実行前にシーケンスを複製してバックアップ（オフにもできます）
- 設定はパネルを閉じても保存されます

| 設定 | 意味 |
| --- | --- |
| 最短無音時間（秒） | これより短い無音はカットしない |
| 前のクリップの余白（フレーム） | 話し終わった後に残す長さ |
| 後ろのクリップの余白（フレーム） | 次に話し始める前に残す長さ |

無音とみなす音量は -40dB 未満です（`extension/js/analyzer.js` の `NOISE_DB_DEFAULT`）。

## インストール（Windows）
1. **ffmpeg の準備**：コマンドプロンプトで `winget install Gyan.FFmpeg` を実行する。
   または `ffmpeg.exe` を `extension/bin/` に置く。
2. このフォルダの `install.bat` をダブルクリックする。
3. Premiere Pro を再起動し、**ウィンドウ → エクステンション → 無音カット (Silence Cut)** を開く。

アンインストールは `uninstall.bat`。

## 使い方
1. カットしたいシーケンスをタイムラインで開く
2. 解析するトラックと 3 つの設定を決める
3. 「無音をカット」を押す

元に戻したいときは、プロジェクトに作られた複製シーケンス（バックアップ）を使ってください。

## 注意
- 解析トラックに無音があっても、ほかのトラックでその位置が空いている（クリップが無い）と、そのトラックだけ詰まらずにずれることがあります。
- ネストしたシーケンスなど、元ファイルが無いクリップは解析されません（完了メッセージに表示されます）。

## 構成
```
extension/
  CSXS/manifest.xml   パネルの定義（Premiere Pro 24.0 以降）
  index.html, css/    画面
  js/core.js          無音区間 → カット範囲の計算
  js/analyzer.js      ffmpeg で無音を検出
  js/main.js          画面の操作と全体の流れ
  jsx/host.jsx        Premiere のタイムライン操作（ExtendScript）
test/                 `npm test` で実行
```

## 開発
- テスト：`npm test`
- デバッグ：Premiere 起動中に Chrome で `http://localhost:8088` を開く（`extension/.debug`）
