# K Studio — remote node connector (Windows, PowerShell 5.1+ / PowerShell 7).
# Outbound HTTPS long-poll only: no inbound ports, no extra modules.
# Run from cmd.exe or PowerShell:
#   powershell -NoProfile -Command "$env:K_URL='https://HOST'; $env:K_TOKEN='knode_...'; irm https://HOST/tunnel/k-node.ps1 | iex"
# Optional: $env:K_ROOT='C:\path\to\share' (default: current directory).
$ErrorActionPreference = 'Stop'
$Url = $env:K_URL
$Token = $env:K_TOKEN
$Root = $env:K_ROOT
if (-not $Root) { $Root = (Get-Location).Path }
if (-not $Url -or -not $Token) { Write-Host '[k-node] Set K_URL and K_TOKEN first'; exit 1 }
$Url = $Url.TrimEnd('/')
try { $Root = (Resolve-Path -LiteralPath $Root).Path } catch { Write-Host '[k-node] root dir not found'; exit 1 }
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

$pollHeaders = @{
  Authorization  = "Bearer $Token"
  'X-K-Platform' = 'Windows'
  'X-K-Host'     = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($env:COMPUTERNAME))
}

function Get-SafeRel([string]$p) {
  if ($p -and ($p -match '^[\\/]' -or $p -match '^[A-Za-z]:')) { return $null }
  if (($p -split '[\\/]') -contains '..') { return $null }
  return $p.Replace('/', '\')
}

Write-Host "[k-node] root=$Root"
Write-Host "[k-node] connecting to $Url ..."
$connected = $false

while ($true) {
  $r = $null
  try {
    $r = Invoke-WebRequest -Uri "$Url/tunnel/poll" -Headers $pollHeaders -TimeoutSec 40 -UseBasicParsing -MaximumRedirection 0
  } catch {
    $code = 0
    try { $code = [int]$_.Exception.Response.StatusCode } catch {}
    if ($code -eq 401 -or $code -eq 403) { Write-Host "[k-node] auth rejected (HTTP $code) - check the token"; exit 1 }
    if ($code -ge 300 -and $code -lt 400) {
      Write-Host "[k-node] HTTP $code redirect - /tunnel is still behind Cloudflare Access."
      Write-Host "[k-node] Add a Bypass application for path 'tunnel' on this domain, then retry."
      exit 1
    }
    if ($connected) { Write-Host '[k-node] connection lost, retrying...' }
    $connected = $false
    Start-Sleep -Seconds 2
    continue
  }
  # One-time connect token consumed server-side: switch to the long-lived
  # node credential delivered in X-K-Token.
  $newToken = $r.Headers['X-K-Token']
  if ($newToken) {
    $Token = $newToken
    $pollHeaders['Authorization'] = "Bearer $Token"
    Write-Host '[k-node] one-time token consumed - switched to node credential'
  }
  if ($r.StatusCode -eq 204) { if (-not $connected) { Write-Host '[k-node] connected OK'; $connected = $true }; continue }
  if ($r.StatusCode -ne 200) { Start-Sleep -Seconds 3; continue }
  if (-not $connected) { Write-Host '[k-node] connected OK'; $connected = $true }

  $id = $r.Headers['X-K-Id']
  $op = $r.Headers['X-K-Op']
  if (-not $id) { continue }
  $p = ''; $cwdRel = ''
  try { $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($r.Headers['X-K-Path'])) } catch {}
  try { $cwdRel = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($r.Headers['X-K-Cwd'])) } catch {}

  $status = 'ok'; $exit = $null; $mtime = $null; $out = [byte[]]@()
  $rel = Get-SafeRel $p
  $relCwd = Get-SafeRel $cwdRel
  if ($null -eq $rel -or $null -eq $relCwd) {
    $status = 'error'
    $out = [Text.Encoding]::UTF8.GetBytes('path rejected (must stay inside node root)')
  } else {
    $target = if ($rel) { Join-Path $Root $rel } else { $Root }
    try {
      switch ($op) {
        'list' {
          if (-not (Test-Path -LiteralPath $target -PathType Container)) { throw "not a directory: $p" }
          $lines = New-Object System.Collections.Generic.List[string]
          Get-ChildItem -LiteralPath $target -Force | ForEach-Object {
            $name = $_.Name
            if ($name -match "[`t`n]") { return }
            $t = 'f'; $s = 0
            if ($_.PSIsContainer) { $t = 'd' } else { $s = $_.Length }
            $m = [DateTimeOffset]::new($_.LastWriteTimeUtc).ToUnixTimeSeconds()
            $lines.Add("$t`t$s`t$m`t$name")
          }
          $out = [Text.Encoding]::UTF8.GetBytes(($lines -join "`n"))
        }
        'read' {
          if (-not (Test-Path -LiteralPath $target -PathType Leaf)) { throw "not a file: $p" }
          $fi = Get-Item -LiteralPath $target
          if ($fi.Length -gt 2MB) { throw "file too large (>2MB): $p" }
          $mtime = [DateTimeOffset]::new($fi.LastWriteTimeUtc).ToUnixTimeSeconds()
          $out = [IO.File]::ReadAllBytes($target)
        }
        'write' {
          $parent = Split-Path -Parent $target
          if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
          $bytes = $r.Content
          if ($bytes -is [string]) { $bytes = [Text.Encoding]::UTF8.GetBytes($bytes) }
          [IO.File]::WriteAllBytes($target, $bytes)
        }
        'mkdir' { New-Item -ItemType Directory -Path $target -Force | Out-Null }
        'delete' {
          if (-not $rel) { throw 'nothing to delete' }
          if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force } else { throw "nothing to delete: $p" }
        }
        'tree' {
          if (-not (Test-Path -LiteralPath $target -PathType Container)) { throw "not a directory: $p" }
          $ignore = @('node_modules','.git','dist','.pnpm-store','.next','.turbo','coverage')
          $lines = New-Object System.Collections.Generic.List[string]
          function Walk-Node([string]$dir, [string]$rel, [int]$depth, $lines, $ignore) {
            if ($depth -gt 4) { return }
            Get-ChildItem -LiteralPath $dir -Force | ForEach-Object {
              $name = $_.Name
              if ($name -match "[`t`n]") { return }
              $childRel = if ($rel) { "$rel/$name" } else { $name }
              if ($_.PSIsContainer) {
                $lines.Add("d`t0`t$childRel")
                if ($ignore -notcontains $name) { Walk-Node $_.FullName $childRel ($depth + 1) $lines $ignore }
              } else {
                $lines.Add("f`t$($_.Length)`t$childRel")
              }
            }
          }
          Walk-Node $target '' 1 $lines $ignore
          $out = [Text.Encoding]::UTF8.GetBytes(($lines -join "`n"))
        }
        'exec' {
          $wd = if ($relCwd) { Join-Path $Root $relCwd } else { $Root }
          if (-not (Test-Path -LiteralPath $wd -PathType Container)) { throw "cwd not a directory: $cwdRel" }
          $cmdText = [Text.Encoding]::UTF8.GetString($r.Content)
          Push-Location -LiteralPath $wd
          try {
            $output = & cmd.exe /d /c "$cmdText 2>&1" | Out-String
            $exit = $LASTEXITCODE
          } finally { Pop-Location }
          if ($output.Length -gt 1MB) { $output = $output.Substring(0, 1MB) }
          $out = [Text.Encoding]::UTF8.GetBytes($output)
        }
        default { throw "unknown op: $op" }
      }
    } catch {
      $status = 'error'
      $out = [Text.Encoding]::UTF8.GetBytes($_.Exception.Message)
    }
  }

  Write-Host ("[k-node] {0} {1} {2}" -f (Get-Date -Format HH:mm:ss), $op, $(if ($p) { $p } else { '.' }))
  $resultHeaders = @{ Authorization = "Bearer $Token"; 'X-K-Id' = $id; 'X-K-Status' = $status }
  if ($null -ne $exit) { $resultHeaders['X-K-Exit'] = "$exit" }
  if ($null -ne $mtime) { $resultHeaders['X-K-Mtime'] = "$mtime" }
  try {
    Invoke-RestMethod -Method Post -Uri "$Url/tunnel/result" -Headers $resultHeaders -Body $out -ContentType 'application/octet-stream' -TimeoutSec 60 | Out-Null
  } catch { Write-Host "[k-node] failed to post result for $op" }
}
