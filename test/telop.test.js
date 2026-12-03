const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const core = require('../telop/extension/js/core.js');
const engine = require('../telop/extension/js/engine.js');

test('whisper の JSON から区間と文字を取り出す', () => {
  const json = { transcription: [
    { offsets: { from: 0, to: 2500 }, text: ' こんにちは、 今日は いい天気ですね。' },
    { offsets: { from: 2500, to: 3000 }, text: ' [音楽]' },
    { offsets: { from: 3000, to: 5000 }, text: ' Premiere Pro の 使い方' },
  ] };
  assert.deepStrictEqual(core.parseWhisperJson(json), [
    { from: 0, to: 2500, text: 'こんにちは、今日はいい天気ですね。' },
    { from: 3000, to: 5000, text: 'Premiere Proの使い方' },
  ]);
});

test('単語ブロックに分け、句読点は前の単語に付ける', () => {
  const words = core.tokenize('私も始めたての頃は、Premiere Proで作業。');
  assert.deepStrictEqual(words.map(w => w.text).slice(0, 3), ['私', 'も', '始め']);
  assert.ok(words.some(w => w.text === 'は、'));
  assert.strictEqual(core.joinWords(words, false), '私も始めたての頃は、Premiere Proで作業。');
  assert.strictEqual(core.joinWords(words, true), '私も始めたての頃はPremiere Proで作業');
});

test('最大文字数以内にまとめ、文末では必ず区切る', () => {
  const words = core.segmentToWords({ from: 0, to: 6000,
    text: '今日はみなさんにとても大切なお知らせがあって、この動画を撮っています。よろしくね。' });
  const telops = core.groupWords(words, 12);
  const texts = telops.map(t => core.joinWords(t.words, true));
  texts.forEach(t => assert.ok(core.visibleLength(t) <= 12, t));
  assert.strictEqual(texts.join(''), '今日はみなさんにとても大切なお知らせがあってこの動画を撮っていますよろしくね');
  assert.strictEqual(texts[texts.length - 1], 'よろしくね');
  assert.ok(texts.some(t => t.endsWith('あって')), '読点の位置で区切る: ' + texts.join(' / '));
});

test('句点では必ず区切り、短い文の読点では区切らない', () => {
  const words = core.segmentToWords({ from: 0, to: 3000, text: 'はい、では始めます。よろしく。今日は、晴れです！' });
  assert.deepStrictEqual(core.groupWords(words, 16).map(t => core.joinWords(t.words, false)),
    ['はい、では始めます。', 'よろしく。', '今日は、晴れです！']);
});

const mk = () => core.buildTelopGroups([
  { from: 0, to: 1000, text: 'こんにちは。' },
  { from: 1000, to: 3000, text: '今日はいい天気ですね。' },
  { from: 3000, to: 4000, text: 'さようなら。' }], { maxChars: 20 });
const txt = ts => ts.map(t => core.joinWords(t.words, false));

test('選んだブロックを別のテロップへ移す（テロップをまたぐ）', () => {
  const ts = mk();
  const w = ts[1].words; // 今日 / は / いい / 天気 / です / ね。
  const moved = core.moveWords(ts, [w[0].id, w[1].id], { telopId: ts[0].id });
  assert.deepStrictEqual(txt(moved), ['こんにちは。今日は', 'いい天気ですね。', 'さようなら。']);
  // 時間も一緒に動く：1つ目のテロップの終わりが伸びる
  assert.ok(core.telopSpan(moved[0]).end > core.telopSpan(ts[0]).end);
  // 元の配列は変えない
  assert.deepStrictEqual(txt(ts), ['こんにちは。', '今日はいい天気ですね。', 'さようなら。']);
});

test('前へ／次へ・分割・結合・削除', () => {
  const ts = mk();
  const w = ts[1].words;
  assert.deepStrictEqual(txt(core.moveToPrev(ts, [w[0].id])), ['こんにちは。今日', 'はいい天気ですね。', 'さようなら。']);
  assert.deepStrictEqual(txt(core.moveToNext(ts, [w[4].id, w[5].id])), ['こんにちは。', '今日はいい天気', 'ですね。さようなら。']);
  // 全部移したら空のテロップは消える
  assert.strictEqual(core.moveToPrev(ts, w.map(x => x.id)).length, 2);
  assert.deepStrictEqual(txt(core.splitBefore(ts, w[2].id)), ['こんにちは。', '今日は', 'いい天気ですね。', 'さようなら。']);
  assert.deepStrictEqual(txt(core.splitOut(ts, [w[2].id, w[3].id])), ['こんにちは。', '今日は', 'いい天気', 'ですね。', 'さようなら。']);
  assert.deepStrictEqual(txt(core.mergeWithNext(ts, ts[0].id)), ['こんにちは。今日はいい天気ですね。', 'さようなら。']);
  assert.deepStrictEqual(txt(core.deleteWords(ts, [w[2].id])), ['こんにちは。', '今日は天気ですね。', 'さようなら。']);
  assert.deepStrictEqual(txt(core.editWord(ts, w[3].id, '空')), ['こんにちは。', '今日はいい空ですね。', 'さようなら。']);
  assert.deepStrictEqual(txt(core.editTelopText(ts, ts[2].id, 'またね。')), ['こんにちは。', '今日はいい天気ですね。', 'またね。']);
});

test('Shift+クリック用：テロップをまたいだ範囲選択', () => {
  const ts = mk();
  const ids = core.rangeIds(ts, ts[2].words[0].id, ts[1].words[4].id);
  assert.strictEqual(ids.length, 3); // です / ね。 / さようなら。
});

test('テロップの時間を文字数で割り振り、句読点を消す', () => {
  const items = core.buildTelops([{ from: 1000, to: 3000, text: 'はい、わかりました。ありがとう。' }],
    { fps: 30, maxChars: 16, removePunct: true });
  assert.deepStrictEqual(items.map(i => i.text), ['はいわかりました', 'ありがとう']);
  assert.strictEqual(items[0].start, 30);
  assert.strictEqual(items[items.length - 1].end, 90);
  assert.ok(items[0].end <= items[1].start);
});

test('短すぎるテロップは次にかぶらない範囲で伸ばす', () => {
  const items = core.buildTelops([
    { from: 0, to: 100, text: 'あ' }, { from: 5000, to: 6000, text: 'いう' }], { fps: 30, maxChars: 16 });
  assert.strictEqual(items[0].end - items[0].start, 15);
});

test('SRT に書き出せる', () => {
  const srt = core.toSrt([{ start: 30, end: 75, text: 'テスト' }], 30);
  assert.strictEqual(srt, '1\r\n00:00:01,000 --> 00:00:02,500\r\nテスト\r\n');
});

test('Windows 用 whisper.cpp の zip を選ぶ', () => {
  const pick = engine.pickWindowsAsset([
    { name: 'whisper-cublas-12.4.0-bin-x64.zip' }, { name: 'whisper-blas-bin-x64.zip' },
    { name: 'whisper-bin-x64.zip' }, { name: 'whisper-bin-Win32.zip' }, { name: 'whisper-v1.9.6-xcframework.zip' }]);
  assert.strictEqual(pick.name, 'whisper-bin-x64.zip');
  assert.strictEqual(engine.pickWindowsAsset([{ name: 'whisper-cublas-bin-x64.zip' }]), null);
});

test('タイムラインと同じ並びの WAV を作る（クリップの間は無音）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telop-'));
  const src = path.join(dir, 'src.wav');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=f=440:d=4:sample_rate=48000', src]);
  const out = path.join(dir, 'tl.wav');
  // 元の 1〜2秒 をタイムライン 0秒に、元の 3〜4秒 をタイムライン 3秒に
  await engine.renderTimelineWav('ffmpeg', [
    { path: src, startSec: 0, inSec: 1, durSec: 1 }, { path: src, startSec: 3, inSec: 3, durSec: 1 }], out);
  const buf = fs.readFileSync(out);
  const sr = engine.SAMPLE_RATE;
  assert.strictEqual(buf.length, 44 + 4 * sr * 2);
  const rms = (a, b) => { let s = 0; for (let i = a; i < b; i++) { const v = buf.readInt16LE(44 + i * 2); s += v * v; } return Math.sqrt(s / (b - a)); };
  assert.ok(rms(0.2 * sr, 0.8 * sr) > 1000, '0秒台は音あり');
  assert.ok(rms(1.2 * sr, 2.8 * sr) < 1, '1〜3秒は無音');
  assert.ok(rms(3.2 * sr, 3.8 * sr) > 1000, '3秒台は音あり');
  const info = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=sample_rate,channels', '-of', 'csv=p=0', out]).toString().trim();
  assert.strictEqual(info, '16000,1');
});

test('Windows 版の無い新しいリリースは飛ばし、ある版を候補にする', () => {
  const c = engine.candidateAssets([
    { tag_name: 'v1.9.6', assets: [{ name: 'whisper-bin-ubuntu-x64.tar.gz' }] },
    { tag_name: 'v1.9.1-rc', prerelease: true, assets: [{ name: 'whisper-bin-x64.zip', browser_download_url: 'rc' }] },
    { tag_name: 'v1.9.0', assets: [{ name: 'whisper-bin-x64.zip', browser_download_url: 'u190' }] }]);
  assert.deepStrictEqual(c.map(x => x.tag), ['v1.9.0']);
  assert.ok(engine.FALLBACK_ZIPS[0].browser_download_url.endsWith('/v1.9.0/whisper-bin-x64.zip'));
});

test('句読点を消す設定でも、句点の位置で区切られる', () => {
  const segs = [{ from: 0, to: 6000, text: 'はい、では始めます。今日は動画編集の話です．よろしく！' }];
  const g = core.buildTelopGroups(segs, { maxChars: 30, removePunct: true });
  assert.deepStrictEqual(core.toItems(g, { fps: 30, removePunct: true }).map(i => i.text),
    ['はいでは始めます', '今日は動画編集の話です', 'よろしく！']);
});

test('句読点を消した表示のまま文章を直しても、元の句点は消えない', () => {
  const ts = core.buildTelopGroups([{ from: 0, to: 3000, text: 'はい、今日は晴れです。' }], { maxChars: 30 });
  // 表示は「はい今日は晴れです」。「晴れ」→「雨」に直す
  const ed = core.editTelopText(ts, ts[0].id, 'はい今日は雨です', true);
  assert.strictEqual(core.joinWords(ed[0].words, false), 'はい、今日は雨です。');
  assert.ok(core.endsSentence(ed[0].words[ed[0].words.length - 1]));
  // 何も変えていなければそのまま
  assert.strictEqual(core.editTelopText(ts, ts[0].id, 'はい今日は晴れです', true), ts);
  // 直していない前側・後ろ側の句読点は元の位置に戻る
  assert.strictEqual(core.restorePunct('あ。い、う。', 'あいえう'), 'あ。い、えう。');
});

test('文字起こしで抜けた句点を「です・ます」などから補って区切る', () => {
  assert.strictEqual(core.inferSentenceEnds('編集を学んでいるところです僕が話します'), '編集を学んでいるところです。僕が話します。');
  // 文の途中の「です・ます」には付けない
  ['そうですね、', '天気ですが', '雨ですから', '思いますので', '頑張りますように', 'いいですか？', 'ありました。']
    .forEach(t => assert.strictEqual(core.inferSentenceEnds(t), t, t));
  assert.strictEqual(core.inferSentenceEnds('大丈夫ですよね次に'), '大丈夫ですよね。次に');
  // 句読点を消す設定でも、補った句点の位置で区切られる
  const g = core.buildTelopGroups([{ from: 0, to: 6000, text: '編集を学んでいるところです僕が編集を行うときに心がけていること' }], { maxChars: 16 });
  const items = core.toItems(g, { fps: 30, removePunct: true }).map(i => i.text);
  assert.strictEqual(items[0], '編集を学んでいるところです');
  assert.ok(items[1].startsWith('僕が'), items.join(' / '));
});

test('アップデート：バージョンの比較', () => {
  const up = require('../shared/updater.js');
  assert.strictEqual(up.compareVersions('0.5.10', '0.5.9'), 1);
  assert.strictEqual(up.compareVersions('0.5.0', '0.5'), 0);
  assert.strictEqual(up.compareVersions('0.4.9', '0.5.0'), -1);
});
