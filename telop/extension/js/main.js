/*
 * main.js — テロップパネルの画面操作
 *   1. 音声トラックのクリップを、タイムラインと同じ並びの WAV にする
 *   2. whisper.cpp で文字起こし
 *   3. 最大文字数で区切ってテロップの一覧を作る（一覧で文字を直せる）
 *   4. 選んだ .mogrt でタイムラインに並べる / SRT に書き出す
 */
(function () {
  'use strict';

  var core = window.TelopCore;
  var engine = window.TelopEngine;
  var STORAGE_KEY = 'telop.settings.v1';
  var PROMPT = 'こんにちは。今日は、よろしくお願いします。'; // 句読点付きで出力させるためのヒント

  var $ = function (id) { return document.getElementById(id); };
  var els = {};
  ['engineState', 'openFolderBtn', 'setupBtn', 'seqName', 'refreshBtn', 'audioTrack', 'videoTrack',
    'mogrtBtn', 'mogrtPath', 'maxChars', 'removePunct', 'transcribeBtn', 'progress', 'progressBar',
    'status', 'listWrap', 'listCount', 'resplitBtn', 'list', 'srtBtn', 'insertBtn'
  ].forEach(function (id) { els[id] = $(id); });

  var state = { info: null, segments: null, items: [], mogrt: '', busy: false };

  /* ---------- Premiere との通信 ---------- */
  function evalHost(script) {
    return new Promise(function (resolve, reject) {
      if (!window.__adobe_cep__) { reject(new Error('Premiere Pro の中で開いてください。')); return; }
      window.__adobe_cep__.evalScript(script, function (res) {
        var data;
        try { data = JSON.parse(res); } catch (e) { reject(new Error('Premiere からの応答を読めませんでした: ' + res)); return; }
        if (!data.ok) { reject(new Error(data.error || '不明なエラー')); return; }
        resolve(data);
      });
    });
  }
  function extensionRoot() {
    if (!window.__adobe_cep__) return '';
    return decodeURI(window.__adobe_cep__.getSystemPath('extension')).replace(/^file:\/\/\/?/, '');
  }

  /* ---------- 表示 ---------- */
  function setStatus(text, kind) {
    els.status.textContent = text || '';
    els.status.className = 'status' + (kind ? ' ' + kind : '');
  }
  function setProgress(r) {
    if (r == null) { els.progress.hidden = true; return; }
    els.progress.hidden = false;
    els.progressBar.style.width = Math.round(Math.max(0, Math.min(1, r)) * 100) + '%';
  }
  function setBusy(b) {
    state.busy = b;
    ['transcribeBtn', 'insertBtn', 'srtBtn', 'setupBtn', 'refreshBtn', 'mogrtBtn', 'resplitBtn']
      .forEach(function (k) { els[k].disabled = b; });
  }

  /* ---------- 設定 ---------- */
  function loadSettings() {
    try {
      var s = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      if (s.maxChars) els.maxChars.value = s.maxChars;
      if (s.removePunct != null) els.removePunct.checked = s.removePunct;
      if (s.mogrt) setMogrt(s.mogrt);
      state.savedAudio = s.audioTrack; state.savedVideo = s.videoTrack;
    } catch (e) { /* ignore */ }
  }
  function saveSettings() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      maxChars: els.maxChars.value, removePunct: els.removePunct.checked, mogrt: state.mogrt,
      audioTrack: els.audioTrack.value, videoTrack: els.videoTrack.value
    }));
  }
  function setMogrt(p) {
    state.mogrt = p || '';
    els.mogrtPath.textContent = p ? p.split(/[\\/]/).pop() : '未選択（.mogrt）';
    els.mogrtPath.title = p || '';
    els.mogrtPath.className = 'path' + (p ? ' set' : '');
  }

  /* ---------- 文字起こしエンジン ---------- */
  function refreshEngine() {
    var st;
    try { st = engine.status(); } catch (e) {
      els.engineState.textContent = '利用できません'; els.engineState.className = 'value ng'; return null;
    }
    var ready = st.whisper && st.model;
    els.engineState.textContent = ready ? '準備OK' : '未セットアップ';
    els.engineState.className = 'value ' + (ready ? 'ok' : 'ng');
    els.setupBtn.hidden = !!ready;
    return st;
  }

  function runSetup() {
    setBusy(true);
    setProgress(0);
    engine.setup(function (msg, r) { setStatus(msg); setProgress(r); })
      .then(function () { setStatus('セットアップが終わりました。', 'done'); })
      .catch(function (e) {
        setStatus(e.message + '\n手動で入れる場合は 📁 のフォルダに whisper-cli.exe とモデル(.bin)を置いてください。', 'error');
      })
      .then(function () { setProgress(null); refreshEngine(); setBusy(false); });
  }

  /* ---------- シーケンス ---------- */
  function fillSelect(sel, tracks, prefix, preferred, fallback) {
    var prev = sel.value || preferred;
    sel.innerHTML = '';
    tracks.forEach(function (t) {
      var o = document.createElement('option');
      o.value = t.index;
      o.textContent = prefix + (t.index + 1) + ' ・ ' + t.clipCount + 'クリップ' + (t.locked ? '（ロック中）' : '');
      sel.appendChild(o);
    });
    if (prev != null && sel.querySelector('option[value="' + prev + '"]')) sel.value = prev;
    else if (fallback != null && sel.querySelector('option[value="' + fallback + '"]')) sel.value = fallback;
  }

  function refresh() {
    return evalHost('telop_getInfo()').then(function (d) {
      state.info = d;
      els.seqName.textContent = d.seqName;
      els.seqName.title = d.seqName;
      fillSelect(els.audioTrack, d.audioTracks, 'A', state.savedAudio, 0);
      // 初期値は一番上の映像トラック（V1 しか無ければ V1）
      fillSelect(els.videoTrack, d.videoTracks, 'V', state.savedVideo, d.videoTracks.length - 1);
      state.savedAudio = state.savedVideo = null;
      return d;
    }).catch(function (e) {
      state.info = null;
      els.seqName.textContent = '—';
      setStatus(e.message, 'error');
      throw e;
    });
  }

  /* ---------- 一覧 ---------- */
  function rebuildItems() {
    if (!state.segments || !state.info) return;
    state.items = core.buildTelops(state.segments, {
      fps: state.info.fps,
      maxChars: parseInt(els.maxChars.value, 10) || 16,
      removePunct: els.removePunct.checked
    });
    renderList();
  }

  function renderList() {
    var fps = state.info ? state.info.fps : 30;
    var max = parseInt(els.maxChars.value, 10) || 16;
    els.list.innerHTML = '';
    state.items.forEach(function (it, idx) {
      var row = document.createElement('div');
      row.className = 'row';
      var time = document.createElement('span');
      time.className = 'time';
      time.textContent = core.formatTime(it.start, fps);
      var input = document.createElement('input');
      input.value = it.text;
      function mark() { input.classList.toggle('over', core.visibleLength(input.value) > max); }
      mark();
      input.addEventListener('input', function () { it.text = input.value; mark(); });
      var del = document.createElement('button');
      del.className = 'del';
      del.title = '削除';
      del.textContent = '×';
      del.addEventListener('click', function () { state.items.splice(idx, 1); renderList(); });
      row.appendChild(time); row.appendChild(input); row.appendChild(del);
      els.list.appendChild(row);
    });
    els.listCount.textContent = state.items.length + ' 件';
    els.listWrap.hidden = !state.segments;
  }

  /* ---------- 文字起こし ---------- */
  function runTranscribe() {
    var st = refreshEngine();
    if (!st || !st.whisper || !st.model) { setStatus('先に「セットアップ」を行ってください。', 'error'); return; }
    saveSettings();
    setBusy(true);
    setProgress(0);
    var ffmpeg = engine.findFfmpeg(extensionRoot());
    var wav = engine.tempDir() + (navigator.platform.indexOf('Win') === 0 ? '\\' : '/') + 'timeline.wav';

    refresh()
      .then(function () { return evalHost('telop_getClips(' + (parseInt(els.audioTrack.value, 10) || 0) + ')'); })
      .then(function (d) {
        if (!d.clips.length) throw new Error('選んだ音声トラックにクリップがありません。');
        state.skipped = d.skipped;
        return engine.renderTimelineWav(ffmpeg, d.clips, wav, function (msg, r) { setStatus(msg); setProgress(r * 0.1); });
      })
      .then(function () {
        return engine.transcribe(wav, { language: 'ja', prompt: PROMPT }, function (msg, r) {
          setStatus(msg); setProgress(0.1 + r * 0.9);
        });
      })
      .then(function (json) {
        state.segments = core.parseWhisperJson(json);
        rebuildItems();
        setProgress(null);
        var msg = state.items.length + ' 件のテロップを作りました。文字を直してから「タイムラインに配置」を押してください。';
        if (state.skipped && state.skipped.length) msg += '\n読み込めなかったクリップ: ' + state.skipped.join(', ');
        setStatus(msg, 'done');
      })
      .catch(function (e) { setProgress(null); setStatus(e.message || String(e), 'error'); })
      .then(function () { setBusy(false); });
  }

  /* ---------- 配置 ---------- */
  function chooseMogrt() {
    var r = window.cep && window.cep.fs && window.cep.fs.showOpenDialogEx(false, false, 'テロップのテンプレートを選択', '', ['mogrt']);
    if (r && r.data && r.data.length) { setMogrt(r.data[0]); saveSettings(); }
  }

  function runInsert() {
    if (!state.mogrt) { setStatus('先にテンプレート（.mogrt）を選んでください。', 'error'); return; }
    var items = state.items.filter(function (it) { return it.text.trim(); });
    if (!items.length) { setStatus('配置するテロップがありません。', 'error'); return; }
    saveSettings();
    setBusy(true);
    setProgress(0.5);
    setStatus(items.length + ' 件を配置しています…（数が多いと少し時間がかかります）');
    var payload = JSON.stringify({
      mogrt: state.mogrt.replace(/\\/g, '/'),
      videoTrack: parseInt(els.videoTrack.value, 10) || 0,
      items: items.map(function (it) { return { start: it.start, end: it.end, text: it.text.trim() }; })
    });
    evalHost('telop_insert(' + JSON.stringify(payload) + ')')
      .then(function (d) {
        var msg = d.placed + ' 件のテロップを V' + ((parseInt(els.videoTrack.value, 10) || 0) + 1) + ' に配置しました。';
        if (d.noText) msg += '\n' + d.noText + ' 件は文字を入れる場所がテンプレートに見つかりませんでした。';
        setStatus(msg, d.noText ? 'error' : 'done');
      })
      .catch(function (e) { setStatus(e.message, 'error'); })
      .then(function () { setProgress(null); setBusy(false); });
  }

  function exportSrt() {
    if (!state.items.length || !state.info) return;
    var r = window.cep && window.cep.fs && window.cep.fs.showSaveDialogEx('SRT を保存', '', ['srt'], (state.info.seqName || 'telop') + '.srt');
    if (!r || !r.data) return;
    var file = /\.srt$/i.test(r.data) ? r.data : r.data + '.srt';
    var fs = (window.cep_node ? window.cep_node.require : require)('fs');
    fs.writeFileSync(file, '﻿' + core.toSrt(state.items, state.info.fps), 'utf8');
    setStatus('SRT を保存しました: ' + file, 'done');
  }

  /* ---------- 初期化 ---------- */
  loadSettings();
  els.setupBtn.addEventListener('click', runSetup);
  els.openFolderBtn.addEventListener('click', function () { engine.openFolder(engine.baseDir()); });
  els.refreshBtn.addEventListener('click', function () { refresh().catch(function () {}); });
  els.mogrtBtn.addEventListener('click', chooseMogrt);
  els.transcribeBtn.addEventListener('click', runTranscribe);
  els.insertBtn.addEventListener('click', runInsert);
  els.srtBtn.addEventListener('click', exportSrt);
  els.resplitBtn.addEventListener('click', rebuildItems);
  [els.maxChars, els.removePunct, els.audioTrack, els.videoTrack].forEach(function (el) {
    el.addEventListener('change', saveSettings);
  });
  els.maxChars.addEventListener('change', renderList);
  refreshEngine();
  refresh().then(function () { setStatus('準備できました。'); }).catch(function () {});
})();
