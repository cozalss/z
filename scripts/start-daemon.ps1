# Starts the Zara watcher. Launched hidden by the scheduled task "ZaraTakip".
# Keep this file ASCII-only (Windows PowerShell 5.1 reads it without a BOM).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$node = (Get-Command node -ErrorAction Stop).Source
& $node 'src\run.js' '--daemon'
exit $LASTEXITCODE
