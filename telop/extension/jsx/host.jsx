/*
 * host.jsx — テロップパネルの Premiere Pro 側の処理（ExtendScript / ES3）
 *   telop_getInfo()          : シーケンスとトラックの情報
 *   telop_getClips(index)    : 指定オーディオトラックのクリップ（元ファイルと位置）
 *   telop_insert(json)       : モーショングラフィックステンプレート（.mogrt）でテロップを並べる
 * 関数名はほかのパネルとぶつからないよう telop_ で始める。
 */

var TELOP_TPS = 254016000000; // 1秒あたりの ticks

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

/** モーショングラフィックスの中から、文字を入れるパラメーターを探す */
function telop_findTextParam(item) {
  var comp = item.getMGTComponent();
  if (!comp) return null;
  var props = comp.properties, i, p, v;
  // 1) Premiere で作ったテンプレート：値が {"textEditValue": ...} の JSON
  for (i = 0; i < props.numItems; i++) {
    p = props[i];
    try { v = p.getValue(); } catch (e1) { continue; }
    if (typeof v === 'string' && v.indexOf('textEditValue') >= 0) return { param: p, kind: 'json' };
  }
  // 2) After Effects で作ったテンプレート：名前が Source Text など
  for (i = 0; i < props.numItems; i++) {
    p = props[i];
    if (/source text|ソーステキスト|テキスト|text/i.test(p.displayName)) {
      try { v = p.getValue(); } catch (e2) { continue; }
      if (typeof v === 'string') return { param: p, kind: 'plain' };
    }
  }
  return null;
}

function telop_setText(found, text) {
  if (found.kind === 'json') {
    var obj = eval('(' + found.param.getValue() + ')');
    obj.textEditValue = text;
    found.param.setValue(telop_json(obj), true);
  } else {
    found.param.setValue(text, true);
  }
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
    var placed = 0, noText = 0;
    for (var i = 0; i < req.items.length; i++) {
      var it = req.items[i];
      var startTicks = String(Math.round(it.start * tpf));
      var item = seq.importMGT(req.mogrt, startTicks, vt, 0);
      if (!item) continue;
      var end = new Time();
      end.ticks = String(Math.round(it.end * tpf));
      item.end = end;
      var found = telop_findTextParam(item);
      if (found) telop_setText(found, it.text); else noText++;
      placed++;
    }
    return telop_ok({ placed: placed, noText: noText });
  } catch (e) { return telop_err(e); }
}
