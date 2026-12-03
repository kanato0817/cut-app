/*
 * host.jsx — Premiere Pro 側の処理（ExtendScript / ES3）
 *   cutapp_getInfo()             : アクティブなシーケンスの情報
 *   cutapp_getClips(trackIndex)  : 指定オーディオトラックのクリップ一覧
 *   cutapp_applyCuts(json)       : カット範囲で全トラックをレーザーし、無音部分をリップル削除
 * 戻り値はすべて JSON 文字列。
 */

/* ---------- 小さな JSON 変換（ExtendScript に JSON が無い環境向け） ---------- */
function cutapp_q(s) {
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
function cutapp_json(v) {
  if (v === null || v === undefined) return 'null';
  var t = typeof v;
  if (t === 'number') return isFinite(v) ? String(v) : 'null';
  if (t === 'boolean') return v ? 'true' : 'false';
  if (t === 'string') return cutapp_q(v);
  if (v instanceof Array) {
    var a = [];
    for (var i = 0; i < v.length; i++) a.push(cutapp_json(v[i]));
    return '[' + a.join(',') + ']';
  }
  var parts = [];
  for (var k in v) if (v.hasOwnProperty(k)) parts.push(cutapp_q(k) + ':' + cutapp_json(v[k]));
  return '{' + parts.join(',') + '}';
}
function cutapp_ok(data) { data = data || {}; data.ok = true; return cutapp_json(data); }
function cutapp_err(msg) { return cutapp_json({ ok: false, error: String(msg) }); }

/* ---------- 共通 ---------- */
function cutapp_seq() { return app.project ? app.project.activeSequence : null; }

/** 1フレームあたりの ticks（文字列 → 数値） */
function cutapp_ticksPerFrame(seq) { return parseFloat(seq.timebase); }

/** ticks を フレーム数に */
function cutapp_toFrame(ticksStr, tpf) { return Math.round(parseFloat(ticksStr) / tpf); }

/* ---------- 情報取得 ---------- */
function cutapp_getInfo() {
  try {
    var seq = cutapp_seq();
    if (!seq) return cutapp_err('アクティブなシーケンスがありません。タイムラインでシーケンスを開いてください。');
    var tpf = cutapp_ticksPerFrame(seq);
    var tracks = [];
    for (var i = 0; i < seq.audioTracks.numTracks; i++) {
      var tr = seq.audioTracks[i];
      tracks.push({ index: i, name: tr.name || ('A' + (i + 1)), clipCount: tr.clips.numItems, locked: !!tr.isLocked() });
    }
    return cutapp_ok({
      seqName: seq.name,
      ticksPerFrame: tpf,
      fps: 254016000000 / tpf,
      audioTracks: tracks,
      videoTrackCount: seq.videoTracks.numTracks
    });
  } catch (e) {
    return cutapp_err(e);
  }
}

function cutapp_getClips(trackIndex) {
  try {
    var seq = cutapp_seq();
    if (!seq) return cutapp_err('アクティブなシーケンスがありません。');
    var tpf = cutapp_ticksPerFrame(seq);
    var tr = seq.audioTracks[trackIndex];
    if (!tr) return cutapp_err('オーディオトラックが見つかりません。');
    var clips = [], skipped = [];
    for (var i = 0; i < tr.clips.numItems; i++) {
      var c = tr.clips[i];
      var path = '';
      try { if (c.projectItem) path = c.projectItem.getMediaPath(); } catch (e1) { path = ''; }
      if (!path) { skipped.push(c.name); continue; }
      clips.push({
        name: c.name,
        path: path,
        startFrame: cutapp_toFrame(c.start.ticks, tpf),
        endFrame: cutapp_toFrame(c.end.ticks, tpf),
        inSec: parseFloat(c.inPoint.ticks) / 254016000000,
        durSec: (parseFloat(c.end.ticks) - parseFloat(c.start.ticks)) / 254016000000
      });
    }
    return cutapp_ok({ clips: clips, skipped: skipped });
  } catch (e) {
    return cutapp_err(e);
  }
}

/* ---------- カット実行 ---------- */
function cutapp_eachTrack(seq, fn) {
  var i;
  for (i = 0; i < seq.videoTracks.numTracks; i++) fn(seq.videoTracks[i], 'V', i);
  for (i = 0; i < seq.audioTracks.numTracks; i++) fn(seq.audioTracks[i], 'A', i);
}

/**
 * @param {string} json  {"regions":[[startFrame,endFrame],...], "backup":true}
 */
function cutapp_applyCuts(json) {
  try {
    var req = eval('(' + json + ')');
    var regions = req.regions || [];
    var seq = cutapp_seq();
    if (!seq) return cutapp_err('アクティブなシーケンスがありません。');
    if (!regions.length) return cutapp_ok({ removed: 0 });

    var tpf = cutapp_ticksPerFrame(seq);
    var half = tpf / 2;

    // 1) バックアップ（元のシーケンスを複製しておく）
    if (req.backup) {
      try { seq.clone(); } catch (eClone) { /* 複製できなくても続行 */ }
      seq = cutapp_seq();
    }

    // 2) すべての境界で、ロックされていない全トラックをレーザー
    app.enableQE();
    var qeSeq = qe.project.getActiveSequence();
    var settings = seq.getSettings();
    var bounds = [], seen = {};
    for (var r = 0; r < regions.length; r++) {
      for (var b = 0; b < 2; b++) {
        var f = regions[r][b];
        if (!seen[f]) { seen[f] = true; bounds.push(f); }
      }
    }
    var t = new Time();
    for (var k = 0; k < bounds.length; k++) {
      t.ticks = String(Math.round(bounds[k] * tpf));
      var tc = t.getFormatted(settings.videoFrameRate, settings.videoDisplayFormat);
      var vi, ai;
      for (vi = 0; vi < seq.videoTracks.numTracks; vi++) {
        if (!seq.videoTracks[vi].isLocked()) qeSeq.getVideoTrackAt(vi).razor(tc);
      }
      for (ai = 0; ai < seq.audioTracks.numTracks; ai++) {
        if (!seq.audioTracks[ai].isLocked()) qeSeq.getAudioTrackAt(ai).razor(tc);
      }
    }

    // 3) 後ろの区間から順にリップル削除（前の位置がずれないように）
    var removed = 0;
    for (var ri = regions.length - 1; ri >= 0; ri--) {
      var rs = regions[ri][0] * tpf, re = regions[ri][1] * tpf;
      var targets = [];
      cutapp_eachTrack(seq, function (track, type, idx) {
        if (track.isLocked()) return;
        for (var ci = 0; ci < track.clips.numItems; ci++) {
          var c = track.clips[ci];
          var cs = parseFloat(c.start.ticks), ce = parseFloat(c.end.ticks);
          if (cs >= rs - half && ce <= re + half) targets.push({ type: type, idx: idx, id: c.nodeId });
        }
      });
      for (var ti = 0; ti < targets.length; ti++) {
        var tg = targets[ti];
        var tk = tg.type === 'V' ? seq.videoTracks[tg.idx] : seq.audioTracks[tg.idx];
        // リンクされたクリップと一緒に消えていることがあるので、ID で探し直す
        for (var cj = 0; cj < tk.clips.numItems; cj++) {
          if (tk.clips[cj].nodeId === tg.id) {
            tk.clips[cj].remove(true, true);
            removed++;
            break;
          }
        }
      }
    }
    return cutapp_ok({ removed: removed, regions: regions.length });
  } catch (e) {
    return cutapp_err(e);
  }
}
