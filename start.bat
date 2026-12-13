@echo off
rem isaEMU 一键启动：先起控制器（控制器会顺带拉起模型进程），再打开界面
setlocal
cd /d "%~dp0"
echo [isaEMU] 启动控制器 http://127.0.0.1:8787
start "" cmd /c "timeout /t 2 >nul & start http://127.0.0.1:8787"
node controller\server.js
endlocal
