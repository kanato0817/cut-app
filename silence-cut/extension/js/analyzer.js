/*
 * analyzer.js — ffmpeg を使って音声の無音区間を検出する（Node.js 側の処理）
 * CEP パネルでは Node.js が有効（manifest の --enable-nodejs / --mixed-context）。
 */
(function (root) {
  'use strict';

  var nodeRequire = (typeof window !== 'undefined' && window.cep_node && window.cep_node.require)
    ? window.cep_node.require
    : (typeof require !== 'undefined' ? require : null);

  var NOISE_DB_DEFAULT = -40; // この音量(dB)未満を無音とみなす

  /**
   * 使える ffmpeg を探す。
   * 1) 拡張機能フォルダの bin/ffmpeg.exe
   * 2) winget で入れた場合のリンク先
   * 3) PATH 上の ffmpeg
   */
  function findFfmpeg(extensionRoot) {
    var fs = nodeRequire('fs');
    var path = nodeRequire('path');
    var isWin = process.platform === 'win32';
    var exe = isWin ? 'ffmpeg.exe' : 'ffmpeg';
    var candidates = [];
    if (extensionRoot) candidates.push(path.join(extensionRoot, 'bin', exe));
    if (isWin && process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', exe));
    }
    if (isWin) {
      candidates.push('C:\\ffmpeg\\bin\\ffmpeg.exe');
      if (process.env.ProgramFiles) candidates.push(path.join(process.env.ProgramFiles, 'ffmpeg', 'bin', exe));
    }
    for (var i = 0; i < candidates.length; i++) {
      try { if (fs.existsSync(candidates[i])) return candidates[i]; } catch (e) { /* ignore */ }
    }
    return exe; // PATH に任せる
  }

  /**
   * 1つのクリップ（ファイルの一部）の無音区間を検出する。
   * @returns {Promise<{start:number,end:number}[]>} 解析開始位置からの相対秒
   */
  function detectSilence(ffmpegPath, filePath, inSec, durSec, minSilenceSec, noiseDb) {
    var spawn = nodeRequire('child_process').spawn;
    var core = root.CutCore || nodeRequire('./core.js');
    var db = (typeof noiseDb === 'number') ? noiseDb : NOISE_DB_DEFAULT;
    var args = [
      '-hide_banner', '-nostats',
      '-ss', String(Math.max(0, inSec)),
      '-t', String(durSec),
      '-i', filePath,
      '-map', '0:a:0', '-vn', '-sn', '-dn',
      '-af', 'silencedetect=noise=' + db + 'dB:d=' + Math.max(0.01, minSilenceSec),
      '-f', 'null', '-'
    ];
    return new Promise(function (resolve, reject) {
      var proc;
      try {
        proc = spawn(ffmpegPath, args, { windowsHide: true });
      } catch (e) {
        reject(e);
        return;
      }
      var err = '';
      proc.stderr.on('data', function (d) { err += d.toString(); });
      proc.on('error', function (e) {
        if (e && e.code === 'ENOENT') {
          reject(new Error('ffmpeg が見つかりません。README の「ffmpeg の準備」を確認してください。'));
        } else {
          reject(e);
        }
      });
      proc.on('close', function (code) {
        if (code !== 0) {
          var tail = err.split(/\r?\n/).filter(Boolean).slice(-3).join(' / ');
          reject(new Error('音声の解析に失敗しました: ' + tail));
          return;
        }
        resolve(core.parseSilenceDetect(err, durSec));
      });
    });
  }

  var api = { findFfmpeg: findFfmpeg, detectSilence: detectSilence, NOISE_DB_DEFAULT: NOISE_DB_DEFAULT };
  root.CutAnalyzer = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
