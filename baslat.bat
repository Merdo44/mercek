@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Mercek baslatiliyor...
if exist "node_modules\bun\bin\bun.exe" (
  "node_modules\bun\bin\bun.exe" run build.ts
  "node_modules\bun\bin\bun.exe" run dev/server.ts
) else (
  call npm.cmd install
  "node_modules\bun\bin\bun.exe" run build.ts
  "node_modules\bun\bin\bun.exe" run dev/server.ts
)
pause
