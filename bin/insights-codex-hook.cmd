@echo off
"C:\Program Files\nodejs\node.exe" "%~dp0briefboard-init.mjs" insights codex-hook
exit /b %errorlevel%
