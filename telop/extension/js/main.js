/*
 * main.js — テロップパネルの画面操作
 *   1. 音声トラックのクリップを、タイムラインと同じ並びの WAV にする
 *   2. whisper.cpp で文字起こし
 *   3. 最大文字数で区切ってテロップの一覧を作る（一覧で文字を直せる）
 *   4. キャプションとして配置（おすすめ）/ 選んだ .mogrt で並べる / SRT に書き出す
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
    'mogrtBtn', 'mogrtPath', 'placeMode', 'maxChars', 'removePunct', 'transcribeBtn', 'progress', 'progressBar',
    'status', 'listWrap', 'listCount', 'resplitBtn', 'list', 'srtBtn', 'insertBtn',
    'selCount', 'prevBtn', 'nextBtn', 'splitBtn', 'delBtn', 'undoBtn'
  ].forEach(function (id) { els[id] = $(id); });

  var state = { info: null, segments: null, telops: [], mogrt: '', busy: false,
    sel: {}, anchor: null, history: [] };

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
    if (els.undoBtn) updateToolbar();
  }

  /* ---------- 設定 ---------- */
  function loadSettings() {
    try {
      var s = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      if (s.maxChars) els.maxChars.value = s.maxChars;
      if (s.removePunct != null) els.removePunct.checked = s.removePunct;
      if (s.mogrt) setMogrt(s.mogrt);
      if (s.placeMode) els.placeMode.value = s.placeMode;
      state.savedAudio = s.audioTrack; state.savedVideo = s.videoTrack;
    } catch (e) { /* ignore */ }
  }
  function saveSettings() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      maxChars: els.maxChars.value, removePunct: els.removePunct.checked, mogrt: state.mogrt, placeMode: els.placeMode.value,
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
        setStatus(e.message + '\n\n手動で入れる場合：📁 で開くフォルダの「whisper」に whisper.cpp の Windows 版（whisper-bin-x64.zip を展開したもの）を、「models」にモデル（ggml-large-v3-turbo-q5_0.bin）を置いて、パネルを開き直してください。', 'error');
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

  /* ---------- 一覧（ブロック編集） ---------- */
  function opts() {
    return {
      fps: state.info ? state.info.fps : 30,
      maxChars: parseInt(els.maxChars.value, 10) || 16,
      removePunct: els.removePunct.checked
    };
  }

  function rebuildItems() {
    if (!state.segments) return;
    pushHistory();
    state.telops = core.buildTelopGroups(state.segments, opts());
    clearSel();
    renderList();
  }

  /* 選択 */
  function selIds() {
    return core.wordOrder(state.telops).filter(function (id) { return state.sel[id]; });
  }
  function clearSel() { state.sel = {}; state.anchor = null; }
  function selectOnly(id) { state.sel = {}; state.sel[id] = true; state.anchor = id; }

  /* 元に戻す */
  function pushHistory() {
    state.history.push(state.telops);
    if (state.history.length > 100) state.history.shift();
  }
  function apply(newTelops) {
    if (newTelops === state.telops) return;
    pushHistory();
    state.telops = newTelops;
    // 消えた単語は選択から外す
    var exists = {};
    core.wordOrder(state.telops).forEach(function (id) { exists[id] = true; });
    Object.keys(state.sel).forEach(function (id) { if (!exists[id]) delete state.sel[id]; });
    renderList();
  }
  function undo() {
    if (!state.history.length) return;
    state.telops = state.history.pop();
    clearSel();
    renderList();
  }

  function updateToolbar() {
    var ids = selIds();
    var n = ids.length;
    els.selCount.textContent = n ? n + '個選択' : '未選択';
    [els.prevBtn, els.nextBtn, els.splitBtn, els.delBtn].forEach(function (b) { b.disabled = !n || state.busy; });
    els.undoBtn.disabled = !state.history.length || state.busy;
    // 選択のあるテロップを強調
    Array.prototype.forEach.call(els.list.querySelectorAll('.telop'), function (card) {
      card.classList.toggle('has-sel', !!card.querySelector('.chip.sel'));
    });
  }

  function refreshSelClasses() {
    Array.prototype.forEach.call(els.list.querySelectorAll('.chip'), function (c) {
      c.classList.toggle('sel', !!state.sel[c.dataset.id]);
    });
    updateToolbar();
  }

  /* ドラッグ */
  var drag = null;
  function clearDropMarks() {
    Array.prototype.forEach.call(els.list.querySelectorAll('.drop-before,.drop-after,.drop-end'), function (e) {
      e.classList.remove('drop-before', 'drop-after', 'drop-end');
    });
  }

  function renderList() {
    var o = opts();
    var scroll = els.list.scrollTop;
    els.list.innerHTML = '';
    var removePunct = o.removePunct;

    state.telops.forEach(function (t, ti) {
      var card = document.createElement('div');
      card.className = 'telop';
      card.dataset.id = t.id;

      var sp = core.telopSpan(t);
      var startF = Math.round(sp.start / 1000 * o.fps);
      var len = core.telopLength(t.words);
      var head = document.createElement('div');
      head.className = 'telop-head';
      head.innerHTML = '<span class="num">' + (ti + 1) + '</span>' +
        '<span class="time">' + core.formatTime(startF, o.fps) + ' ・ ' + ((sp.end - sp.start) / 1000).toFixed(1) + '秒</span>' +
        '<span class="len' + (len > o.maxChars ? ' over' : '') + '">' + len + '/' + o.maxChars + '</span>';
      if (ti < state.telops.length - 1) {
        var merge = document.createElement('button');
        merge.className = 'merge';
        merge.title = '次のテロップと1つにする';
        merge.textContent = '⤓結合';
        merge.addEventListener('click', function () { apply(core.mergeWithNext(state.telops, t.id)); });
        head.appendChild(merge);
      }
      card.appendChild(head);

      var blocks = document.createElement('div');
      blocks.className = 'blocks';
      t.words.forEach(function (w) {
        var chip = document.createElement('span');
        chip.className = 'chip' + (state.sel[w.id] ? ' sel' : '') + (core.endsSentence(w) ? ' eos' : '');
        if (core.endsSentence(w)) chip.title = '文の終わり（句点）';
        chip.dataset.id = w.id;
        chip.dataset.telop = t.id;
        chip.draggable = true;
        chip.textContent = removePunct ? (w.text.replace(/[。、，．,.]/g, '') || w.text) : w.text;
        blocks.appendChild(chip);
      });
      // ブロックの無い所へのドロップ＝末尾に追加
      blocks.addEventListener('dragover', function (e) {
        if (!drag || e.target !== blocks) return;
        e.preventDefault();
        clearDropMarks();
        blocks.classList.add('drop-end');
      });
      blocks.addEventListener('drop', function (e) {
        if (!drag || e.target !== blocks) return;
        e.preventDefault();
        var ids = drag.ids;
        drag = null;
        clearDropMarks();
        apply(core.moveWords(state.telops, ids, { telopId: t.id }));
      });
      card.appendChild(blocks);

      var line = document.createElement('input');
      line.className = 'line';
      line.value = core.joinWords(t.words, removePunct);
      line.title = 'テロップの文章（ここを直すとブロックも分け直されます）';
      line.addEventListener('change', function () {
        apply(core.editTelopText(state.telops, t.id, line.value, els.removePunct.checked));
      });
      line.addEventListener('keydown', function (e) { if (e.key === 'Enter') line.blur(); e.stopPropagation(); });
      card.appendChild(line);

      els.list.appendChild(card);
    });

    els.listCount.textContent = state.telops.length + ' 件';
    els.listWrap.hidden = !state.segments;
    els.list.scrollTop = scroll;
    updateToolbar();
  }

  /* ブロックのクリック・ドラッグ（一覧にまとめて登録） */
  els.list.addEventListener('mousedown', function (e) {
    var chip = e.target.closest && e.target.closest('.chip');
    if (!chip || chip.isContentEditable) return;
    var id = chip.dataset.id;
    if (e.ctrlKey || e.metaKey) {
      if (state.sel[id]) delete state.sel[id]; else state.sel[id] = true;
      state.anchor = id;
    } else if (e.shiftKey && state.anchor) {
      state.sel = {};
      core.rangeIds(state.telops, state.anchor, id).forEach(function (x) { state.sel[x] = true; });
    } else if (!state.sel[id]) {
      selectOnly(id);
    } else {
      // 選択中のブロックを押した：ドラッグしなければ mouseup でそれだけ選択
      state.pendingOnly = id;
    }
    if (e.shiftKey) e.preventDefault();
    els.list.focus();
    refreshSelClasses();
  });
  els.list.addEventListener('mouseup', function (e) {
    var chip = e.target.closest && e.target.closest('.chip');
    if (chip && state.pendingOnly === chip.dataset.id && !(e.ctrlKey || e.metaKey || e.shiftKey)) {
      selectOnly(chip.dataset.id);
      refreshSelClasses();
    }
    state.pendingOnly = null;
  });
  // 一覧の空いている所を押して離したときだけ選択を外す（押した後に表示がずれても誤動作しないように）
  var downOnEmpty = false;
  els.list.addEventListener('mousedown', function (e) { downOnEmpty = !(e.target.closest && e.target.closest('.chip, input, button')); }, true);
  els.list.addEventListener('click', function (e) {
    var onEmpty = !(e.target.closest && e.target.closest('.chip, input, button'));
    if (downOnEmpty && onEmpty && !(e.ctrlKey || e.metaKey || e.shiftKey)) { clearSel(); refreshSelClasses(); }
    downOnEmpty = false;
  });

  els.list.addEventListener('dragstart', function (e) {
    var chip = e.target.closest && e.target.closest('.chip');
    if (!chip) return;
    state.pendingOnly = null;
    if (!state.sel[chip.dataset.id]) { selectOnly(chip.dataset.id); refreshSelClasses(); }
    drag = { ids: selIds() };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', drag.ids.join(','));
    Array.prototype.forEach.call(els.list.querySelectorAll('.chip.sel'), function (c) { c.classList.add('dragging'); });
  });
  els.list.addEventListener('dragend', function () {
    drag = null;
    clearDropMarks();
    Array.prototype.forEach.call(els.list.querySelectorAll('.dragging'), function (c) { c.classList.remove('dragging'); });
  });
  els.list.addEventListener('dragover', function (e) {
    var chip = e.target.closest && e.target.closest('.chip');
    if (!drag || !chip) return;
    e.preventDefault();
    var r = chip.getBoundingClientRect();
    var before = e.clientX < r.left + r.width / 2;
    clearDropMarks();
    chip.classList.add(before ? 'drop-before' : 'drop-after');
  });
  els.list.addEventListener('drop', function (e) {
    var chip = e.target.closest && e.target.closest('.chip');
    if (!drag || !chip) return;
    e.preventDefault();
    var r = chip.getBoundingClientRect();
    var before = e.clientX < r.left + r.width / 2;
    var ids = drag.ids;
    drag = null;
    clearDropMarks();
    var target = { telopId: chip.dataset.telop };
    if (before) {
      target.beforeWordId = chip.dataset.id;
    } else {
      var next = chip.nextElementSibling;
      while (next && state.sel[next.dataset.id]) next = next.nextElementSibling; // 動かすブロック自身は飛ばす
      if (next) target.beforeWordId = next.dataset.id;
    }
    apply(core.moveWords(state.telops, ids, target));
  });

  /* ダブルクリックで文字を直す */
  els.list.addEventListener('dblclick', function (e) {
    var chip = e.target.closest && e.target.closest('.chip');
    if (!chip) return;
    var id = chip.dataset.id;
    var pos = core.locate(state.telops, id);
    if (!pos) return;
    chip.textContent = state.telops[pos.t].words[pos.w].text;
    chip.draggable = false;
    chip.contentEditable = 'true';
    chip.focus();
    var range = document.createRange();
    range.selectNodeContents(chip);
    var s = window.getSelection(); s.removeAllRanges(); s.addRange(range);
    function done(commit) {
      chip.removeEventListener('blur', onBlur);
      chip.removeEventListener('keydown', onKey);
      if (commit) apply(core.editWord(state.telops, id, chip.textContent));
      else renderList();
    }
    function onBlur() { done(true); }
    function onKey(ev) {
      ev.stopPropagation();
      if (ev.key === 'Enter') { ev.preventDefault(); chip.blur(); }
      if (ev.key === 'Escape') { chip.removeEventListener('blur', onBlur); done(false); }
    }
    chip.addEventListener('blur', onBlur);
    chip.addEventListener('keydown', onKey);
  });

  /* ツールバーとキー操作 */
  function doPrev() { var ids = selIds(); if (ids.length) apply(core.moveToPrev(state.telops, ids)); }
  function doNext() { var ids = selIds(); if (ids.length) apply(core.moveToNext(state.telops, ids)); }
  function doSplit() { var ids = selIds(); if (ids.length) apply(core.splitOut(state.telops, ids)); }
  function doDelete() { var ids = selIds(); if (ids.length) { apply(core.deleteWords(state.telops, ids)); clearSel(); updateToolbar(); } }
  els.prevBtn.addEventListener('click', doPrev);
  els.nextBtn.addEventListener('click', doNext);
  els.splitBtn.addEventListener('click', doSplit);
  els.delBtn.addEventListener('click', doDelete);
  els.undoBtn.addEventListener('click', undo);
  document.addEventListener('keydown', function (e) {
    var tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || e.target.isContentEditable || els.listWrap.hidden) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
    else if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); doPrev(); }
    else if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); doNext(); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); doDelete(); }
    else if (e.key === 'Enter') { e.preventDefault(); doSplit(); }
    else if (e.key === 'Escape') { clearSel(); refreshSelClasses(); }
  });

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
        state.history = [];
        rebuildItems();
        state.history = [];
        updateToolbar();
        setProgress(null);
        var msg = state.telops.length + ' 件のテロップを作りました。文字を直してから「タイムラインに配置」を押してください。';
        if (state.skipped && state.skipped.length) msg += '\n読み込めなかったクリップ: ' + state.skipped.join(', ');
        setStatus(msg, 'done');
      })
      .catch(function (e) { setProgress(null); setStatus(e.message || String(e), 'error'); })
      .then(function () { setBusy(false); });
  }

  /* ---------- 調査用の情報 ---------- */
  var debugText = '';
  function showDebug(text) {
    debugText = text || '';
    var box = document.getElementById('debugBox');
    if (!box) {
      box = document.createElement('div');
      box.id = 'debugBox';
      box.className = 'debug-box';
      box.innerHTML = '<span>文字が正しく出ないときは、これを押して貼り付けて送ってください →</span><button class="secondary small">調査用の情報をコピー</button>';
      els.status.parentNode.insertBefore(box, els.status.nextSibling);
      box.querySelector('button').addEventListener('click', function () {
        var ta = document.createElement('textarea');
        ta.value = debugText;
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        document.body.removeChild(ta);
        box.querySelector('button').textContent = ok ? 'コピーしました' : 'コピーできませんでした';
        setTimeout(function () { box.querySelector('button').textContent = '調査用の情報をコピー'; }, 2000);
      });
    }
    box.hidden = !debugText;
  }

  /* ---------- 配置 ---------- */
  function chooseMogrt() {
    var r = window.cep && window.cep.fs && window.cep.fs.showOpenDialogEx(false, false, 'テロップのテンプレートを選択', '', ['mogrt']);
    if (r && r.data && r.data.length) { setMogrt(r.data[0]); saveSettings(); }
  }

  function applyMode() {
    document.body.classList.toggle('mode-caption', els.placeMode.value === 'caption');
    document.body.classList.toggle('mode-mogrt', els.placeMode.value === 'mogrt');
  }

  function runInsert() {
    if (els.placeMode.value === 'caption') return runInsertCaptions();
    if (!state.mogrt) { setStatus('先にテンプレート（.mogrt）を選んでください。', 'error'); return; }
    var items = core.toItems(state.telops, opts());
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
        if (d.unsupported) {
          setStatus('このテンプレートは Premiere で作られたテキストのため、パネルから文字を書き換えられません。\n' +
            '「配置のしかた」を「キャプション（おすすめ）」にして、もう一度「タイムラインに配置」を押してください。', 'error');
          showDebug(d.debug);
          return;
        }
        var msg = d.placed + ' 件のテロップを V' + ((parseInt(els.videoTrack.value, 10) || 0) + 1) + ' に配置しました。';
        if (d.noText) msg += '\n' + d.noText + ' 件は文字を入れる場所がテンプレートに見つかりませんでした。';
        if (d.notApplied) msg += '\n' + d.notApplied + ' 件は文字を書き換えられませんでした（テンプレートの文字のまま）。';
        setStatus(msg, (d.noText || d.notApplied) ? 'error' : 'done');
        showDebug(d.debug);
      })
      .catch(function (e) { setStatus(e.message, 'error'); })
      .then(function () { setProgress(null); setBusy(false); });
  }

  /** SRT を作って Premiere に読み込み、キャプショントラックにする */
  function runInsertCaptions() {
    var items = core.toItems(state.telops, opts());
    if (!items.length || !state.info) { setStatus('配置するテロップがありません。', 'error'); return; }
    saveSettings();
    setBusy(true);
    setProgress(0.5);
    setStatus(items.length + ' 件をキャプションとして配置しています…');
    var fs = (window.cep_node ? window.cep_node.require : require)('fs');
    var path = (window.cep_node ? window.cep_node.require : require)('path');
    var dir = path.join(engine.baseDir(), 'captions');
    var file;
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      var stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      var safe = String(state.info.seqName || 'telop').replace(/[\\/:*?"<>|]/g, '_');
      file = path.join(dir, safe + '_テロップ_' + stamp + '.srt');
      fs.writeFileSync(file, '\ufeff' + core.toSrt(items, state.info.fps), 'utf8');
    } catch (e) {
      setStatus('字幕ファイルを作れませんでした: ' + e.message, 'error'); setProgress(null); setBusy(false); return;
    }
    evalHost('telop_insertCaptions(' + JSON.stringify(file.replace(/\\/g, '/')) + ')')
      .then(function (d) {
        setStatus(items.length + ' 件のテロップをキャプショントラックに配置しました。\n' +
          '見た目を整えるには：キャプションを1つ選び、「エッセンシャルグラフィックス」でフォント・色・境界線を設定 →' +
          '「トラックスタイル」で「スタイルを作成」すると、全部のテロップに同じ見た目が付きます。' +
          (d.note ? '\n' + d.note : ''), 'done');
        showDebug('');
      })
      .catch(function (e) { setStatus(e.message, 'error'); })
      .then(function () { setProgress(null); setBusy(false); });
  }

  function exportSrt() {
    if (!state.telops.length || !state.info) return;
    var r = window.cep && window.cep.fs && window.cep.fs.showSaveDialogEx('SRT を保存', '', ['srt'], (state.info.seqName || 'telop') + '.srt');
    if (!r || !r.data) return;
    var file = /\.srt$/i.test(r.data) ? r.data : r.data + '.srt';
    var fs = (window.cep_node ? window.cep_node.require : require)('fs');
    fs.writeFileSync(file, '﻿' + core.toSrt(core.toItems(state.telops, opts()), state.info.fps), 'utf8');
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
  els.placeMode.addEventListener('change', function () { applyMode(); saveSettings(); });
  applyMode();
  [els.maxChars, els.removePunct, els.audioTrack, els.videoTrack].forEach(function (el) {
    el.addEventListener('change', saveSettings);
  });
  els.maxChars.addEventListener('change', renderList);
  els.removePunct.addEventListener('change', renderList);
  try {
    window.PanelUpdater.reloadHostScript(extensionRoot());
    window.PanelUpdater.init({
      panelDir: 'telop', zipName: 'Telop.zip', zipFolder: 'Telop',
      extensionRoot: extensionRoot(), mount: document.getElementById('setupCard'), versionEl: $('versionLabel')
    });
  } catch (e) { /* 更新確認ができなくてもパネルは使える */ }
  refreshEngine();
  refresh().then(function () { setStatus('準備できました。'); }).catch(function () {});
})();
