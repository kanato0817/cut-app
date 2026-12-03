// node --test test/  で実行
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const core = require('../silence-cut/extension/js/core.js');
const analyzer = require('../silence-cut/extension/js/analyzer.js');

test('silencedetect の出力を読める（末尾が無音のまま終わる場合も）', () => {
  const txt = '[silencedetect @ 0x1] silence_start: 1.5\n[silencedetect @ 0x1] silence_end: 2.75 | silence_duration: 1.25\n[silencedetect @ 0x1] silence_start: 9.2\n';
  assert.deepStrictEqual(core.parseSilenceDetect(txt, 10), [
    { start: 1.5, end: 2.75 }, { start: 9.2, end: 10 }
  ]);
});

test('余白を適用し、短い無音は除外する', () => {
  const clips = [{ startFrame: 100, endFrame: 400, silences: [
    { start: 1, end: 3 },      // 30fps: 130-190 (60f)
    { start: 5, end: 5.3 },    // 9f → 最短 0.5秒(15f) 未満なので除外
  ] }];
  const r = core.buildCutRegions(clips, { fps: 30, minSilenceSec: 0.5, preFrames: 4, postFrames: 6 });
  assert.deepStrictEqual(r, [{ start: 134, end: 184 }]);
});

test('クリップの継ぎ目をまたぐ無音は1つにまとめてから余白を付ける', () => {
  const clips = [
    { startFrame: 0, endFrame: 90, silences: [{ start: 2, end: 3 }] },   // 60-90
    { startFrame: 90, endFrame: 200, silences: [{ start: 0, end: 1 }] },  // 90-120
  ];
  const r = core.buildCutRegions(clips, { fps: 30, minSilenceSec: 0.5, preFrames: 3, postFrames: 3 });
  assert.deepStrictEqual(r, [{ start: 63, end: 117 }]);
});

test('余白が無音より長いときはカットしない', () => {
  const clips = [{ startFrame: 0, endFrame: 300, silences: [{ start: 1, end: 1.5 }] }];
  assert.deepStrictEqual(core.buildCutRegions(clips, { fps: 30, minSilenceSec: 0.3, preFrames: 8, postFrames: 8 }), []);
});

test('ffmpeg で実際の音声から無音を検出できる', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutapp-'));
  const wav = path.join(dir, 'a.wav');
  // 音1秒 → 無音2秒 → 音1秒 → 無音0.2秒 → 音1秒
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=f=440:d=1', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=2',
    '-f', 'lavfi', '-i', 'sine=f=440:d=1', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=0.2',
    '-f', 'lavfi', '-i', 'sine=f=440:d=1',
    '-filter_complex', '[0][1][2][3][4]concat=n=5:v=0:a=1', wav]);
  const all = await analyzer.detectSilence('ffmpeg', wav, 0, 5.2, 0.5);
  assert.strictEqual(all.length, 1);
  assert.ok(Math.abs(all[0].start - 1) < 0.05 && Math.abs(all[0].end - 3) < 0.05, JSON.stringify(all));
  // In 点を 0.5秒にずらすと、結果も 0.5秒前にずれる
  const part = await analyzer.detectSilence('ffmpeg', wav, 0.5, 3, 0.5);
  assert.ok(Math.abs(part[0].start - 0.5) < 0.05 && Math.abs(part[0].end - 2.5) < 0.05, JSON.stringify(part));
});

test('無音とみなす音量の設定で結果が変わる', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutapp-'));
  const wav = path.join(dir, 'b.wav');
  // 大きい音1秒 → 小さい音(約 -50dB)2秒 → 大きい音1秒
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=f=440:d=1', '-f', 'lavfi', '-i', 'sine=f=440:d=2',
    '-f', 'lavfi', '-i', 'sine=f=440:d=1',
    '-filter_complex', '[1]volume=-32dB[q];[0][q][2]concat=n=3:v=0:a=1', wav]);
  const at40 = await analyzer.detectSilence('ffmpeg', wav, 0, 4, 0.5, -40);
  const at60 = await analyzer.detectSilence('ffmpeg', wav, 0, 4, 0.5, -60);
  assert.strictEqual(at40.length, 1, '-40dB なら小さい音は無音扱い');
  assert.strictEqual(at60.length, 0, '-60dB なら小さい音は残る');
});
