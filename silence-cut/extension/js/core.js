/*
 * core.js — 無音区間の解析とカット範囲の計算（Premiere / ffmpeg に依存しない純粋なロジック）
 *
 * 用語
 *   - 前のクリップの余白 (preFrames)  : 無音の手前で話し終わった直後に残すフレーム数
 *   - 後ろのクリップの余白 (postFrames): 次に話し始める直前に残すフレーム数
 *   - 最短無音時間 (minSilenceSec)    : これより短い無音はカットしない
 *
 * 時間の単位はすべて「シーケンスのフレーム」で扱い、端数が出ないようにする。
 */
(function (root) {
  'use strict';

  /**
   * ffmpeg の silencedetect の出力（stderr）から無音区間を取り出す。
   * @param {string} text   ffmpeg の stderr
   * @param {number} durationSec 解析した長さ（末尾まで無音のとき終端に使う）
   * @returns {{start:number,end:number}[]} 秒（解析開始位置からの相対）
   */
  function parseSilenceDetect(text, durationSec) {
    var out = [];
    var open = null;
    var re = /silence_(start|end):\s*(-?[\d.]+(?:e-?\d+)?)/g;
    var m;
    while ((m = re.exec(text)) !== null) {
      var v = parseFloat(m[2]);
      if (m[1] === 'start') {
        open = Math.max(0, v);
      } else if (open !== null) {
        out.push({ start: open, end: Math.min(v, durationSec) });
        open = null;
      }
    }
    if (open !== null && durationSec > open) {
      out.push({ start: open, end: durationSec });
    }
    return out;
  }

  /**
   * 各クリップの無音区間をシーケンス上のフレーム区間に変換し、
   * 隣り合うものをまとめてから余白を適用してカット範囲を作る。
   *
   * @param {Array<{startFrame:number,endFrame:number,silences:{start:number,end:number}[]}>} clips
   *        startFrame/endFrame: クリップのシーケンス上の位置
   *        silences: クリップの In 点からの相対秒
   * @param {{fps:number,minSilenceSec:number,preFrames:number,postFrames:number}} opts
   * @returns {Array<{start:number,end:number}>} カットするフレーム区間 [start, end)
   */
  function buildCutRegions(clips, opts) {
    var fps = opts.fps;
    var pre = Math.max(0, Math.floor(opts.preFrames || 0));
    var post = Math.max(0, Math.floor(opts.postFrames || 0));
    var minFrames = Math.max(1, Math.round((opts.minSilenceSec || 0) * fps));

    // 1) シーケンス上のフレームに変換
    var raw = [];
    clips.forEach(function (c) {
      (c.silences || []).forEach(function (s) {
        var a = c.startFrame + Math.round(s.start * fps);
        var b = c.startFrame + Math.round(s.end * fps);
        a = Math.max(a, c.startFrame);
        b = Math.min(b, c.endFrame);
        if (b > a) raw.push({ start: a, end: b });
      });
    });

    // 2) 並べて、接している/重なっているものをまとめる（クリップの継ぎ目をまたぐ無音を1つにする）
    var merged = mergeRegions(raw, 1);

    // 3) 最短無音時間で絞り、余白を適用
    var cuts = [];
    merged.forEach(function (r) {
      if (r.end - r.start < minFrames) return;
      var a = r.start + pre;
      var b = r.end - post;
      if (b - a >= 1) cuts.push({ start: a, end: b });
    });
    return mergeRegions(cuts, 0);
  }

  /** 区間を並べ替えて、gap フレーム以内で接するものをまとめる */
  function mergeRegions(regions, gap) {
    var list = regions
      .filter(function (r) { return r.end > r.start; })
      .map(function (r) { return { start: r.start, end: r.end }; })
      .sort(function (x, y) { return x.start - y.start; });
    var out = [];
    list.forEach(function (r) {
      var last = out[out.length - 1];
      if (last && r.start <= last.end + (gap || 0)) {
        last.end = Math.max(last.end, r.end);
      } else {
        out.push(r);
      }
    });
    return out;
  }

  /** フレーム数を「分:秒.フレーム」風の短い表記にする（表示用） */
  function formatFrames(frames, fps) {
    var sec = frames / fps;
    var m = Math.floor(sec / 60);
    var s = sec - m * 60;
    return (m > 0 ? m + '分' : '') + s.toFixed(1) + '秒';
  }

  var api = {
    parseSilenceDetect: parseSilenceDetect,
    buildCutRegions: buildCutRegions,
    mergeRegions: mergeRegions,
    formatFrames: formatFrames
  };
  root.CutCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
