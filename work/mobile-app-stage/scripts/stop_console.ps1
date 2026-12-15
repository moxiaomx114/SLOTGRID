param(
    [switch]$Quiet
)

$stageRoot = Split-Path -Parent $PSScriptRoot
$runtimeFile = Join-Path $stageRoot "data\console_runtime.json"
$runtime = $null
$port = 0
$runtimeServerPid = 0
$runtimeWatchdogPid = 0
$runtimeLauncherPid = 0
$stoppedAny = $false
$stoppedIds = New-Object 'System.Collections.Generic.HashSet[int]'

if (Test-Path -LiteralPath $runtimeFile) {
    try {
        $runtime = Get-Content -LiteralPath $runtimeFile -Raw | ConvertFrom-Json
        [void][int]::TryParse([string]$runtime.port, [ref]$port)
        [void][int]::TryParse([string]$runtime.serverPid, [ref]$runtimeServerPid)
        [void][int]::TryParse([string]$runtime.watchdogPid, [ref]$runtimeWatchdogPid)
        [void][int]::TryParse([string]$runtime.launcherPid, [ref]$runtimeLauncherPid)
    } catch {
        $runtime = $null
    }
}

$matchingProcesses = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    (($_.Name -like "powershell*" -or $_.Name -like "pwsh*") -and $_.CommandLine -like "*usb_reverse_watchdog.ps1*") -or
    ($_.Name -like "python*" -and $_.CommandLine -like "*slotgrid_server.py*")
}
foreach ($processInfo in $matchingProcesses) {
    $processId = [int]$processInfo.ProcessId
    if ($stoppedIds.Add($processId)) {
        $stoppedAny = $true
        Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
    }
}

foreach ($recorded in @(
    @{ Id = $runtimeWatchdogPid; Kind = "watchdog" },
    @{ Id = $runtimeServerPid; Kind = "server" },
    @{ Id = $runtimeLauncherPid; Kind = "server" }
)) {
    if ($recorded.Id -le 0 -or $stoppedIds.Contains([int]$recorded.Id)) {
        continue
    }
    $processInfo = Get-CimInstance Win32_Process -Filter "ProcessId = $($recorded.Id)" -ErrorAction SilentlyContinue
    if (-not $processInfo) {
        continue
    }
    $isExpected = $false
    if ($recorded.Kind -eq "watchdog") {
        $isExpected = ($processInfo.Name -like "powershell*" -or $processInfo.Name -like "pwsh*") -and
            $processInfo.CommandLine -like "*usb_reverse_watchdog.ps1*"
    } else {
        $isExpected = $processInfo.Name -like "python*" -and
            $processInfo.CommandLine -like "*slotgrid_server.py*"
    }
    if ($isExpected) {
        [void]$stoppedIds.Add([int]$recorded.Id)
        $stoppedAny = $true
        Stop-Process -Id ([int]$recorded.Id) -Force -ErrorAction SilentlyContinue
    }
}

if ($port -gt 0) {
    $listeners = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
    foreach ($listener in $listeners) {
        $processId = [int]$listener.OwningProcess
        if ($processId -le 0 -or $stoppedIds.Contains($processId)) { continue }
        $processInfo = Get-CimInstance Win32_Process -Filter "ProcessId = $processId" -ErrorAction SilentlyContinue
        if ($processInfo -and $processInfo.CommandLine -like "*slotgrid_server.py*") {
            [void]$stoppedIds.Add($processId)
            $stoppedAny = $true
            Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
        }
    }
}

$adbPath = "D:\AndroidDev\sdk\platform-tools\adb.exe"
if (-not (Test-Path -LiteralPath $adbPath)) {
    $adbCommand = Get-Command adb.exe -ErrorAction SilentlyContinue
    if (-not $adbCommand) {
        $adbCommand = Get-Command adb -ErrorAction SilentlyContinue
    }
    if ($adbCommand) {
        $adbPath = $adbCommand.Source
    } else {
        $adbPath = $null
    }
}
if ($port -gt 0 -and $adbPath -and (Test-Path -LiteralPath $adbPath)) {
    $deviceLines = & $adbPath devices 2>$null | Where-Object { $_ -match '^\S+\s+device$' }
    foreach ($deviceLine in $deviceLines) {
        $deviceId = ($deviceLine -split "\s+")[0]
        & $adbPath -s $deviceId reverse --remove "tcp:$port" 2>$null | Out-Null
    }
}

if (Test-Path -LiteralPath $runtimeFile) {
    Remove-Item -LiteralPath $runtimeFile -Force -ErrorAction SilentlyContinue
}

if (-not $Quiet) {
    try {
        Add-Type -AssemblyName System.Windows.Forms, System.Drawing
        $title = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('U0xPVEdSSUQg5oyH5oyl5Y+w'))
        if ($stoppedAny) {
            $message = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('5pe26ZqZ5Y2P6K6uIFNMT1RHUklEIOaMh+aMpeWPsOW3suWFs+mXrQ=='))
        } else {
            $message = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('5pyq5qOA5rWL5Yiw6L+Q6KGM5Lit55qE5oyH5oyl5Y+w'))
        }
        $notify = New-Object System.Windows.Forms.NotifyIcon
        $notify.Icon = [System.Drawing.SystemIcons]::Information
        $notify.BalloonTipTitle = $title
        $notify.BalloonTipText = $message
        $notify.Visible = $true
        $notify.ShowBalloonTip(2500)
        Start-Sleep -Milliseconds 2600
        $notify.Dispose()
    } catch {
    }
}
