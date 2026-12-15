param(
    [string]$DesktopDir = [Environment]::GetFolderPath('Desktop')
)

$stageRoot = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path -LiteralPath $DesktopDir)) {
    New-Item -ItemType Directory -Path $DesktopDir -Force | Out-Null
}

$launchName = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('5ZCv5YqoIFNMT1RHUklEIOaMh+aMpeWPsC5sbms='))
$stopName = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('5YWz6ZetIFNMT1RHUklEIOaMh+aMpeWPsC5sbms='))
$launchDescription = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('5ZCv5YqoIFNMT1RHUklEIOaMh+aMpeWPsA=='))
$stopDescription = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('5YWz6ZetIFNMT1RHUklEIOaMh+aMpeWPsA=='))
$powershellPath = "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
$shell = New-Object -ComObject WScript.Shell

$launchPath = Join-Path $PSScriptRoot "launch_console_bg.ps1"
$launchShortcutPath = Join-Path $DesktopDir $launchName
$launchShortcut = $shell.CreateShortcut($launchShortcutPath)
$launchShortcut.TargetPath = $powershellPath
$launchShortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launchPath`""
$launchShortcut.WorkingDirectory = $stageRoot
$launchShortcut.WindowStyle = 7
$launchShortcut.IconLocation = "%SystemRoot%\System32\shell32.dll,137"
$launchShortcut.Description = $launchDescription
$launchShortcut.Save()

$stopPath = Join-Path $PSScriptRoot "stop_console.ps1"
$stopShortcutPath = Join-Path $DesktopDir $stopName
$stopShortcut = $shell.CreateShortcut($stopShortcutPath)
$stopShortcut.TargetPath = $powershellPath
$stopShortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$stopPath`""
$stopShortcut.WorkingDirectory = $stageRoot
$stopShortcut.WindowStyle = 7
$stopShortcut.IconLocation = "%SystemRoot%\System32\shell32.dll,27"
$stopShortcut.Description = $stopDescription
$stopShortcut.Save()

Write-Output ("Shortcut: {0} -> {1} {2}" -f $launchShortcutPath, $launchShortcut.TargetPath, $launchShortcut.Arguments)
Write-Output ("Shortcut: {0} -> {1} {2}" -f $stopShortcutPath, $stopShortcut.TargetPath, $stopShortcut.Arguments)
