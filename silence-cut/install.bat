@echo off
chcp 65001 >nul
setlocal
rem Premiere Pro 用「無音カット」パネルのインストール
set "DEST=%APPDATA%\Adobe\CEP\extensions\com.cutapp.silencecut"

echo [1/2] 署名なし拡張機能を読み込めるようにします（PlayerDebugMode）
for %%V in (11 12 13) do reg add "HKCU\Software\Adobe\CSXS.%%V" /v PlayerDebugMode /t REG_SZ /d 1 /f >nul

echo [2/2] パネルをコピーします: %DEST%
if exist "%DEST%" rmdir /s /q "%DEST%"
xcopy "%~dp0extension" "%DEST%\" /e /i /q /y >nul
if errorlevel 1 (
  echo コピーに失敗しました。
  pause
  exit /b 1
)

where ffmpeg >nul 2>nul
if errorlevel 1 if not exist "%DEST%\bin\ffmpeg.exe" if not exist "%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe" (
  echo.
  echo [注意] ffmpeg が見つかりません。次のコマンドでインストールしてください:
  echo     winget install Gyan.FFmpeg
)

echo.
echo 完了しました。Premiere Pro を再起動し、
echo メニューの「ウィンドウ」→「エクステンション（レガシー）」→「無音カット (Silence Cut)」を開いてください。
pause
