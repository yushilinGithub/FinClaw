# FinClaw Windows restart script
# Stops all FinClaw processes, waits, then starts them again.
# Forwards any args (e.g. -SkipBridge) to start.ps1.

$ErrorActionPreference = "Stop"

$Root = $PSScriptRoot

Write-Host "=== Restarting FinClaw ===" -ForegroundColor Cyan
& (Join-Path $Root "stop.ps1")

Start-Sleep -Seconds 2  # let ports free up

& (Join-Path $Root "start.ps1") @args
