$ErrorActionPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path (Join-Path $root 'data') 'server.pid'
$targets = New-Object System.Collections.Generic.HashSet[int]

if (Test-Path $pidFile) {
  $savedPid = (Get-Content $pidFile -Raw).Trim()
  if ($savedPid -match '^\d+$') { [void]$targets.Add([int]$savedPid) }
  Remove-Item $pidFile -Force
}

$portProcs = Get-NetTCPConnection -LocalPort 3000 -State Listen | Select-Object -ExpandProperty OwningProcess -Unique
foreach ($id in $portProcs) { [void]$targets.Add([int]$id) }

$escapedRoot = [regex]::Escape($root)
$procs = Get-CimInstance Win32_Process | Where-Object {
  ($_.Name -eq 'node.exe' -and $_.CommandLine -match $escapedRoot -and $_.CommandLine -match 'server\.js') -or ($_.Name -eq 'cloudflared.exe')
}
foreach ($p in $procs) { [void]$targets.Add([int]$p.ProcessId) }

foreach ($id in $targets) {
  Stop-Process -Id $id -Force
}
Write-Host '✅ 已停止 Gemini 体验后台服务与外网隧道。' -ForegroundColor Yellow
