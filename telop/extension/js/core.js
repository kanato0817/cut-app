/*
 * core.js — 文字起こし結果からテロップを作る（Premiere / whisper に依存しない純粋なロジック）
 *
 * データの形
 *   word  : { id, text, start, end, space }   start/end はミリ秒、space は前に半角空白を入れるか
 *   telop : { id, words: word[] }             画面ではブロック（word）を並べて表示する
 *   item  : { start, end, text }              配置用。start/end はシーケンスのフレーム
 */
(function (root) {
  'use strict';

  var SENTENCE_END = /[。．！？!?]+$/;
  var COMMA_END = /[、，,]$/;
  var REMOVABLE_PUNCT = /[。、，．,.]/g;
  // これだけでできた単語の後ろは区切りやすい（助詞など）
  var PARTICLE = /^(は|が|を|に|で|と|も|へ|や|の|て|ね|よ|か|な|し|から|まで|より|けど|ので|のに|って|たら|ても|でも)$/;

  var nextId = 1;
  function uid(prefix) { return prefix + (nextId++); }

  /* ---------- whisper の結果 ---------- */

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

  /** 余分な空白を取り、日本語の間の空白を詰める。[音楽] などの注釈も消す */
  function normalizeText(t) {
    t = String(t).replace(/\s+/g, ' ').trim();
    t = t.replace(/([^\x00-\x7F])\s+(?=[^\x00-\x7F])/g, '$1');
    t = t.replace(/([^\x00-\x7F])\s+(?=[\x00-\x7F])/g, '$1').replace(/([\x00-\x7F])\s+(?=[^\x00-\x7F])/g, '$1');
    t = t.replace(/[\[（(【][^\]）)】]*[\]）)】]/g, '').trim();
    return t;
  }

  /* ---------- 単語に分ける ---------- */

  var segmenter = null;
  try {
    if (typeof Intl !== 'undefined' && Intl.Segmenter) segmenter = new Intl.Segmenter('ja', { granularity: 'word' });
  } catch (e) { segmenter = null; }

  /** Intl.Segmenter が無いとき用：文字の種類が変わる所で分ける */
  function fallbackSegments(text) {
    var out = [];
    var re = /([一-龯々〆ヵヶ]+[ぁ-ゖ]{0,2})|([ァ-ヺー]+)|([ぁ-ゖー]+)|([A-Za-z0-9]+)|(\s+)|(.)/g;
    var m;
    while ((m = re.exec(text)) !== null) {
      out.push({ segment: m[0], isWordLike: !m[5] && !(m[6] && /[^\w]/.test(m[6])) });
    }
    return out;
  }

  /**
   * 文章を単語に分ける。句読点・記号は前の単語に付ける。
   * @returns {{text:string, space:boolean}[]}
   */
  function tokenize(text) {
    var segs = segmenter ? Array.from(segmenter.segment(text)) : fallbackSegments(text);
    var words = [];
    var pendingSpace = false;
    segs.forEach(function (s) {
      var t = s.segment;
      if (/^\s+$/.test(t)) { pendingSpace = words.length > 0; return; }
      if (!s.isWordLike && words.length && !/^[「『（(【]/.test(t)) {
        words[words.length - 1].text += t; // 句読点や記号は前の単語に
      } else {
        words.push({ text: t, space: pendingSpace });
      }
      pendingSpace = false;
    });
    return words;
  }

  /** 区間を単語にして、文字数に応じて時間を割り振る */
  function segmentToWords(seg) {
    var toks = tokenize(seg.text);
    var weights = toks.map(function (w) { return Math.max(1, visibleLength(w.text)); });
    var total = weights.reduce(function (a, b) { return a + b; }, 0) || 1;
    var dur = Math.max(0, seg.to - seg.from);
    var acc = 0;
    return toks.map(function (w, i) {
      var a = seg.from + dur * acc / total;
      acc += weights[i];
      return { id: uid('w'), text: w.text, space: w.space, start: a, end: seg.from + dur * acc / total };
    });
  }

  /* ---------- テロップにまとめる ---------- */

  function visibleLength(s) { return String(s).replace(REMOVABLE_PUNCT, '').length; }

  function joinWords(words, removePunct) {
    var s = '';
    words.forEach(function (w, i) {
      var t = removePunct ? w.text.replace(REMOVABLE_PUNCT, '') : w.text;
      if (i > 0 && w.space && /[A-Za-z0-9]$/.test(s) && /^[A-Za-z0-9]/.test(t)) s += ' ';
      s += t;
    });
    return s.trim();
  }

  function telopLength(words) { return visibleLength(joinWords(words, true)); }

  /**
   * 単語を、最大文字数以内のテロップにまとめる。
   * 句点（。！？）では必ず区切る。1つの文が最大文字数を超えるときは、
   *   ・各行の長さがそろう
   *   ・読点 > 助詞 > その他 の順で区切りやすい
   * ように区切り方を選ぶ（短い行が1つだけ余るのを防ぐ）。
   */
  function groupWords(words, maxChars) {
    maxChars = Math.max(2, Math.floor(maxChars || 16));
    var telops = [];
    var sentence = [];
    function flushSentence() {
      if (!sentence.length) return;
      splitSentenceWords(sentence, maxChars).forEach(function (ws) {
        telops.push({ id: uid('t'), words: ws });
      });
      sentence = [];
    }
    words.forEach(function (w) {
      sentence.push(w);
      // 句点の後ろでは必ず次のテロップにする
      if (SENTENCE_END.test(w.text)) flushSentence();
    });
    flushSentence();
    return telops;
  }

  /** word の後ろ・next の前で区切るときのコスト */
  function breakPenalty(word, next) {
    if (COMMA_END.test(word.text)) return 0;
    var p = PARTICLE.test(word.text.replace(REMOVABLE_PUNCT, '')) ? 8 : 40;
    if (next && PARTICLE.test(next.text.replace(REMOVABLE_PUNCT, ''))) p += 120; // 行頭が助詞になるのは避ける
    return p;
  }

  /** 1つの文を、コストが最小になるように区切る（動的計画法） */
  function splitSentenceWords(ws, maxChars) {
    var n = ws.length;
    var len = [0];
    for (var k = 0; k < n; k++) len.push(len[k] + visibleLength(ws[k].text));
    if (len[n] <= maxChars) return [ws];
    var best = [0], prev = [0];
    for (var i = 1; i <= n; i++) {
      best[i] = Infinity;
      for (var j = i - 1; j >= 0; j--) {
        var L = len[i] - len[j];
        if (L > maxChars && i - j > 1) break; // 1単語だけで超える場合は仕方なく1行に
        var slack = Math.max(0, maxChars - L);
        var c = best[j] + slack * slack + (i < n ? breakPenalty(ws[i - 1], ws[i]) : 0);
        if (c < best[i]) { best[i] = c; prev[i] = j; }
      }
    }
    var lines = [];
    for (var e = n; e > 0; e = prev[e]) lines.unshift(ws.slice(prev[e], e));
    return lines;
  }

  /** 区間の一覧から、テロップ（単語ブロックのまとまり）を作る */
  function buildTelopGroups(segments, opts) {
    var telops = [];
    segments.forEach(function (seg) {
      var s = { from: seg.from, to: seg.to, text: inferSentenceEnds(seg.text) };
      telops = telops.concat(groupWords(segmentToWords(s), opts.maxChars));
    });
    return telops;
  }

  /*
   * 文字起こしで抜けた句点を補う。
   * 「です・ます・でした・ました・ません・でしょう・ください」などで終わり（ね・よ・か が付いてもよい）、
   * その後ろが「が・けど・から・ので・って」などの続く言葉でなければ、そこを文の終わりとみなして「。」を入れる。
   *   例）編集を学んでいるところです僕が → 編集を学んでいるところです。僕が
   *       そうですね、 / 思いますが / ですから / ますので … は文の途中なのでそのまま
   */
  var POLITE_END = /(ませんでした|ませんでしょう|でしょうか|ましょうか|でしょう|ましょう|ください|ました|ません|でした|です|ます)(よね|ね(?!ぇ)|よ(?!う)|か(?!ら|な|も|ね))?/g;
  var CONTINUES = /^(?:[がけしのってとなにでもわやへをはさ]|よう|から|ので|のに|けど|けれど|[、。，．！？!?…」』）)\]])/;

  function inferSentenceEnds(text) {
    var out = '';
    var last = 0;
    var m;
    POLITE_END.lastIndex = 0;
    while ((m = POLITE_END.exec(text)) !== null) {
      var end = m.index + m[0].length;
      var rest = text.slice(end);
      out += text.slice(last, end);
      last = end;
      if (rest === '' || !CONTINUES.test(rest)) out += '。';
    }
    return out + text.slice(last);
  }

  /** テロップの時間（ミリ秒） */
  function telopSpan(t) {
    var a = Infinity, b = -Infinity;
    t.words.forEach(function (w) { a = Math.min(a, w.start); b = Math.max(b, w.end); });
    return { start: a, end: b };
  }

  /**
   * 配置・書き出し用に、フレーム単位の一覧にする。
   * 重なりを無くし、短すぎるものは次にかぶらない範囲で伸ばす。
   */
  function toItems(telops, opts) {
    var fps = opts.fps;
    var minFrames = opts.minFrames || Math.round(fps * 0.5);
    var items = [];
    telops.forEach(function (t) {
      if (!t.words.length) return;
      var text = joinWords(t.words, opts.removePunct);
      if (!text) return;
      var sp = telopSpan(t);
      items.push({ start: Math.round(sp.start / 1000 * fps), end: Math.round(sp.end / 1000 * fps), text: text });
    });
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

  /** 区間 → 配置用の一覧（まとめて行う） */
  function buildTelops(segments, opts) {
    return toItems(buildTelopGroups(segments, opts), opts);
  }

  /* ---------- ブロックの編集 ---------- */

  function cloneTelops(telops) {
    return telops.map(function (t) { return { id: t.id, words: t.words.slice() }; });
  }
  function dropEmpty(telops) { return telops.filter(function (t) { return t.words.length > 0; }); }

  /** 単語の位置 {t, w} を探す */
  function locate(telops, wordId) {
    for (var t = 0; t < telops.length; t++) {
      for (var w = 0; w < telops[t].words.length; w++) {
        if (telops[t].words[w].id === wordId) return { t: t, w: w };
      }
    }
    return null;
  }

  /** 全テロップを通した並び順の単語 ID */
  function wordOrder(telops) {
    var out = [];
    telops.forEach(function (t) { t.words.forEach(function (w) { out.push(w.id); }); });
    return out;
  }

  /** a から b までの単語 ID（テロップをまたいでよい） */
  function rangeIds(telops, a, b) {
    var order = wordOrder(telops);
    var i = order.indexOf(a), j = order.indexOf(b);
    if (i < 0 || j < 0) return [];
    if (i > j) { var k = i; i = j; j = k; }
    return order.slice(i, j + 1);
  }

  /**
   * 選んだ単語を、別の位置に移す（テロップをまたいでよい）。
   * @param {string[]} ids 移す単語
   * @param {{telopId:string, beforeWordId?:string}} target beforeWordId が無ければ末尾に
   */
  function moveWords(telops, ids, target) {
    var set = {};
    ids.forEach(function (id) { set[id] = true; });
    if (target.beforeWordId && set[target.beforeWordId]) return telops; // 自分の位置には動かさない
    var next = cloneTelops(telops);
    var moving = [];
    next.forEach(function (t) {
      t.words = t.words.filter(function (w) {
        if (set[w.id]) { moving.push(w); return false; }
        return true;
      });
    });
    var dest = null;
    for (var i = 0; i < next.length; i++) if (next[i].id === target.telopId) dest = next[i];
    if (!dest || !moving.length) return telops;
    var at = dest.words.length;
    if (target.beforeWordId) {
      for (var j = 0; j < dest.words.length; j++) if (dest.words[j].id === target.beforeWordId) at = j;
    }
    Array.prototype.splice.apply(dest.words, [at, 0].concat(moving));
    return dropEmpty(next);
  }

  /** 選んだ単語を、前のテロップの末尾へ */
  function moveToPrev(telops, ids) {
    var first = firstSelected(telops, ids);
    if (!first || first.t === 0) return telops;
    return moveWords(telops, ids, { telopId: telops[first.t - 1].id });
  }

  /** 選んだ単語を、次のテロップの先頭へ */
  function moveToNext(telops, ids) {
    var last = lastSelected(telops, ids);
    if (!last || last.t >= telops.length - 1) return telops;
    var dest = telops[last.t + 1];
    return moveWords(telops, ids, { telopId: dest.id, beforeWordId: dest.words[0].id });
  }

  function firstSelected(telops, ids) {
    var order = wordOrder(telops);
    var idx = ids.map(function (id) { return order.indexOf(id); }).filter(function (i) { return i >= 0; });
    if (!idx.length) return null;
    return locate(telops, order[Math.min.apply(null, idx)]);
  }
  function lastSelected(telops, ids) {
    var order = wordOrder(telops);
    var idx = ids.map(function (id) { return order.indexOf(id); }).filter(function (i) { return i >= 0; });
    if (!idx.length) return null;
    return locate(telops, order[Math.max.apply(null, idx)]);
  }

  /** 選んだ単語の手前でテロップを2つに分ける */
  function splitBefore(telops, wordId) {
    var pos = locate(telops, wordId);
    if (!pos || pos.w === 0) return telops;
    var next = cloneTelops(telops);
    var t = next[pos.t];
    var tail = { id: uid('t'), words: t.words.slice(pos.w) };
    t.words = t.words.slice(0, pos.w);
    next.splice(pos.t + 1, 0, tail);
    return next;
  }

  /** 選んだ単語だけを独立したテロップにする（前後は分かれる） */
  function splitOut(telops, ids) {
    var first = firstSelected(telops, ids), last = lastSelected(telops, ids);
    if (!first || !last) return telops;
    var next = telops;
    var afterId = null;
    var lt = telops[last.t];
    if (last.w + 1 < lt.words.length) afterId = lt.words[last.w + 1].id;
    next = splitBefore(next, telops[first.t].words[first.w].id);
    if (afterId) next = splitBefore(next, afterId);
    return next;
  }

  /** テロップを次のテロップと1つにする */
  function mergeWithNext(telops, telopId) {
    var next = cloneTelops(telops);
    for (var i = 0; i < next.length - 1; i++) {
      if (next[i].id === telopId) {
        next[i].words = next[i].words.concat(next[i + 1].words);
        next.splice(i + 1, 1);
        break;
      }
    }
    return next;
  }

  /** 選んだ単語を消す */
  function deleteWords(telops, ids) {
    var set = {};
    ids.forEach(function (id) { set[id] = true; });
    var next = cloneTelops(telops);
    next.forEach(function (t) { t.words = t.words.filter(function (w) { return !set[w.id]; }); });
    return dropEmpty(next);
  }

  /** 1つの単語の文字を書き換える（空なら削除） */
  function editWord(telops, wordId, text) {
    text = String(text || '').trim();
    if (!text) return deleteWords(telops, [wordId]);
    var next = cloneTelops(telops);
    var pos = locate(next, wordId);
    if (!pos) return telops;
    var w = next[pos.t].words[pos.w];
    next[pos.t].words[pos.w] = { id: w.id, text: text, space: w.space, start: w.start, end: w.end };
    return next;
  }

  /** テロップの文章をまるごと書き換える（単語に分け直して、時間は元の範囲で割り振る） */
  function editTelopText(telops, telopId, text, removePunct) {
    var next = cloneTelops(telops);
    for (var i = 0; i < next.length; i++) {
      if (next[i].id !== telopId) continue;
      var sp = telopSpan(next[i]);
      text = normalizeText(text);
      if (!text) { next.splice(i, 1); return next; }
      var original = joinWords(next[i].words, false);
      if (removePunct) {
        // 句読点を消した表示のまま直したときは、元の句読点（特に句点）を元の位置に戻す
        if (text === joinWords(next[i].words, true)) return telops; // 変わっていない
        text = restorePunct(original, text);
      } else if (text === original) {
        return telops;
      }
      next[i].words = segmentToWords({ from: sp.start, to: sp.end, text: text });
      return next;
    }
    return telops;
  }

  /**
   * 句読点のある元の文 original と、句読点の無い新しい文 edited から、
   * 変わっていない前側・後ろ側にあった句読点を edited に戻す。
   */
  function restorePunct(original, edited) {
    if (/[。、，．！？!?]/.test(edited)) return edited; // 自分で句読点を書いたならそのまま
    var marks = []; // { pos: 句読点の前にある文字数, mark }
    var plain = '';
    for (var k = 0; k < original.length; k++) {
      var ch = original.charAt(k);
      if (/[。、，．,.]/.test(ch) && !/[0-9]/.test(original.charAt(k + 1) || '')) marks.push({ pos: plain.length, mark: ch });
      else if (/[！？!?]/.test(ch)) marks.push({ pos: plain.length, mark: ch, keep: true });
      else plain += ch;
    }
    // 「！？」は表示でも消していないので、edited にすでに含まれている
    marks = marks.filter(function (m) { return !m.keep; });
    var pre = 0;
    while (pre < plain.length && pre < edited.length && plain.charAt(pre) === edited.charAt(pre)) pre++;
    var suf = 0;
    while (suf < plain.length - pre && suf < edited.length - pre &&
      plain.charAt(plain.length - 1 - suf) === edited.charAt(edited.length - 1 - suf)) suf++;
    var shift = edited.length - plain.length;
    var out = edited;
    // 後ろから入れていく（位置がずれないように）
    for (var m = marks.length - 1; m >= 0; m--) {
      var pos = marks[m].pos;
      var at = -1;
      if (pos <= pre) at = pos;                          // 変わっていない前側
      else if (pos >= plain.length - suf) at = pos + shift; // 変わっていない後ろ側
      else if (pos === plain.length) at = out.length;     // 文末
      if (at >= 0 && at <= out.length) out = out.slice(0, at) + marks[m].mark + out.slice(at);
    }
    return out;
  }

  /** 文の終わり（句点・！・？）で終わる単語か */
  function endsSentence(word) { return SENTENCE_END.test(word.text); }

  /* ---------- 表示・書き出し ---------- */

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
    parseWhisperJson: parseWhisperJson, normalizeText: normalizeText, tokenize: tokenize,
    segmentToWords: segmentToWords, groupWords: groupWords, buildTelopGroups: buildTelopGroups,
    telopSpan: telopSpan, toItems: toItems, buildTelops: buildTelops, joinWords: joinWords,
    telopLength: telopLength, visibleLength: visibleLength,
    wordOrder: wordOrder, rangeIds: rangeIds, locate: locate, moveWords: moveWords,
    moveToPrev: moveToPrev, moveToNext: moveToNext, splitBefore: splitBefore, splitOut: splitOut,
    mergeWithNext: mergeWithNext, deleteWords: deleteWords, editWord: editWord, editTelopText: editTelopText,
    restorePunct: restorePunct, endsSentence: endsSentence, inferSentenceEnds: inferSentenceEnds,
    formatTime: formatTime, toSrt: toSrt
  };
  root.TelopCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
