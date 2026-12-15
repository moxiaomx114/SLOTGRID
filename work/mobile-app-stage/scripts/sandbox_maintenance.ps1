param(
    [ValidateSet("status", "cleanup", "rebuild")]
    [string]$Action = "status"
)

$ErrorActionPreference = "Stop"
$workspace = Split-Path -Parent $PSScriptRoot
$python = Join-Path (Split-Path -Parent $workspace) "api-test-venv\Scripts\python.exe"
if (-not (Test-Path -LiteralPath $python)) {
    $python = "python"
}
& $python (Join-Path $workspace "sandbox_maintenance.py") $Action
exit $LASTEXITCODE

