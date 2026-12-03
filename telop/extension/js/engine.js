/*
 * engine.js — 音声の書き出しと文字起こし（Node.js 側の処理）
 *   - whisper.cpp（whisper-cli.exe）とモデルのセットアップ（初回のみ自動ダウンロード）
 *   - タイムライン上のクリップを並べた 16kHz モノラル WAV を作る（ffmpeg）
 *   - whisper-cli で文字起こしして JSON を返す
 * 置き場所: %APPDATA%\cutapp-telop\
 */
(function (root) {
  'use strict';

  var nodeRequire = (typeof window !== 'undefined' && window.cep_node && window.cep_node.require)
    ? window.cep_node.require
    : (typeof require !== 'undefined' ? require : null);
  var fs = nodeRequire('fs');
  var path = nodeRequire('path');
  var os = nodeRequire('os');
  var cp = nodeRequire('child_process');

  var SAMPLE_RATE = 16000;
  var MODEL_FILE = 'ggml-large-v3-turbo-q5_0.bin';
  var MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/' + MODEL_FILE;
  var RELEASES_API = 'https://api.github.com/repos/ggml-org/whisper.cpp/releases?per_page=20';
  // API が使えないときや、最近のリリースに Windows 版が無いとき用（Windows 版があることを確認済み）
  var FALLBACK_ZIPS = ['v1.9.0', 'v1.8.2', 'v1.7.6'].map(function (v) {
    return { name: 'whisper-bin-x64.zip', browser_download_url: 'https://github.com/ggml-org/whisper.cpp/releases/download/' + v + '/whisper-bin-x64.zip', tag: v };
  });
  var USER_AGENT = 'telop-panel';
  var IS_WIN = process.platform === 'win32';

  function baseDir() {
    var appData = process.env.APPDATA || path.join(os.homedir(), '.config');
    return path.join(appData, 'cutapp-telop');
  }
  function whisperDir() { return path.join(baseDir(), 'whisper'); }
  function modelDir() { return path.join(baseDir(), 'models'); }

  function mkdirp(p) { if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true }); }

  /** フォルダの中からファイルを探す（深さ制限つき） */
  function findFile(dir, test, depth) {
    if (depth == null) depth = 4;
    if (!fs.existsSync(dir)) return null;
    var entries = fs.readdirSync(dir, { withFileTypes: true });
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (e.isFile() && test(e.name)) return path.join(dir, e.name);
    }
    if (depth <= 0) return null;
    for (var j = 0; j < entries.length; j++) {
      if (entries[j].isDirectory()) {
        var r = findFile(path.join(dir, entries[j].name), test, depth - 1);
        if (r) return r;
      }
    }
    return null;
  }

  function findWhisper() {
    return findFile(whisperDir(), function (n) {
      return /^whisper-cli(\.exe)?$/i.test(n);
    }) || findFile(whisperDir(), function (n) { return /^main(\.exe)?$/i.test(n); });
  }
  function findModel() {
    return findFile(modelDir(), function (n) { return /^ggml-.*\.bin$/i.test(n); }, 1);
  }

  function status() {
    return { whisper: findWhisper(), model: findModel(), dir: baseDir() };
  }

  /* ---------- ffmpeg ---------- */
  function findFfmpeg(extensionRoot) {
    var exe = IS_WIN ? 'ffmpeg.exe' : 'ffmpeg';
    var c = [];
    if (extensionRoot) c.push(path.join(extensionRoot, 'bin', exe));
    if (IS_WIN && process.env.LOCALAPPDATA) c.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', exe));
    if (IS_WIN) c.push('C:\\ffmpeg\\bin\\ffmpeg.exe');
    for (var i = 0; i < c.length; i++) if (fs.existsSync(c[i])) return c[i];
    return exe;
  }

  function enoent(e, what) {
    if (e && e.code === 'ENOENT') return new Error(what + ' が見つかりません。README の手順を確認してください。');
    return e;
  }

  /* ---------- ダウンロード ---------- */
  function httpGet(url, onResponse, redirects) {
    var https = nodeRequire('https');
    redirects = redirects || 0;
    return new Promise(function (resolve, reject) {
      var req = https.get(url, { headers: { 'User-Agent': USER_AGENT, 'Accept': '*/*' } }, function (res) {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 10) {
          res.resume();
          var next = new URL(res.headers.location, url).toString();
          httpGet(next, onResponse, redirects + 1).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error('ダウンロードに失敗しました (' + res.statusCode + '): ' + url));
          return;
        }
        onResponse(res, resolve, reject);
      });
      req.on('error', reject);
    });
  }

  function downloadJson(url) {
    return httpGet(url, function (res, resolve, reject) {
      var chunks = [];
      res.on('data', function (d) { chunks.push(d); });
      res.on('end', function () {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
      });
      res.on('error', reject);
    });
  }

  function downloadFile(url, dest, onProgress) {
    var tmp = dest + '.part';
    return httpGet(url, function (res, resolve, reject) {
      var total = parseInt(res.headers['content-length'], 10) || 0;
      var got = 0;
      var out = fs.createWriteStream(tmp);
      res.on('data', function (d) {
        got += d.length;
        if (onProgress && total) onProgress(got / total);
      });
      res.pipe(out);
      out.on('finish', function () {
        out.close(function () {
          try { fs.renameSync(tmp, dest); resolve(dest); } catch (e) { reject(e); }
        });
      });
      res.on('error', reject);
      out.on('error', reject);
    });
  }

  /** リリースから Windows 用（CPU 版）の zip を選ぶ */
  function pickWindowsAsset(assets) {
    var zips = (assets || []).filter(function (a) { return /\.zip$/i.test(a.name) && /x64/i.test(a.name); });
    function score(n) {
      n = n.toLowerCase();
      var s = 0;
      if (/cuda|cublas|vulkan|sycl|openvino|arm|xcframework|jar/.test(n)) s -= 100;
      if (/^whisper-bin-x64\.zip$/.test(n)) s += 50;
      if (/bin/.test(n)) s += 10;
      if (/win/.test(n)) s += 5;
      if (/blas/.test(n)) s += 2;
      return s;
    }
    zips.sort(function (a, b) { return score(b.name) - score(a.name); });
    return zips.length && score(zips[0].name) > -50 ? zips[0] : null;
  }

  /** リリース一覧から、Windows 版がある新しい順に候補を並べる */
  function candidateAssets(releases) {
    var out = [];
    (releases || []).forEach(function (rel) {
      if (rel.draft || rel.prerelease) return;
      var a = pickWindowsAsset(rel.assets);
      if (a) out.push({ name: a.name, browser_download_url: a.browser_download_url, tag: rel.tag_name });
    });
    return out;
  }

  /** 候補を順に試し、ダウンロードして展開できたら終わり */
  function tryDownloadWhisper(cands, report) {
    var seen = {};
    cands = cands.filter(function (c) { if (seen[c.browser_download_url]) return false; seen[c.browser_download_url] = true; return true; });
    var i = 0, lastErr = null;
    function next() {
      if (i >= cands.length) {
        return Promise.reject(new Error('文字起こしソフト（whisper.cpp）をダウンロードできませんでした。' + (lastErr ? '\n' + lastErr.message : '')));
      }
      var c = cands[i++];
      var zip = path.join(whisperDir(), c.name);
      return downloadFile(c.browser_download_url, zip, function (r) {
        report('文字起こしソフト ' + (c.tag || '') + ' をダウンロード中… ' + Math.round(r * 100) + '%', r * 0.1);
      }).then(function () {
        report('展開しています…', 0.1);
        return expandZip(zip, whisperDir());
      }).then(function () {
        try { fs.unlinkSync(zip); } catch (e) { /* ignore */ }
        if (!findWhisper()) throw new Error('展開した中に whisper-cli.exe がありませんでした。');
      }).catch(function (e) {
        lastErr = e;
        try { fs.unlinkSync(zip); } catch (e2) { /* ignore */ }
        return next();
      });
    }
    return next();
  }

  function expandZip(zip, dest) {
    return new Promise(function (resolve, reject) {
      var ps = "Expand-Archive -LiteralPath '" + zip.replace(/'/g, "''") + "' -DestinationPath '" +
        dest.replace(/'/g, "''") + "' -Force";
      var p = cp.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
      var err = '';
      p.stderr.on('data', function (d) { err += d; });
      p.on('error', reject);
      p.on('close', function (code) { code === 0 ? resolve() : reject(new Error('zip の展開に失敗しました: ' + err)); });
    });
  }

  /**
   * 初回セットアップ：whisper-cli とモデルをダウンロードする
   * @param {(msg:string, ratio:number)=>void} report
   */
  function setup(report) {
    if (!IS_WIN) return Promise.reject(new Error('自動セットアップは Windows 用です。'));
    mkdirp(whisperDir());
    mkdirp(modelDir());
    var chain = Promise.resolve();
    if (!findWhisper()) {
      chain = chain.then(function () {
        report('文字起こしソフトを探しています…', 0);
        return downloadJson(RELEASES_API).then(candidateAssets, function () { return []; });
      }).then(function (cands) {
        return tryDownloadWhisper(cands.concat(FALLBACK_ZIPS), report);
      });
    }
    if (!findModel()) {
      chain = chain.then(function () {
        return downloadFile(MODEL_URL, path.join(modelDir(), MODEL_FILE), function (r) {
          report('モデルをダウンロード中… ' + Math.round(r * 100) + '%（約550MB）', 0.1 + r * 0.9);
        });
      });
    }
    return chain.then(function () { report('セットアップ完了', 1); return status(); });
  }

  /* ---------- 音声の書き出し ---------- */

  /** 1つのファイルの音声を 16kHz モノラル 16bit の PCM で読み込む */
  function decodePcm(ffmpeg, file) {
    return new Promise(function (resolve, reject) {
      var p;
      try {
        p = cp.spawn(ffmpeg, ['-hide_banner', '-nostats', '-loglevel', 'error', '-i', file,
          '-map', '0:a:0', '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', '-'], { windowsHide: true });
      } catch (e) { reject(enoent(e, 'ffmpeg')); return; }
      var chunks = [], err = '';
      p.stdout.on('data', function (d) { chunks.push(d); });
      p.stderr.on('data', function (d) { err += d; });
      p.on('error', function (e) { reject(enoent(e, 'ffmpeg')); });
      p.on('close', function (code) {
        if (code !== 0) reject(new Error('音声の読み込みに失敗しました: ' + path.basename(file) + ' ' + err.slice(-200)));
        else resolve(Buffer.concat(chunks));
      });
    });
  }

  function wavHeader(dataBytes) {
    var h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + dataBytes, 4); h.write('WAVE', 8);
    h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
    h.writeUInt32LE(SAMPLE_RATE, 24); h.writeUInt32LE(SAMPLE_RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
    h.write('data', 36); h.writeUInt32LE(dataBytes, 40);
    return h;
  }

  /**
   * タイムラインと同じ並びの WAV を作る（クリップの無い所は無音）。
   * これで文字起こしの時刻がそのままシーケンス上の時刻になる。
   * @param {{path:string,startSec:number,inSec:number,durSec:number}[]} clips
   */
  function renderTimelineWav(ffmpeg, clips, outFile, report) {
    var endSec = clips.reduce(function (m, c) { return Math.max(m, c.startSec + c.durSec); }, 0);
    var total = Math.ceil(endSec * SAMPLE_RATE);
    var buf = Buffer.alloc(total * 2);
    var files = [];
    clips.forEach(function (c) { if (files.indexOf(c.path) < 0) files.push(c.path); });

    var i = 0;
    function next() {
      if (i >= files.length) return Promise.resolve();
      var file = files[i];
      report && report('音声を読み込み中… (' + (i + 1) + '/' + files.length + ')', i / files.length);
      return decodePcm(ffmpeg, file).then(function (pcm) {
        clips.forEach(function (c) {
          if (c.path !== file) return;
          var src = Math.round(c.inSec * SAMPLE_RATE) * 2;
          var dst = Math.round(c.startSec * SAMPLE_RATE) * 2;
          var len = Math.round(c.durSec * SAMPLE_RATE) * 2;
          len = Math.min(len, pcm.length - src, buf.length - dst);
          if (len > 0 && src >= 0) pcm.copy(buf, dst, src, src + len);
        });
        i++;
        return next();
      });
    }
    return next().then(function () {
      mkdirp(path.dirname(outFile));
      fs.writeFileSync(outFile, Buffer.concat([wavHeader(buf.length), buf]));
      return outFile;
    });
  }

  /* ---------- 文字起こし ---------- */

  /**
   * @returns {Promise<object>} whisper.cpp の JSON
   */
  function transcribe(wavFile, opts, report) {
    var st = status();
    if (!st.whisper || !st.model) return Promise.reject(new Error('先にセットアップを行ってください。'));
    var outBase = wavFile.replace(/\.wav$/i, '');
    var threads = Math.max(1, Math.min(8, (os.cpus() || []).length - 1));
    var args = ['-m', st.model, '-f', wavFile, '-l', opts.language || 'ja', '-t', String(threads),
      '-oj', '-of', outBase, '-pp', '-np'];
    if (opts.prompt) args.push('--prompt', opts.prompt);
    return new Promise(function (resolve, reject) {
      var p;
      try {
        p = cp.spawn(st.whisper, args, { windowsHide: true, cwd: path.dirname(st.whisper) });
      } catch (e) { reject(enoent(e, 'whisper-cli')); return; }
      var err = '';
      function onData(d) {
        var s = d.toString();
        err += s;
        if (err.length > 20000) err = err.slice(-10000);
        var m = s.match(/progress\s*=\s*(\d+)%/g);
        if (m && report) {
          var pct = parseInt(m[m.length - 1].replace(/\D/g, ''), 10);
          report('文字起こし中… ' + pct + '%', pct / 100);
        }
      }
      p.stderr.on('data', onData);
      p.stdout.on('data', onData);
      p.on('error', function (e) { reject(enoent(e, 'whisper-cli')); });
      p.on('close', function (code) {
        var jsonFile = outBase + '.json';
        if (code !== 0 || !fs.existsSync(jsonFile)) {
          reject(new Error('文字起こしに失敗しました: ' + err.split(/\r?\n/).filter(Boolean).slice(-3).join(' / ')));
          return;
        }
        try {
          var text = fs.readFileSync(jsonFile, 'utf8');
          resolve(JSON.parse(text));
        } catch (e) { reject(e); }
      });
    });
  }

  function tempDir() { return path.join(os.tmpdir(), 'cutapp-telop'); }

  function openFolder(p) {
    mkdirp(p);
    cp.spawn(IS_WIN ? 'explorer.exe' : 'xdg-open', [p], { detached: true, stdio: 'ignore' }).unref();
  }

  var api = {
    status: status, setup: setup, findFfmpeg: findFfmpeg, renderTimelineWav: renderTimelineWav,
    transcribe: transcribe, tempDir: tempDir, openFolder: openFolder, pickWindowsAsset: pickWindowsAsset,
    candidateAssets: candidateAssets, FALLBACK_ZIPS: FALLBACK_ZIPS,
    baseDir: baseDir, modelDir: modelDir, whisperDir: whisperDir, SAMPLE_RATE: SAMPLE_RATE
  };
  root.TelopEngine = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
