# Stops and removes the scheduled task, and stops the watcher it started.
# Keep this file ASCII-only (Windows PowerShell 5.1 reads it without a BOM).
$ErrorActionPreference = 'Stop'
$taskName = 'ZaraTakip'
$lockFile = Join-Path (Split-Path -Parent $PSScriptRoot) 'data\daemon.lock'

if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $taskName
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}
if (Test-Path $lockFile) {
    $watcherPid = [int]((Get-Content $lockFile -Raw | ConvertFrom-Json).pid)
    $process = Get-Process -Id $watcherPid -ErrorAction SilentlyContinue
    if ($process -and $process.ProcessName -eq 'node') { Stop-Process -Id $watcherPid -Force }
    Remove-Item $lockFile -Force
}
Write-Output "Kaldirildi: $taskName"
