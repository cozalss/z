# Registers the scheduled task that keeps the Zara watcher running for the current user.
# Every 5 minutes Windows tries to start it; while it is already running the new start is ignored,
# so this doubles as an automatic restart after a crash, a reboot or a logon.
# Keep this file ASCII-only (Windows PowerShell 5.1 reads it without a BOM).
$ErrorActionPreference = 'Stop'
$taskName = 'ZaraTakip'
$root = Split-Path -Parent $PSScriptRoot
$startScript = Join-Path $PSScriptRoot 'start-daemon.ps1'
$restartEveryMinutes = 5

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$startScript`"" `
    -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes $restartEveryMinutes)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings `
    -Description 'Zara fiyat/stok izleyici (zara-takip)' -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Output "Kuruldu ve baslatildi: $taskName"
