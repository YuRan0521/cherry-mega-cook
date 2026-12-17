# Generates run-hidden.vbs and installs a per-user Run key so the daemon starts
# hidden at logon. No administrator rights required.
$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Node = (Get-Command node -ErrorAction Stop).Source
$Daemon = Join-Path $Root 'native-daemon.mjs'
$Vbs = Join-Path $Root 'run-hidden.vbs'

if (-not (Test-Path -LiteralPath $Daemon)) {
  throw "native-daemon.mjs not found: $Daemon"
}

$template = @'
Set sh = CreateObject("WScript.Shell")
sh.Run """__NODE__"" ""__DAEMON__"" --persist", 0, False
'@
$content = $template.Replace('__NODE__', $Node).Replace('__DAEMON__', $Daemon)
Set-Content -LiteralPath $Vbs -Value $content -Encoding ASCII

$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$command = "`"$env:SystemRoot\System32\wscript.exe`" `"$Vbs`""
New-ItemProperty -Path $runKey -Name 'CherryBridgeNative' -Value $command -PropertyType String -Force | Out-Null

Write-Host "Wrote: $Vbs"
Write-Host "Installed Run key: HKCU\Software\Microsoft\Windows\CurrentVersion\Run\CherryBridgeNative"
Write-Host "Starting the daemon now..."
Start-Process -FilePath "$env:SystemRoot\System32\wscript.exe" -ArgumentList "`"$Vbs`"" -WindowStyle Hidden
