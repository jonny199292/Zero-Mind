@echo off
rem aihub worker: runs from this folder only. Delete the folder to remove it.
setlocal
cd /d "%~dp0"
title aihub worker
:run
set "APP=app"
if exist "data\current.txt" set /p APP=<"data\current.txt"
node\node.exe "%APP%\bin\aihub-worker.js" run --root "%~dp0."
set "CODE=%errorlevel%"
if "%CODE%"=="75" goto run
if "%CODE%"=="0" goto :eof
if not exist "data\unconfirmed" goto failed
echo Versiunea noua nu a pornit: revin la cea dinainte.
set "PREV=app"
if exist "data\previous.txt" set /p PREV=<"data\previous.txt"
>"data\current.txt" echo %PREV%
del "data\unconfirmed"
goto run
:failed
echo.
echo Worker-ul s-a oprit cu o eroare (cod %CODE%). Mesajul e mai sus.
pause
