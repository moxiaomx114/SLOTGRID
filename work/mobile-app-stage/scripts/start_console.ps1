$stageRoot = Split-Path -Parent $PSScriptRoot
& (Join-Path $PSScriptRoot "stop_console.ps1") -Quiet
$pythonPath = Join-Path $stageRoot "..\api-test-venv\Scripts\python.exe"
if (-not (Test-Path -LiteralPath $pythonPath)) {
    $pythonPath = Join-Path $stageRoot "work\api-test-venv\Scripts\python.exe"
}

$adbPath = "D:\AndroidDev\sdk\platform-tools\adb.exe"
$port = 8765
while (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) {
    $port++
}
Write-Host "SLOTGRID server port: $port"
if (-not (Test-Path -LiteralPath $adbPath)) {
    $adbCommand = Get-Command adb -ErrorAction SilentlyContinue
    if ($adbCommand) { $adbPath = $adbCommand.Source }
}
if (Test-Path -LiteralPath $adbPath) {
    $onlineDevices = & $adbPath devices | Where-Object { $_ -match '^\S+\s+device$' }
    foreach ($deviceLine in $onlineDevices) {
        $deviceId = ($deviceLine -split "\s+")[0]
        & $adbPath -s $deviceId reverse "tcp:$port" "tcp:$port"
        if ($LASTEXITCODE -eq 0) {
            Write-Host "USB reverse ready: $deviceId (tcp $port)"
        } else {
            Write-Warning "USB reverse failed: $deviceId"
        }
    }
}

$arguments = @(
    (Join-Path $stageRoot "slotgrid_server.py"),
    "--db", (Join-Path $stageRoot "data\slotgrid.sqlite3"),
    "--campus", (Join-Path $stageRoot "campus.json"),
    "--host", "0.0.0.0",
    "--port", "$port",
    "--console-dir", (Join-Path $stageRoot "web_console"),
    "--open-console",
    "--print-bootstrap-ticket"
)
& $pythonPath @arguments
exit $LASTEXITCODE
