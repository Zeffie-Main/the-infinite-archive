@echo off
title The Infinite Archive
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\launch.ps1" -Mode Prod -PauseOnError -TimeoutSeconds 1800
