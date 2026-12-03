/*
 * host.jsx — テロップパネルの Premiere Pro 側の処理（ExtendScript / ES3）
 *   telop_getInfo()          : シーケンスとトラックの情報
 *   telop_getClips(index)    : 指定オーディオトラックのクリップ（元ファイルと位置）
 *   telop_insert(json)       : モーショングラフィックステンプレート（.mogrt）でテロップを並べる
 *   telop_insertCaptions(p)  : SRT を読み込んでキャプショントラックにする（おすすめ）
 * 関数名はほかのパネルとぶつからないよう telop_ で始める。
 */

var TELOP_TPS = 254016000000; // 1秒あたりの ticks
var TELOP_HOST_VERSION = '0.6.0';

function telop_q(s) {
  s = String(s);
  var out = '"';
  for (var i = 0; i < s.length; i++) {
    var c = s.charAt(i), code = s.charCodeAt(i);
    if (c === '"') out += '\\"';
    else if (c === '\\') out += '\\\\';
    else if (c === '\n') out += '\\n';
    else if (c === '\r') out += '\\r';
    else if (c === '\t') out += '\\t';
    else if (code < 32) out += '\\u' + ('0000' + code.toString(16)).slice(-4);
    else out += c;
  }
  return out + '"';
}
function telop_json(v) {
  if (v === null || v === undefined) return 'null';
  var t = typeof v;
  if (t === 'number') return isFinite(v) ? String(v) : 'null';
  if (t === 'boolean') return v ? 'true' : 'false';
  if (t === 'string') return telop_q(v);
  if (v instanceof Array) {
    var a = [];
    for (var i = 0; i < v.length; i++) a.push(telop_json(v[i]));
    return '[' + a.join(',') + ']';
  }
  var parts = [];
  for (var k in v) if (v.hasOwnProperty(k)) parts.push(telop_q(k) + ':' + telop_json(v[k]));
  return '{' + parts.join(',') + '}';
}
function telop_ok(d) { d = d || {}; d.ok = true; return telop_json(d); }
function telop_err(m) { return telop_json({ ok: false, error: String(m) }); }
function telop_seq() { return app.project ? app.project.activeSequence : null; }

function telop_getInfo() {
  try {
    var seq = telop_seq();
    if (!seq) return telop_err('アクティブなシーケンスがありません。タイムラインでシーケンスを開いてください。');
    var tpf = parseFloat(seq.timebase);
    var a = [], v = [], i;
    for (i = 0; i < seq.audioTracks.numTracks; i++) {
      a.push({ index: i, name: seq.audioTracks[i].name, clipCount: seq.audioTracks[i].clips.numItems });
    }
    for (i = 0; i < seq.videoTracks.numTracks; i++) {
      v.push({ index: i, name: seq.videoTracks[i].name, clipCount: seq.videoTracks[i].clips.numItems, locked: !!seq.videoTracks[i].isLocked() });
    }
    return telop_ok({ seqName: seq.name, fps: TELOP_TPS / tpf, ticksPerFrame: tpf, audioTracks: a, videoTracks: v });
  } catch (e) { return telop_err(e); }
}

function telop_getClips(trackIndex) {
  try {
    var seq = telop_seq();
    if (!seq) return telop_err('アクティブなシーケンスがありません。');
    var tr = seq.audioTracks[trackIndex];
    if (!tr) return telop_err('オーディオトラックが見つかりません。');
    var clips = [], skipped = [];
    for (var i = 0; i < tr.clips.numItems; i++) {
      var c = tr.clips[i], p = '';
      try { if (c.projectItem) p = c.projectItem.getMediaPath(); } catch (e1) { p = ''; }
      if (!p) { skipped.push(c.name); continue; }
      clips.push({
        name: c.name, path: p,
        startSec: parseFloat(c.start.ticks) / TELOP_TPS,
        inSec: parseFloat(c.inPoint.ticks) / TELOP_TPS,
        durSec: (parseFloat(c.end.ticks) - parseFloat(c.start.ticks)) / TELOP_TPS
      });
    }
    return telop_ok({ clips: clips, skipped: skipped });
  } catch (e) { return telop_err(e); }
}

/** クリップの中で、プロパティを持つ部品をすべて集める（MGT の部品＋通常の部品） */
function telop_collectComponents(item) {
  var list = [];
  try {
    var mgt = item.getMGTComponent();
    if (mgt) list.push({ comp: mgt, name: 'MGT' });
  } catch (e0) { /* ignore */ }
  try {
    for (var c = 0; c < item.components.numItems; c++) {
      var cp = item.components[c];
      list.push({ comp: cp, name: cp.displayName || cp.matchName || ('#' + c) });
    }
  } catch (e1) { /* ignore */ }
  return list;
}

/**
 * 文字を入れるパラメーターを探す。
 *   1) 値が {"textEditValue": ...} の JSON（Premiere で作ったテンプレートの文字）
 *   2) 名前が Source Text / ソーステキスト など（After Effects で作ったテンプレート）
 * Premiere で作ったテンプレートは、配置するとグラフィッククリップになり、
 * 文字は MGT の部品ではなく「テキスト」部品の Source Text に入っている。
 */
function telop_findTextParam(item) {
  var comps = telop_collectComponents(item), i, j, p, v;
  for (i = 0; i < comps.length; i++) {
    var props = comps[i].comp.properties;
    for (j = 0; j < props.numItems; j++) {
      p = props[j];
      try { v = p.getValue(); } catch (e1) { continue; }
      if (typeof v === 'string' && v.indexOf('textEditValue') >= 0) return { param: p, kind: 'json', comp: comps[i].name };
    }
  }
  for (i = 0; i < comps.length; i++) {
    var props2 = comps[i].comp.properties;
    for (j = 0; j < props2.numItems; j++) {
      p = props2[j];
      if (/source text|ソーステキスト|ソース テキスト/i.test(p.displayName)) {
        try { v = p.getValue(); } catch (e2) { continue; }
        if (typeof v === 'string') return { param: p, kind: v.indexOf('{') >= 0 ? 'json' : 'plain', comp: comps[i].name };
      }
    }
  }
  return null;
}

/** Premiere のテキスト用 JSON を読む（前後に余計な文字が付いていても読めるように） */
function telop_parseTextJson(v) {
  var s = String(v);
  var a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  try { return eval('(' + s.slice(a, b + 1) + ')'); } catch (e) { return null; }
}

/**
 * テキスト用 JSON の文字を差し替える。
 * 「何文字目までこのスタイルか」（fontTextRunLength など）を新しい文字数に合わせないと、
 * Premiere が変更を無視することがあるので、スタイルを1つにまとめて文字数を合わせる。
 */
function telop_replaceTextJson(obj, text) {
  var runs = 0, k;
  for (k in obj) {
    if (obj.hasOwnProperty(k) && /RunLength$/i.test(k) && obj[k] instanceof Array) runs = Math.max(runs, obj[k].length);
  }
  for (k in obj) {
    if (!obj.hasOwnProperty(k) || !(obj[k] instanceof Array)) continue;
    if (/RunLength$/i.test(k)) obj[k] = [text.length];
    else if (runs > 1 && obj[k].length === runs) obj[k] = [obj[k][0]];
  }
  obj.textEditValue = text;
  return obj;
}

function telop_currentText(found) {
  var v = found.param.getValue();
  if (found.kind === 'json') {
    var o = telop_parseTextJson(v);
    return o ? o.textEditValue : null;
  }
  return v;
}

/** 調査用：見えない文字（制御文字など）を \\uXXXX で見えるようにする */
function telop_escape(v, max) {
  var s = String(v), out = '';
  for (var i = 0; i < s.length && i < (max || 800); i++) {
    var c = s.charCodeAt(i);
    if (c < 32 || c === 127 || (c >= 0xD800 && c <= 0xDFFF) || c === 0xFFFD || c === 0xFEFF) {
      out += '\\u' + ('0000' + c.toString(16)).slice(-4);
    } else {
      out += s.charAt(i);
    }
  }
  if (s.length > (max || 800)) out += '…(全' + s.length + '文字)';
  return out;
}

/**
 * 文字を入れて、本当に入ったか確かめる。入らなければ別の入れ方も試す。
 * 値は「(前置き) {JSON} (後ろ)」の形のことがあるので、JSON の外側はそのまま残す。
 */
function telop_setText(found, text) {
  var before = String(found.param.getValue());
  var attempts = [];
  if (found.kind === 'json') {
    var a = before.indexOf('{'), b = before.lastIndexOf('}');
    var prefix = a > 0 ? before.slice(0, a) : '';
    var suffix = b >= 0 ? before.slice(b + 1) : '';
    var obj = telop_parseTextJson(before);
    if (obj) {
      attempts.push(prefix + telop_json(telop_replaceTextJson(obj, text)) + suffix);
      var obj2 = telop_parseTextJson(before);
      obj2.textEditValue = text;
      attempts.push(prefix + telop_json(obj2) + suffix);
    }
  } else {
    attempts.push(text);
  }
  var ok = false, used = -1;
  for (var i = 0; i < attempts.length && !ok; i++) {
    try { found.param.setValue(attempts[i], true); } catch (e1) { /* 次を試す */ }
    try { if (telop_currentText(found) === text) { ok = true; used = i; break; } } catch (e2) { /* 次を試す */ }
    try { found.param.setValue(attempts[i], 1); } catch (e3) { /* 次を試す */ }
    try { if (telop_currentText(found) === text) { ok = true; used = i; break; } } catch (e4) { /* 次を試す */ }
  }
  var after = '';
  try { after = String(found.param.getValue()); } catch (e5) { after = '(読めませんでした)'; }
  return {
    ok: ok,
    debug: 'v' + TELOP_HOST_VERSION + ' / 種類: ' + found.kind + ' / 部品: ' + found.comp + ' / 項目名: ' + found.param.displayName +
      ' / 結果: ' + (ok ? '書き換えOK(方法' + (used + 1) + ')' : '書き換え失敗') +
      '\n変更前: ' + telop_escape(before) + '\n書き込んだ値: ' + telop_escape(attempts[used >= 0 ? used : 0] || '') +
      '\n変更後: ' + telop_escape(after)
  };
}

/** クリップの中身（部品・項目名・値の先頭）を一覧にする（調査用） */
function telop_describeMGT(item) {
  var comps = telop_collectComponents(item);
  if (!comps.length) return '(部品が見つかりません)';
  var out = [];
  for (var i = 0; i < comps.length; i++) {
    out.push('[' + comps[i].name + ']');
    var props = comps[i].comp.properties;
    for (var j = 0; j < props.numItems; j++) {
      var p = props[j], v = '';
      try { v = String(p.getValue()); } catch (e) { v = '(読めません)'; }
      out.push('  ' + p.displayName + ' = ' + v.slice(0, 160));
    }
  }
  return out.join('\n');
}

/**
 * @param {string} json {"mogrt":"C:/...mogrt","videoTrack":1,"items":[{"start":f,"end":f,"text":"..."}]}
 */
function telop_insert(json) {
  try {
    var req = eval('(' + json + ')');
    var seq = telop_seq();
    if (!seq) return telop_err('アクティブなシーケンスがありません。');
    if (!new File(req.mogrt).exists) return telop_err('テンプレートファイルが見つかりません: ' + req.mogrt);
    var vt = req.videoTrack;
    if (vt < 0 || vt >= seq.videoTracks.numTracks) return telop_err('映像トラック V' + (vt + 1) + ' がありません。');
    if (seq.videoTracks[vt].isLocked()) return telop_err('V' + (vt + 1) + ' はロックされています。');

    var tpf = parseFloat(seq.timebase);
    var placed = 0, noText = 0, notApplied = 0, debug = '';
    for (var i = 0; i < req.items.length; i++) {
      var it = req.items[i];
      var startTicks = String(Math.round(it.start * tpf));
      var item = seq.importMGT(req.mogrt, startTicks, vt, 0);
      if (!item) continue;
      var end = new Time();
      end.ticks = String(Math.round(it.end * tpf));
      item.end = end;
      var found = telop_findTextParam(item);
      if (found && found.kind === 'plain' && found.comp !== 'MGT') {
        // Premiere で作ったテキスト：中身が独自の形式で、外から書き換えると文字が消える。置いた1件を消して中止
        var dbg = 'v' + TELOP_HOST_VERSION + ' / 対応していないテンプレート（部品: ' + found.comp + ' / 項目名: ' + found.param.displayName + '）';
        try { item.remove(false, false); } catch (eR) { /* ignore */ }
        return telop_ok({ unsupported: true, placed: 0, debug: dbg });
      }
      if (found) {
        var r = telop_setText(found, it.text);
        if (!r.ok) notApplied++;
        if (!debug) debug = r.debug; // 1件目の様子は必ず残す（調査用）
      } else {
        noText++;
        if (!debug || debug.indexOf('テンプレートの項目') < 0) debug = 'テンプレートの項目:\n' + telop_describeMGT(item);
      }
      if (i === 0) { try { debug += '\n\n' + telop_describeMGT(item); } catch (eD) { /* ignore */ } }
      placed++;
    }
    return telop_ok({ placed: placed, noText: noText, notApplied: notApplied, debug: debug });
  } catch (e) { return telop_err(e); }
}

/* ---------- キャプション ---------- */

function telop_samePath(a, b) {
  return String(a).replace(/\\/g, '/').toLowerCase() === String(b).replace(/\\/g, '/').toLowerCase();
}

/** プロジェクトの中から、指定したファイルを読み込んだ項目を探す（新しいものほど後ろにあるので後ろから） */
function telop_findProjectItem(bin, filePath) {
  for (var i = bin.children.numItems - 1; i >= 0; i--) {
    var it = bin.children[i];
    if (it.type === ProjectItemType.BIN) {
      var r = telop_findProjectItem(it, filePath);
      if (r) return r;
    } else {
      var mp = '';
      try { mp = it.getMediaPath(); } catch (e) { mp = ''; }
      if (mp && telop_samePath(mp, filePath)) return it;
    }
  }
  return null;
}

/** 読み込んだ字幕を入れるビン「テロップ」を用意 */
function telop_captionBin() {
  var root = app.project.rootItem;
  for (var i = 0; i < root.children.numItems; i++) {
    var c = root.children[i];
    if (c.type === ProjectItemType.BIN && c.name === 'テロップ') return c;
  }
  try { return root.createBin('テロップ'); } catch (e) { return root; }
}

function telop_insertCaptions(srtPath) {
  try {
    var seq = telop_seq();
    if (!seq) return telop_err('アクティブなシーケンスがありません。');
    if (!new File(srtPath).exists) return telop_err('字幕ファイルが見つかりません: ' + srtPath);
    var bin = telop_captionBin();
    if (!app.project.importFiles([srtPath], true, bin, false)) {
      return telop_err('字幕ファイルを Premiere に読み込めませんでした。');
    }
    var item = telop_findProjectItem(bin, srtPath) || telop_findProjectItem(app.project.rootItem, srtPath);
    if (!item) return telop_err('読み込んだ字幕がプロジェクトに見つかりませんでした。');
    if (typeof seq.createCaptionTrack !== 'function') {
      return telop_err('この Premiere ではパネルからキャプショントラックを作れません。プロジェクトの「テロップ」ビンに読み込んだ字幕を、タイムラインにドラッグしてください。');
    }
    var fmt = (typeof Sequence !== 'undefined' && Sequence.CAPTION_FORMAT_SUBTITLE !== undefined) ? Sequence.CAPTION_FORMAT_SUBTITLE : undefined;
    var ok = fmt !== undefined ? seq.createCaptionTrack(item, 0, fmt) : seq.createCaptionTrack(item, 0);
    if (ok === false) {
      return telop_err('キャプショントラックを作れませんでした。プロジェクトの「テロップ」ビンにある字幕を、タイムラインにドラッグしてください。');
    }
    return telop_ok({ note: '' });
  } catch (e) { return telop_err(e); }
}
