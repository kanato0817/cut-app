@echo off
chcp 65001 >nul
set "DEST=%APPDATA%\Adobe\CEP\extensions\com.cutapp.silencecut"
if exist "%DEST%" rmdir /s /q "%DEST%"
echo 削除しました。Premiere Pro を再起動してください。
pause
