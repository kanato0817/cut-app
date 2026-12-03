/*
 * main.js — パネルの画面操作
 *   1. Premiere からシーケンスとクリップの情報を取る (host.jsx)
 *   2. ffmpeg で各クリップの無音を検出 (analyzer.js)
 *   3. カット範囲を計算 (core.js)
 *   4. Premiere で全トラックをカットして無音部分をリップル削除 (host.jsx)
 */
(function () {
  'use strict';

  var core = window.CutCore;
  var analyzer = window.CutAnalyzer;
  var STORAGE_KEY = 'cutapp.settings.v1';

  var $ = function (id) { return document.getElementById(id); };
  var els = {
    seqName: $('seqName'), trackSelect: $('trackSelect'), refreshBtn: $('refreshBtn'),
    noiseDb: $('noiseDb'), minSilence: $('minSilence'), prePad: $('prePad'), postPad: $('postPad'), backup: $('backup'),
    runBtn: $('runBtn'), progress: $('progress'), progressBar: $('progressBar'), status: $('status')
  };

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
    var p = decodeURI(window.__adobe_cep__.getSystemPath('extension'));
    return p.replace(/^file:\/\/\/?/, '');
  }

  /* ---------- 設定の保存 ---------- */
  function loadSettings() {
    try {
      var s = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      if (s.noiseDb != null) els.noiseDb.value = s.noiseDb;
      if (s.minSilence != null) els.minSilence.value = s.minSilence;
      if (s.prePad != null) els.prePad.value = s.prePad;
      if (s.postPad != null) els.postPad.value = s.postPad;
      if (s.backup != null) els.backup.checked = s.backup;
    } catch (e) { /* ignore */ }
  }
  function saveSettings() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      noiseDb: els.noiseDb.value, minSilence: els.minSilence.value, prePad: els.prePad.value,
      postPad: els.postPad.value, backup: els.backup.checked
    }));
  }

  /* ---------- 表示 ---------- */
  function setStatus(text, kind) {
    els.status.textContent = text;
    els.status.className = 'status' + (kind ? ' ' + kind : '');
  }
  function setProgress(ratio) {
    if (ratio == null) { els.progress.hidden = true; return; }
    els.progress.hidden = false;
    els.progressBar.style.width = Math.round(ratio * 100) + '%';
  }
  function setBusy(busy) {
    els.runBtn.disabled = busy;
    els.refreshBtn.disabled = busy;
  }

  var info = null;

  function refresh() {
    return evalHost('cutapp_getInfo()').then(function (data) {
      info = data;
      els.seqName.textContent = data.seqName;
      els.seqName.title = data.seqName;
      var prev = els.trackSelect.value;
      els.trackSelect.innerHTML = '';
      data.audioTracks.forEach(function (t) {
        var o = document.createElement('option');
        o.value = t.index;
        o.textContent = 'A' + (t.index + 1) + (t.name && t.name !== 'A' + (t.index + 1) ? '（' + t.name + '）' : '') +
          ' ・ ' + t.clipCount + 'クリップ';
        els.trackSelect.appendChild(o);
      });
      if (prev && els.trackSelect.querySelector('option[value="' + prev + '"]')) els.trackSelect.value = prev;
      setStatus('準備できました。', '');
    }).catch(function (e) {
      info = null;
      els.seqName.textContent = '—';
      els.trackSelect.innerHTML = '';
      setStatus(e.message, 'error');
    });
  }

  function readNumber(el, min, name, max) {
    var v = parseFloat(el.value);
    if (!isFinite(v) || v < min || (max != null && v > max)) {
      throw new Error(name + 'は ' + min + (max != null ? ' 〜 ' + max : ' 以上') + ' の数値にしてください。');
    }
    return v;
  }

  /* ---------- 実行 ---------- */
  function run() {
    var opts;
    try {
      opts = {
        noiseDb: readNumber(els.noiseDb, -80, '無音とみなす音量', -10),
        minSilenceSec: readNumber(els.minSilence, 0.1, '最短無音時間'),
        preFrames: Math.floor(readNumber(els.prePad, 0, '前のクリップの余白')),
        postFrames: Math.floor(readNumber(els.postPad, 0, '後ろのクリップの余白'))
      };
    } catch (e) { setStatus(e.message, 'error'); return; }
    saveSettings();

    setBusy(true);
    setProgress(0);
    var ffmpeg = analyzer.findFfmpeg(extensionRoot());

    refresh()
      .then(function () {
        if (!info) throw new Error('シーケンスを読み込めませんでした。');
        opts.fps = info.fps;
        var trackIndex = parseInt(els.trackSelect.value, 10) || 0;
        return evalHost('cutapp_getClips(' + trackIndex + ')');
      })
      .then(function (data) {
        if (!data.clips.length) throw new Error('選んだトラックに解析できるクリップがありません。');
        var results = [];
        var i = 0;
        // 1クリップずつ順番に解析（ffmpeg を同時に大量起動しない）
        function next() {
          if (i >= data.clips.length) return Promise.resolve(results);
          var c = data.clips[i];
          setStatus('音声を解析中… (' + (i + 1) + '/' + data.clips.length + ')\n' + c.name, '');
          return analyzer.detectSilence(ffmpeg, c.path, c.inSec, c.durSec, opts.minSilenceSec, opts.noiseDb)
            .then(function (silences) {
              results.push({ startFrame: c.startFrame, endFrame: c.endFrame, silences: silences });
              i++;
              setProgress(i / data.clips.length * 0.8);
              return next();
            });
        }
        return next().then(function (r) { return { clips: r, skipped: data.skipped }; });
      })
      .then(function (res) {
        var regions = core.buildCutRegions(res.clips, opts);
        if (!regions.length) {
          setProgress(null);
          setStatus('カットする無音は見つかりませんでした。', 'done');
          return null;
        }
        var total = regions.reduce(function (s, r) { return s + (r.end - r.start); }, 0);
        setStatus(regions.length + ' か所をカットしています…', '');
        setProgress(0.9);
        var payload = JSON.stringify({
          regions: regions.map(function (r) { return [r.start, r.end]; }),
          backup: els.backup.checked
        });
        return evalHost('cutapp_applyCuts(' + JSON.stringify(payload) + ')').then(function () {
          setProgress(1);
          var msg = '完了：' + regions.length + ' か所、合計 ' + core.formatFrames(total, opts.fps) + ' の無音をカットしました。';
          if (els.backup.checked) msg += '\n元のシーケンスはプロジェクトに複製して残してあります。';
          if (res.skipped.length) msg += '\n解析できなかったクリップ: ' + res.skipped.join(', ');
          setStatus(msg, 'done');
        });
      })
      .catch(function (e) {
        setProgress(null);
        setStatus(e.message || String(e), 'error');
      })
      .then(function () { setBusy(false); });
  }

  /* ---------- 初期化 ---------- */
  loadSettings();
  [els.noiseDb, els.minSilence, els.prePad, els.postPad, els.backup].forEach(function (el) {
    el.addEventListener('change', saveSettings);
  });
  els.refreshBtn.addEventListener('click', refresh);
  els.runBtn.addEventListener('click', run);
  try {
    window.PanelUpdater.reloadHostScript(extensionRoot());
    window.PanelUpdater.init({
      panelDir: 'silence-cut', zipName: 'SilenceCut.zip', zipFolder: 'SilenceCut',
      extensionRoot: extensionRoot(), mount: document.querySelector('.card'), versionEl: $('versionLabel')
    });
  } catch (e) { /* 更新確認ができなくてもパネルは使える */ }
  refresh();
})();
