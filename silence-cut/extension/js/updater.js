/*
 * updater.js — パネルの自動アップデート（無音カット・テロップ共通）
 *   起動時に GitHub 上の version.json を確認し、新しければお知らせを出す。
 *   「アップデート」を押すと ZIP をダウンロードして、インストール済みのフォルダに上書きし、パネルを再読み込みする。
 *   ※ このファイルは shared/ が元。scripts/build.sh で各パネルにコピーされる。
 */
(function (root) {
  'use strict';

  var REPO_RAW = 'https://raw.githubusercontent.com/kanato0817/cut-app/claude/video-editing-cut-app-m5jzqn/';
  var USER_AGENT = 'cutapp-panel-updater';

  var nodeRequire = (typeof window !== 'undefined' && window.cep_node && window.cep_node.require)
    ? window.cep_node.require
    : (typeof require !== 'undefined' ? require : null);

  /** "1.2.10" > "1.2.9" のように比べる */
  function compareVersions(a, b) {
    var x = String(a).split('.'), y = String(b).split('.');
    for (var i = 0; i < Math.max(x.length, y.length); i++) {
      var d = (parseInt(x[i], 10) || 0) - (parseInt(y[i], 10) || 0);
      if (d) return d > 0 ? 1 : -1;
    }
    return 0;
  }

  function get(url, asBuffer, redirects) {
    var https = nodeRequire('https');
    redirects = redirects || 0;
    return new Promise(function (resolve, reject) {
      var req = https.get(url, { headers: { 'User-Agent': USER_AGENT, 'Cache-Control': 'no-cache' } }, function (res) {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
          res.resume();
          get(new URL(res.headers.location, url).toString(), asBuffer, redirects + 1).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error('サーバーに接続できませんでした (' + res.statusCode + ')'));
          return;
        }
        var chunks = [];
        res.on('data', function (d) { chunks.push(d); });
        res.on('end', function () {
          var buf = Buffer.concat(chunks);
          resolve(asBuffer ? buf : buf.toString('utf8'));
        });
        res.on('error', reject);
      });
      req.setTimeout(30000, function () { req.destroy(new Error('タイムアウトしました')); });
      req.on('error', reject);
    });
  }

  function copyDir(src, dest) {
    var fs = nodeRequire('fs'), path = nodeRequire('path');
    if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
    fs.readdirSync(src, { withFileTypes: true }).forEach(function (e) {
      var s = path.join(src, e.name), d = path.join(dest, e.name);
      if (e.isDirectory()) copyDir(s, d);
      else fs.copyFileSync(s, d);
    });
  }

  function expandZip(zip, dest) {
    var cp = nodeRequire('child_process');
    return new Promise(function (resolve, reject) {
      if (process.platform !== 'win32') { // 開発・テスト用
        var u = cp.spawn('unzip', ['-q', '-o', zip, '-d', dest]);
        u.on('error', reject);
        u.on('close', function (code) { code === 0 ? resolve() : reject(new Error('unzip ' + code)); });
        return;
      }
      var ps = "Expand-Archive -LiteralPath '" + zip.replace(/'/g, "''") + "' -DestinationPath '" +
        dest.replace(/'/g, "''") + "' -Force";
      var p = cp.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
      var err = '';
      p.stderr.on('data', function (d) { err += d; });
      p.on('error', reject);
      p.on('close', function (code) { code === 0 ? resolve() : reject(new Error('展開に失敗しました: ' + err)); });
    });
  }

  /**
   * @param {object} cfg
   *   panelDir    : リポジトリ内のフォルダ名（'telop' / 'silence-cut'）
   *   zipName     : downloads/ の ZIP 名（'Telop.zip'）
   *   zipFolder   : ZIP の中のフォルダ名（'Telop'）
   *   extensionRoot: インストール先のフォルダ
   *   mount       : お知らせを入れる要素
   *   versionEl   : バージョン表示の要素（クリックで確認）
   */
  function init(cfg) {
    var fs = nodeRequire('fs'), path = nodeRequire('path'), os = nodeRequire('os');
    var current = '0.0.0';
    try {
      current = JSON.parse(fs.readFileSync(path.join(cfg.extensionRoot, 'version.json'), 'utf8')).version;
    } catch (e) { /* 開発中など */ }
    if (cfg.versionEl) cfg.versionEl.textContent = 'v' + current;

    var banner = document.createElement('div');
    banner.className = 'update-banner';
    banner.hidden = true;
    var msg = document.createElement('span');
    var btn = document.createElement('button');
    btn.textContent = 'アップデート';
    banner.appendChild(msg);
    banner.appendChild(btn);
    cfg.mount.parentNode.insertBefore(banner, cfg.mount);

    var latest = null;

    function show(text, withButton, kind) {
      banner.hidden = false;
      banner.className = 'update-banner' + (kind ? ' ' + kind : '');
      msg.textContent = text;
      btn.hidden = !withButton;
    }

    function check(manual) {
      if (manual) show('更新を確認しています…', false);
      return get(REPO_RAW + cfg.panelDir + '/extension/version.json?t=' + Date.now())
        .then(function (text) {
          var remote = JSON.parse(text);
          if (compareVersions(remote.version, current) > 0) {
            latest = remote;
            show('新しいバージョン v' + remote.version + ' があります' + (remote.note ? '：' + remote.note : ''), true);
          } else if (manual) {
            show('最新版です（v' + current + '）', false, 'ok');
            setTimeout(function () { banner.hidden = true; }, 3000);
          }
        })
        .catch(function (e) {
          if (manual) show('更新を確認できませんでした：' + e.message, false, 'ng');
        });
    }

    function update() {
      btn.disabled = true;
      show('ダウンロードしています…', false);
      var tmp = path.join(os.tmpdir(), 'cutapp-update-' + Date.now());
      var zip = path.join(tmp, cfg.zipName);
      fs.mkdirSync(tmp, { recursive: true });
      get(REPO_RAW + 'downloads/' + cfg.zipName + '?t=' + Date.now(), true)
        .then(function (buf) {
          fs.writeFileSync(zip, buf);
          show('入れ替えています…', false);
          return expandZip(zip, tmp);
        })
        .then(function () {
          var src = path.join(tmp, cfg.zipFolder, 'extension');
          if (!fs.existsSync(path.join(src, 'CSXS', 'manifest.xml'))) throw new Error('ZIP の中身が正しくありません。');
          var oldManifest = '';
          try { oldManifest = fs.readFileSync(path.join(cfg.extensionRoot, 'CSXS', 'manifest.xml'), 'utf8'); } catch (e) { /* ignore */ }
          var newManifest = fs.readFileSync(path.join(src, 'CSXS', 'manifest.xml'), 'utf8');
          copyDir(src, cfg.extensionRoot);
          if (oldManifest && oldManifest !== newManifest) {
            show('アップデートしました。今回は Premiere Pro の再起動が必要です。', false, 'ok');
          } else {
            show('アップデートしました。再読み込みします…', false, 'ok');
            setTimeout(function () { location.reload(); }, 800);
          }
        })
        .catch(function (e) {
          btn.disabled = false;
          show('アップデートに失敗しました：' + e.message, true, 'ng');
        });
    }

    btn.addEventListener('click', update);
    if (cfg.versionEl) {
      cfg.versionEl.title = 'クリックで更新を確認';
      cfg.versionEl.addEventListener('click', function () { check(true); });
    }
    check(false);
    return { check: check, current: current };
  }

  /** パネルを開いたとき（再読み込み時も）に host.jsx を読み込み直す */
  function reloadHostScript(extensionRoot) {
    if (!window.__adobe_cep__ || !extensionRoot) return;
    var p = (extensionRoot + '/jsx/host.jsx').replace(/\\/g, '/');
    window.__adobe_cep__.evalScript('$.evalFile(' + JSON.stringify(p) + ')', function () {});
  }

  var api = { init: init, compareVersions: compareVersions, reloadHostScript: reloadHostScript };
  root.PanelUpdater = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
