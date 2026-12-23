@echo off
chcp 65001 >nul
cd /d "%~dp0.."
where node >nul 2>&1 || (echo 请安装 Node.js 22.19 或更高版本 & pause & exit /b 1)
node bin\shelfhub-accounts.mjs pair 2>nul
if not errorlevel 1 (
  echo 本机服务正在运行。上方配对码有效期 5 分钟。
  pause
  exit /b 0
)
node bin\shelfhub-accounts.mjs serve
pause
