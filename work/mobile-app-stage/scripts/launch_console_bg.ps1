param(
    [switch]$NoBrowser,
    [switch]$Quiet
)

$stageRoot = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $stageRoot "data"
if (-not (Test-Path -LiteralPath $dataDir)) {
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
}

& (Join-Path $PSScriptRoot "stop_console.ps1") -Quiet

$serverProc = $null
$wdProc = $null
$runtimeFile = Join-Path $dataDir "console_runtime.json"
try {
    $port = 8765
    while (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) {
        $port++
    }

    $pythonPath = Join-Path $stageRoot "..\api-test-venv\Scripts\python.exe"
    if (-not (Test-Path -LiteralPath $pythonPath)) {
        $pythonPath = Join-Path $stageRoot "work\api-test-venv\Scripts\python.exe"
    }
    if (-not (Test-Path -LiteralPath $pythonPath)) {
        throw "Python executable was not found."
    }

    $stdoutLog = Join-Path $dataDir "console_stdout.log"
    $stderrLog = Join-Path $dataDir "console_stderr.log"
    Set-Content -LiteralPath $stdoutLog -Value "" -Encoding ASCII
    Set-Content -LiteralPath $stderrLog -Value "" -Encoding ASCII

    $serverProc = Start-Process -FilePath $pythonPath -ArgumentList @(
        "-u",
        (Join-Path $stageRoot "slotgrid_server.py"),
        "--db", (Join-Path $dataDir "slotgrid.sqlite3"),
        "--campus", (Join-Path $stageRoot "campus.json"),
        "--host", "0.0.0.0",
        "--port", "$port",
        "--allow-lan",
        "--console-dir", (Join-Path $stageRoot "web_console"),
        "--print-bootstrap-ticket"
    ) -WorkingDirectory $stageRoot -WindowStyle Hidden -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog -PassThru

    $ticket = $null
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    while (-not $ticket -and [DateTime]::UtcNow -lt $deadline) {
        if ($serverProc.HasExited) {
            throw "The SLOTGRID server exited before issuing a bootstrap ticket."
        }
        if (Test-Path -LiteralPath $stdoutLog) {
            $stream = $null
            $reader = $null
            try {
                $stream = [System.IO.File]::Open($stdoutLog, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
                $reader = New-Object System.IO.StreamReader($stream)
                while (($line = $reader.ReadLine()) -ne $null) {
                    if (-not [string]::IsNullOrWhiteSpace($line)) {
                        $ticket = $line.Trim()
                        break
                    }
                }
            } finally {
                if ($reader) { $reader.Dispose() } elseif ($stream) { $stream.Dispose() }
            }
        }
        if (-not $ticket) {
            Start-Sleep -Milliseconds 250
        }
    }
    if (-not $ticket) {
        throw "The SLOTGRID server did not issue a bootstrap ticket within 15 seconds."
    }

    $listenerPid = 0
    $listenerDeadline = [DateTime]::UtcNow.AddSeconds(5)
    while ($listenerPid -le 0 -and [DateTime]::UtcNow -lt $listenerDeadline) {
        $listener = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($listener) { $listenerPid = [int]$listener.OwningProcess }
        if ($listenerPid -le 0) { Start-Sleep -Milliseconds 200 }
    }
    if ($listenerPid -le 0) { $listenerPid = [int]$serverProc.Id }

    $logStream = $null
    try {
        $logStream = [System.IO.File]::Open($stdoutLog, [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::ReadWrite)
        $logStream.SetLength(0)
    } catch {
        Set-Content -LiteralPath $stdoutLog -Value "" -Encoding ASCII
    } finally {
        if ($logStream) { $logStream.Dispose() }
    }

    $wdProc = Start-Process -FilePath "powershell.exe" -ArgumentList @(
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
        "-File", (Join-Path $PSScriptRoot "usb_reverse_watchdog.ps1"),
        "-Port", "$port",
        "-ServerPid", "$listenerPid"
    ) -WorkingDirectory $stageRoot -WindowStyle Hidden -PassThru
    Start-Sleep -Milliseconds 1500

    $consoleUrl = "https://127.0.0.1:$port/console/"
    $launchUrl = "$consoleUrl#ticket=$ticket"
    $payload = [ordered]@{
        serverPid = $listenerPid
        launcherPid = $serverProc.Id
        watchdogPid = $wdProc.Id
        port = $port
        startedAt = [DateTime]::UtcNow.ToString("o")
        consoleUrl = $consoleUrl
    }
    [System.IO.File]::WriteAllText($runtimeFile, ($payload | ConvertTo-Json -Depth 4), (New-Object System.Text.UTF8Encoding $false))

    if (-not $NoBrowser) {
        Start-Process $launchUrl
    }
} catch {
    if ($wdProc -and -not $wdProc.HasExited) {
        Stop-Process -Id $wdProc.Id -Force -ErrorAction SilentlyContinue
    }
    if ($serverProc -and -not $serverProc.HasExited) {
        Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $runtimeFile) {
        Remove-Item -LiteralPath $runtimeFile -Force -ErrorAction SilentlyContinue
    }
    if (-not $Quiet) {
        try {
            Add-Type -AssemblyName System.Windows.Forms, System.Drawing
            $notify = New-Object System.Windows.Forms.NotifyIcon
            $notify.Icon = [System.Drawing.SystemIcons]::Error
            $notify.BalloonTipTitle = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('U0xPVEdSSUQg5oyH5oyl5Y+w'))
            $notify.BalloonTipText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('5ZCv5Yqo5aSx6LSl77yM6K+35p+l55yLIGRhdGFcY29uc29sZV9zdGRlcnIubG9n'))
            $notify.Visible = $true
            $notify.ShowBalloonTip(2500)
            Start-Sleep -Milliseconds 2600
            $notify.Dispose()
        } catch {
        }
    }
    exit 1
}
