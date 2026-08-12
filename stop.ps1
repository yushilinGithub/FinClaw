# FinClaw Windows stop script
# Kills bridge.py, gateway.py, and the bun FinClaw server.
# Idempotent — safe to run when nothing is running.

$ErrorActionPreference = "Continue"

function Stop-ByCommandLine($pattern, $name) {
    $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
             Where-Object { $_.CommandLine -and ($_.CommandLine -like "*$pattern*") }
    if (-not $procs) {
        Write-Host "  $name : not running" -ForegroundColor DarkGray
        return
    }
    foreach ($p in $procs) {
        Write-Host "  $name : killing pid=$($p.ProcessId)" -ForegroundColor Yellow
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
}

Write-Host "Stopping FinClaw processes..." -ForegroundColor Cyan
Stop-ByCommandLine "bridge.py"     "xtquant bridge"
Stop-ByCommandLine "gateway.py"    "Feishu gateway"
Stop-ByCommandLine "src/server.ts" "FinClaw server"
Stop-ByCommandLine "src\server.ts" "FinClaw server"

Start-Sleep -Seconds 1

# Verify
$remaining = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and (
        ($_.CommandLine -like "*bridge.py*") -or
        ($_.CommandLine -like "*gateway.py*") -or
        ($_.CommandLine -like "*src/server.ts*") -or
        ($_.CommandLine -like "*src\server.ts*")
    )}

if ($remaining) {
    Write-Host "WARN: still running:" -ForegroundColor Red
    $remaining | ForEach-Object { Write-Host "  pid=$($_.ProcessId) : $($_.CommandLine)" }
    exit 1
}

Write-Host "All FinClaw processes stopped." -ForegroundColor Green
