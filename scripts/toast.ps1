# Shows a Windows toast. Input comes from environment variables (ZT_TITLE, ZT_MESSAGE, ZT_URL)
# so that no text is ever interpreted as PowerShell. Keep this file ASCII-only (PowerShell 5.1).
$ErrorActionPreference = 'Stop'

$title = $env:ZT_TITLE
$message = $env:ZT_MESSAGE
$url = $env:ZT_URL

if ([string]::IsNullOrWhiteSpace($title)) { throw 'ZT_TITLE is empty' }
if ($url -and -not $url.StartsWith('https://www.zara.com/')) { throw 'ZT_URL must be a zara.com https address' }

[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null

function ConvertTo-XmlText([string]$text) { [System.Security.SecurityElement]::Escape($text) }

$safeTitle = ConvertTo-XmlText $title
$safeMessage = ConvertTo-XmlText $message
$openLabel = "Zara'da a" + [char]0x00E7

if ($url) {
    $safeUrl = ConvertTo-XmlText $url
    $toastOpen = "<toast scenario='reminder' activationType='protocol' launch='$safeUrl'>"
    $actions = "<actions><action content='$(ConvertTo-XmlText $openLabel)' activationType='protocol' arguments='$safeUrl'/><action content='Kapat' activationType='system' arguments='dismiss'/></actions>"
} else {
    $toastOpen = '<toast>'
    $actions = ''
}

$xml = "$toastOpen<visual><binding template='ToastGeneric'><text>$safeTitle</text><text>$safeMessage</text></binding></visual><audio src='ms-winsoundevent:Notification.Reminder'/>$actions</toast>"

$document = New-Object Windows.Data.Xml.Dom.XmlDocument
$document.LoadXml($xml)

$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
$toast = New-Object Windows.UI.Notifications.ToastNotification $document
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
