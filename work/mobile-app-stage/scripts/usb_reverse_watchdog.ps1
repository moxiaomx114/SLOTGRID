param(
    [int]$Port = 8766,
    [int]$ServerPid = 0
)

$stageRoot = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $stageRoot "data"
if (-not (Test-Path -LiteralPath $dataDir)) {
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
}
$statusFile = Join-Path $dataDir "usb_tunnel_status.json"
$temporaryStatusFile = "$statusFile.$PID.tmp"
$adbPath = "D:\AndroidDev\sdk\platform-tools\adb.exe"
$script:adbAvailable = $false
if (-not (Test-Path -LiteralPath $adbPath)) {
    $adbCommand = Get-Command adb.exe -ErrorAction SilentlyContinue
    if (-not $adbCommand) {
        $adbCommand = Get-Command adb -ErrorAction SilentlyContinue
    }
    if ($adbCommand) {
        $adbPath = $adbCommand.Source
        $script:adbAvailable = $true
    }
} else {
    $script:adbAvailable = $true
}
$script:adbPath = $adbPath
$script:Port = $Port

function Get-UsbTunnelStatus {
    $onlineDevices = @()
    $boundDevices = @()
    if ($script:adbAvailable) {
        $deviceLines = @(& $script:adbPath devices 2>$null | Where-Object { $_ -match '^\S+\s+device$' })
        foreach ($deviceLine in $deviceLines) {
            $deviceId = ($deviceLine -split "\s+")[0]
            $onlineDevices += $deviceId
            $reverseList = & $script:adbPath -s $deviceId reverse --list 2>$null
            if (-not ($reverseList -match "tcp:$script:Port\s+tcp:$script:Port")) {
                & $script:adbPath -s $deviceId reverse "tcp:$script:Port" "tcp:$script:Port" 2>$null | Out-Null
                $reverseList = & $script:adbPath -s $deviceId reverse --list 2>$null
            }
            if ($reverseList -match "tcp:$script:Port\s+tcp:$script:Port") {
                $boundDevices += $deviceId
            }
        }
    }
    return [ordered]@{
        port = $script:Port
        adbAvailable = $script:adbAvailable
        onlineDevices = @($onlineDevices)
        boundDevices = @($boundDevices)
        updatedAt = [DateTime]::UtcNow.ToString("o")
    }
}

function Write-UsbTunnelStatus {
    $status = Get-UsbTunnelStatus
    $json = ConvertTo-Json -InputObject $status -Depth 4 -Compress
    try {
        [System.IO.File]::WriteAllText(
            $temporaryStatusFile, $json, (New-Object System.Text.UTF8Encoding $false)
        )
        Move-Item -LiteralPath $temporaryStatusFile -Destination $statusFile -Force
    } catch {
        try {
            [System.IO.File]::WriteAllText(
                $statusFile, $json, (New-Object System.Text.UTF8Encoding $false)
            )
        } catch {
        }
    }
}

function Remove-UsbReverseBinding {
    if (-not $script:adbAvailable) {
        return
    }
    $deviceLines = @(& $script:adbPath devices 2>$null | Where-Object { $_ -match '^\S+\s+device$' })
    foreach ($deviceLine in $deviceLines) {
        $deviceId = ($deviceLine -split "\s+")[0]
        & $script:adbPath -s $deviceId reverse --remove "tcp:$script:Port" 2>$null | Out-Null
    }
}

try {
    if ($script:adbAvailable) {
        & $script:adbPath start-server 2>$null | Out-Null
    }
    Write-UsbTunnelStatus
    if (-not $script:adbAvailable -and $ServerPid -le 0) {
        return
    }

    $missingProbes = 0
    $bindingRemoved = $false
    while ($true) {
        Start-Sleep -Seconds 5
        $processAlive = $ServerPid -gt 0 -and (Get-Process -Id $ServerPid -ErrorAction SilentlyContinue)
        $listenerAlive = Get-NetTCPConnection -State Listen -LocalPort $script:Port -ErrorAction SilentlyContinue
        if (-not $processAlive -and -not $listenerAlive) {
            $missingProbes++
        } else {
            $missingProbes = 0
        }
        if ($missingProbes -ge 2) {
            Remove-UsbReverseBinding
            $bindingRemoved = $true
            break
        }
        Write-UsbTunnelStatus
    }
} finally {
    if ($bindingRemoved) { Remove-UsbReverseBinding }
    if (Test-Path -LiteralPath $temporaryStatusFile) {
        Remove-Item -LiteralPath $temporaryStatusFile -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $statusFile) {
        Remove-Item -LiteralPath $statusFile -Force -ErrorAction SilentlyContinue
    }
}
