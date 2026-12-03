/*
 * core.js — 文字起こし結果からテロップを作る（Premiere / whisper に依存しない純粋なロジック）
 * 時間はミリ秒で受け取り、最後にシーケンスのフレームに直す。
 */
(function (root) {
  'use strict';

  var SENTENCE_END = '。！？!?';
  var REMOVABLE_PUNCT = /[。、，．,.]/g;
  var PUNCT_CHAR = /[。、，．,.]/;
  // この文字の後ろは区切りやすい（助詞・読点など）
  var GOOD_BREAK_AFTER = '、，,はがをにでともへやのてねよかなし';
  // この文字の前では区切らない（小さい文字・長音・閉じ括弧など）
  var NO_BREAK_BEFORE = 'ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮー～ー」』）)］】、。，．！？!?';

  /** whisper.cpp の -oj 出力（JSON）から区間を取り出す */
  function parseWhisperJson(json) {
    var data = typeof json === 'string' ? JSON.parse(json) : json;
    var list = (data && data.transcription) || [];
    var out = [];
    list.forEach(function (s) {
      var text = normalizeText(s.text || '');
      if (!text) return;
      var off = s.offsets || {};
      out.push({ from: Number(off.from) || 0, to: Number(off.to) || 0, text: text });
    });
    return out;
  }

  /** 余分な空白を取り、日本語の間の空白を詰める */
  function normalizeText(t) {
    t = String(t).replace(/\s+/g, ' ').trim();
    // 全角文字どうしの間の空白は消す（英単語の間の空白は残す）
    t = t.replace(/([^\x00-\x7F])\s+(?=[^\x00-\x7F])/g, '$1');
    t = t.replace(/([^\x00-\x7F])\s+(?=[\x00-\x7F])/g, '$1').replace(/([\x00-\x7F])\s+(?=[^\x00-\x7F])/g, '$1');
    // whisper が出す [音楽] (拍手) などの注釈は消す
    t = t.replace(/[\[（(【][^\]）)】]*[\]）)】]/g, '').trim();
    return t;
  }

  /** 文を句点などで分ける（句点は前の文に付けたまま） */
  function splitSentences(text) {
    var out = [], cur = '';
    for (var i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      cur += ch;
      if (SENTENCE_END.indexOf(ch) >= 0) {
        // 連続する ！？ はまとめる
        while (i + 1 < text.length && SENTENCE_END.indexOf(text.charAt(i + 1)) >= 0) cur += text.charAt(++i);
        if (cur.trim()) out.push(cur.trim());
        cur = '';
      }
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  /** 句読点を除いた見た目の文字数 */
  function visibleLength(s) { return s.replace(REMOVABLE_PUNCT, '').length; }

  /**
   * 1つの文を maxChars 以内の塊に分ける。
   * 読点や助詞の後ろで区切るのを優先し、小さい文字の前では区切らない。
   */
  function splitByLength(sentence, maxChars) {
    var out = [];
    var rest = sentence;
    while (visibleLength(rest) > maxChars) {
      // maxChars 文字目（見た目）に当たる位置を探す
      var limit = 0, count = 0;
      while (limit < rest.length && count < maxChars) {
        if (!PUNCT_CHAR.test(rest.charAt(limit))) count++;
        limit++;
      }
      // 句読点が続くならその後ろまで含める
      while (limit < rest.length && PUNCT_CHAR.test(rest.charAt(limit))) limit++;

      var cut = -1;
      var minPos = Math.max(1, Math.floor(limit * 0.4));
      // 1) 読点の後ろ
      for (var i = limit; i >= minPos; i--) {
        if ('、，,'.indexOf(rest.charAt(i - 1)) >= 0) { cut = i; break; }
      }
      // 2) 助詞などの後ろ
      if (cut < 0) {
        for (var j = limit; j >= minPos; j--) {
          if (GOOD_BREAK_AFTER.indexOf(rest.charAt(j - 1)) >= 0 && NO_BREAK_BEFORE.indexOf(rest.charAt(j)) < 0) { cut = j; break; }
        }
      }
      // 3) どこでもよいが、小さい文字の前は避ける
      if (cut < 0) {
        cut = limit;
        while (cut > 1 && NO_BREAK_BEFORE.indexOf(rest.charAt(cut)) >= 0) cut--;
      }
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
    return out.filter(Boolean);
  }

  /**
   * 区間からテロップを作る。
   * @param {{from:number,to:number,text:string}[]} segments  ミリ秒
   * @param {{fps:number,maxChars:number,removePunct:boolean,minFrames?:number}} opts
   * @returns {{start:number,end:number,text:string}[]} シーケンスのフレーム
   */
  function buildTelops(segments, opts) {
    var fps = opts.fps;
    var maxChars = Math.max(2, Math.floor(opts.maxChars || 16));
    var minFrames = opts.minFrames || Math.round(fps * 0.5);
    var items = [];

    segments.forEach(function (seg) {
      var pieces = [];
      splitSentences(seg.text).forEach(function (s) {
        pieces = pieces.concat(splitByLength(s, maxChars));
      });
      if (!pieces.length) return;
      // 文字数に応じて区間の時間を割り振る
      var weights = pieces.map(function (p) { return Math.max(1, visibleLength(p)); });
      var total = weights.reduce(function (a, b) { return a + b; }, 0);
      var dur = Math.max(0, seg.to - seg.from);
      var acc = 0;
      pieces.forEach(function (p, i) {
        var a = seg.from + dur * acc / total;
        acc += weights[i];
        var b = seg.from + dur * acc / total;
        var text = opts.removePunct ? p.replace(REMOVABLE_PUNCT, '') : p;
        text = text.trim();
        if (!text) return;
        items.push({ start: Math.round(a / 1000 * fps), end: Math.round(b / 1000 * fps), text: text });
      });
    });

    // 重なりを無くし、短すぎるものは伸ばす（次のテロップにはかぶせない）
    items.sort(function (x, y) { return x.start - y.start; });
    for (var i = 0; i < items.length; i++) {
      var it = items[i], next = items[i + 1];
      if (next && it.end > next.start) it.end = next.start;
      if (it.end - it.start < minFrames) {
        it.end = it.start + minFrames;
        if (next && it.end > next.start) it.end = Math.max(it.start + 1, next.start);
      }
    }
    return items.filter(function (it) { return it.end > it.start; });
  }

  /** フレームを 分:秒.1/10秒 表記に */
  function formatTime(frame, fps) {
    var sec = frame / fps;
    var m = Math.floor(sec / 60);
    var s = sec - m * 60;
    return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
  }

  /** SRT 形式の文字列（Premiere の字幕読み込みや他ソフト用） */
  function toSrt(items, fps) {
    function tc(f) {
      var ms = Math.round(f / fps * 1000);
      var h = Math.floor(ms / 3600000); ms -= h * 3600000;
      var m = Math.floor(ms / 60000); ms -= m * 60000;
      var s = Math.floor(ms / 1000); ms -= s * 1000;
      function p(n, w) { n = String(n); while (n.length < w) n = '0' + n; return n; }
      return p(h, 2) + ':' + p(m, 2) + ':' + p(s, 2) + ',' + p(ms, 3);
    }
    return items.map(function (it, i) {
      return (i + 1) + '\r\n' + tc(it.start) + ' --> ' + tc(it.end) + '\r\n' + it.text + '\r\n';
    }).join('\r\n');
  }

  var api = {
    parseWhisperJson: parseWhisperJson, normalizeText: normalizeText, splitSentences: splitSentences,
    splitByLength: splitByLength, buildTelops: buildTelops, formatTime: formatTime, toSrt: toSrt,
    visibleLength: visibleLength
  };
  root.TelopCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
