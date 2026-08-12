# FinClaw Windows start script
# Starts: xtquant_bridge/bridge.py, bun server, feishu_gateway/gateway.py
# Logs to .finclaw\logs\<process>.log
#
# Usage:
#   .\start.ps1              # start all three
#   .\start.ps1 -SkipBridge  # skip bridge (e.g. dev machine without MiniQMT)
#   .\start.ps1 -SkipServer  # skip the bun server
#   .\start.ps1 -SkipGateway # skip the Feishu gateway

param(
    [switch]$SkipBridge,
    [switch]$SkipServer,
    [switch]$SkipGateway
)

$ErrorActionPreference = "Stop"

# Repo root = directory of this script
$Root = $PSScriptRoot
$LogDir = Join-Path $Root ".finclaw\logs"
New-Item -ItemType Directory -Path $LogDir -Force | Out-Null

function Find-Proc($pattern) {
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and ($_.CommandLine -like "*$pattern*") }
}

function Start-Hidden($name, $exe, $argList, $logName, $cwd) {
    $stdout = Join-Path $LogDir "$logName.log"
    $stderr = Join-Path $LogDir "$logName.err.log"
    Write-Host "Starting $name..." -ForegroundColor Green
    $p = Start-Process -FilePath $exe `
        -ArgumentList $argList `
        -WorkingDirectory $cwd `
        -RedirectStandardOutput $stdout `
        -RedirectStandardError $stderr `
        -WindowStyle Hidden `
        -PassThru
    Write-Host "  pid=$($p.Id)  log=$stdout"
    return $p
}

# Idempotency: refuse to start if anything is already running
$already = @()
if (Find-Proc "bridge.py")     { $already += "bridge" }
if (Find-Proc "gateway.py")    { $already += "gateway" }
if (Find-Proc "src/server.ts") { $already += "server" }
if (Find-Proc "src\server.ts") { $already += "server" }

if ($already.Count -gt 0) {
    Write-Host "Already running: $($already -join ', ')" -ForegroundColor Yellow
    Write-Host "Run .\restart.ps1 to restart, or .\stop.ps1 first." -ForegroundColor Yellow
    exit 1
}

# 1. Bridge (port 7777, MiniQMT integration)
if (-not $SkipBridge) {
    Start-Hidden "xtquant bridge" "python" `
        @("bridge.py") `
        "bridge" `
        (Join-Path $Root "xtquant_bridge") | Out-Null
} else {
    Write-Host "Skipping bridge (-SkipBridge)" -ForegroundColor DarkGray
}

# 2. FinClaw server (port 3001)
if (-not $SkipServer) {
    # On Windows, 'bun' might resolve to a shell script if installed via npm.
    # We prefer bun.exe or bun.cmd.
    $bunExe = "bun.exe"
    if (-not (Get-Command $bunExe -ErrorAction SilentlyContinue)) {
        $bunExe = "bun.cmd"
    }

    Start-Hidden "FinClaw server" $bunExe `
        @("run", "server") `
        "server" `
        $Root | Out-Null
    Start-Sleep -Seconds 3   # let server bind before gateway tries to reach it
} else {
    Write-Host "Skipping server (-SkipServer)" -ForegroundColor DarkGray
}

# 3. Feishu gateway (scheduler + chat)
if (-not $SkipGateway) {
    Start-Hidden "Feishu gateway" "python" `
        @("gateway.py") `
        "gateway" `
        (Join-Path $Root "feishu_gateway") | Out-Null
} else {
    Write-Host "Skipping gateway (-SkipGateway)" -ForegroundColor DarkGray
}

Start-Sleep -Seconds 2

Write-Host ""
Write-Host "All started. Logs:" -ForegroundColor Cyan
Write-Host "  $LogDir\bridge.log"
Write-Host "  $LogDir\server.log"
Write-Host "  $LogDir\gateway.log"
Write-Host ""
Write-Host "Tail a log:  Get-Content $LogDir\server.log -Wait -Tail 50" -ForegroundColor Cyan
Write-Host "Stop:        .\stop.ps1" -ForegroundColor Cyan
