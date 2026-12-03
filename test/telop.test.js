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

test('文の区切りと最大文字数での分割', () => {
  assert.deepStrictEqual(core.splitSentences('はい。そうですね！本当に？'), ['はい。', 'そうですね！', '本当に？']);
  const parts = core.splitByLength('今日はみなさんにとても大切なお知らせがあってこの動画を撮っています', 12);
  parts.forEach(p => assert.ok(core.visibleLength(p) <= 12, p));
  assert.strictEqual(parts.join(''), '今日はみなさんにとても大切なお知らせがあってこの動画を撮っています');
  // 読点があればそこで切る
  assert.deepStrictEqual(core.splitByLength('ありがとうございます、また明日お会いしましょう', 14),
    ['ありがとうございます、', 'また明日お会いしましょう']);
  // 小さい文字の前では切らない
  core.splitByLength('ちょっとまってくださいしゃっきりしよう', 4).forEach(p => assert.ok(!/^[ぁぃぅぇぉっゃゅょー]/.test(p), p));
});

test('テロップの時間を文字数で割り振り、句読点を消す', () => {
  const items = core.buildTelops([{ from: 1000, to: 3000, text: 'はい、わかりました。ありがとう。' }],
    { fps: 30, maxChars: 16, removePunct: true });
  assert.deepStrictEqual(items.map(i => i.text), ['はい、わかりました', 'ありがとう']
    .map(t => t.replace(/[、。]/g, '')));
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
