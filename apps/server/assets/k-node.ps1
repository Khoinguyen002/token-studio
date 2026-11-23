# K Studio - remote node connector (Windows, PowerShell 5.1+ / PowerShell 7).
# Outbound WebSocket (/tunnel/ws) with automatic HTTP long-poll fallback (/tunnel/poll).
# Run from cmd.exe or PowerShell:
#   powershell -NoProfile -Command "$env:K_URL='https://HOST'; $env:K_TOKEN='knc_...'; $env:K_INSTALL_SERVICE='1'; irm https://HOST/tunnel/k-node.ps1 | iex"
# Optional: $env:K_ROOT='C:\path\to\share' (default: current directory).
#           $env:K_TRANSPORT='auto|ws|poll' (default: auto).
# Service mode: $env:K_INSTALL_SERVICE='1' / $env:K_UNINSTALL_SERVICE='1'.
# Without K_TOKEN the persisted credential (%USERPROFILE%\.k-node\credential) is reused.
$ErrorActionPreference = 'Stop'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

$KHome = Join-Path $env:USERPROFILE '.k-node'
$CredFile = Join-Path $KHome 'credential'
$ConfigFile = Join-Path $KHome 'service-config.json'
$ScriptCopy = Join-Path $KHome 'k-node.ps1'
$TaskName = 'KStudioNode'

$Url = $env:K_URL
if ($Url) { $Url = $Url.TrimEnd('/') }
$Token = $env:K_TOKEN
$Root = $env:K_ROOT
$Transport = if ($env:K_TRANSPORT) { $env:K_TRANSPORT.ToLowerInvariant() } else { 'auto' }
if (@('auto', 'ws', 'poll') -notcontains $Transport) {
  Write-Host "[k-node] invalid K_TRANSPORT=$Transport (expected auto|ws|poll)"
  exit 1
}

if (-not $Url -and (Test-Path -LiteralPath $ConfigFile)) {
  try {
    $cfg = Get-Content -LiteralPath $ConfigFile -Raw | ConvertFrom-Json
    if ($cfg.url) { $Url = ([string]$cfg.url).TrimEnd('/') }
    if (-not $Root -and $cfg.root) { $Root = [string]$cfg.root }
  } catch {}
}
if (-not $Root) { $Root = (Get-Location).Path }

function Get-Hdr($headers, [string]$name) {
  if ($null -eq $headers) { return '' }
  $val = $headers[$name]
  if ($null -eq $val) { return '' }
  if ($val -is [System.Array]) { return [string]$val[0] }
  if ($val -is [System.Collections.IEnumerable] -and -not ($val -is [string])) {
    foreach ($item in $val) { return [string]$item }
    return ''
  }
  return [string]$val
}

function Save-Credential([string]$u, [string]$t) {
  New-Item -ItemType Directory -Path $KHome -Force | Out-Null
  Set-Content -LiteralPath $CredFile -Value "$u`n$t" -Encoding ASCII
  try { icacls $CredFile /inheritance:r /grant:r "${env:USERNAME}:(F)" | Out-Null } catch {}
}

function Invoke-Bootstrap([string]$u, [string]$connectTok) {
  $compName = if ($env:COMPUTERNAME) { $env:COMPUTERNAME } else { 'windows' }
  $hostB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($compName))
  $headers = @{
    Authorization  = "Bearer $connectTok"
    'X-K-Platform' = 'Windows'
    'X-K-Host'     = $hostB64
  }
  $resp = $null
  try {
    $resp = Invoke-WebRequest -Method Post -Uri "$u/tunnel/bootstrap" -Headers $headers -TimeoutSec 20 -UseBasicParsing -MaximumRedirection 0
  } catch {
    $code = 0
    try { $code = [int]$_.Exception.Response.StatusCode } catch {}
    if ($code -ge 300 -and $code -lt 400) {
      Write-Host "[k-node] HTTP $code redirect - /tunnel is still behind Cloudflare Access."
      Write-Host "[k-node] Add a Bypass application for path 'tunnel' on this domain, then retry."
    } elseif ($code -eq 429) {
      Write-Host '[k-node] bootstrap rate-limited (HTTP 429) - wait a moment and retry.'
    } elseif ($code -eq 401 -or $code -eq 403) {
      Write-Host "[k-node] bootstrap rejected (HTTP $code) - token expired/consumed? Copy a fresh command."
    } else {
      Write-Host "[k-node] bootstrap failed (HTTP $code) - $($_.Exception.Message)"
    }
    exit 1
  }
  $data = $null
  try { $data = $resp.Content | ConvertFrom-Json } catch {}
  if (-not $data -or -not $data.token) {
    Write-Host '[k-node] bootstrap failed - no credential returned'
    exit 1
  }
  Save-Credential $u ([string]$data.token)
  Write-Host "[k-node] credential persisted to $CredFile"
  return [string]$data.token
}

function Uninstall-Service {
  try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction Stop } catch {}
  try { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop } catch { Write-Host '[k-node] task not found'; exit 1 }
  Write-Host "[k-node] service removed (credential kept at $CredFile)"
}

function Install-Service {
  if (-not $Url) { Write-Host '[k-node] K_URL required'; exit 1 }
  try { $Root = (Resolve-Path -LiteralPath $Root).Path } catch { Write-Host '[k-node] root dir not found'; exit 1 }
  New-Item -ItemType Directory -Path $KHome -Force | Out-Null
  try { Invoke-WebRequest -Uri "$Url/tunnel/k-node.ps1" -OutFile $ScriptCopy -UseBasicParsing -TimeoutSec 60 } catch { Write-Host '[k-node] cannot download script copy'; exit 1 }

  if ($Token) {
    $null = Invoke-Bootstrap $Url $Token
  } else {
    $haveCred = $false
    if (Test-Path -LiteralPath $CredFile) {
      $lines = Get-Content -LiteralPath $CredFile
      if ($lines.Count -ge 2 -and $lines[0] -eq $Url -and $lines[1]) { $haveCred = $true }
    }
    if (-not $haveCred) {
      Write-Host '[k-node] no credential yet: set K_TOKEN (Copy a connect command in the studio)'
      exit 1
    }
  }

  $cfgJson = @{ url = $Url; root = $Root } | ConvertTo-Json -Compress
  Set-Content -LiteralPath $ConfigFile -Value $cfgJson -Encoding UTF8
  try { icacls $ConfigFile /inheritance:r /grant:r "${env:USERNAME}:(F)" | Out-Null } catch {}

  $arg = "-NoProfile -ExecutionPolicy Bypass -File `"$ScriptCopy`""
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg
  $trigger = New-ScheduledTaskTrigger -AtLogOn
  $settings = New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  Write-Host "[k-node] scheduled task installed + running: $TaskName (at logon, auto-restart on failure)"
  Write-Host "[k-node] uninstall: Unregister-ScheduledTask -TaskName $TaskName -Confirm:`$false"
  Write-Host '[k-node] note: one credential per machine/URL - connecting a new node replaces the old one'
}

if ($env:K_UNINSTALL_SERVICE -eq '1') { Uninstall-Service; exit 0 }
if ($env:K_INSTALL_SERVICE -eq '1') { Install-Service; exit 0 }
if (-not $Url) { Write-Host '[k-node] Set K_URL first'; exit 1 }

$UsedSaved = $false
if ($Token) {
  if ($Token -like 'knc_*') {
    $Token = Invoke-Bootstrap $Url $Token
  }
} elseif (Test-Path -LiteralPath $CredFile) {
  $lines = Get-Content -LiteralPath $CredFile
  if ($lines.Count -ge 2 -and $lines[0] -eq $Url -and $lines[1]) { $Token = $lines[1]; $UsedSaved = $true }
}
if (-not $Token) { Write-Host '[k-node] no token: Copy a connect command in the studio (or set K_TOKEN)'; exit 1 }
try { $Root = (Resolve-Path -LiteralPath $Root).Path } catch { Write-Host '[k-node] root dir not found'; exit 1 }

$comp = if ($env:COMPUTERNAME) { $env:COMPUTERNAME } else { 'windows' }
$HostB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($comp))
$pollHeaders = @{
  Authorization  = "Bearer $Token"
  'X-K-Platform' = 'Windows'
  'X-K-Host'     = $HostB64
}

function Get-SafeRel([string]$p, [bool]$allowRoot) {
  if ($null -eq $p) { $p = '' }
  if ($p.Contains("`0")) { return $null }
  if ($p -and ($p -match '^[\\/]' -or $p -match '^[A-Za-z]:')) { return $null }
  $segs = $p -split '[\\/]'
  if ($segs -contains '..') { return $null }
  $norm = @($segs | Where-Object { $_ -ne '' -and $_ -ne '.' })
  if ($norm.Count -eq 0 -and -not $allowRoot) { return $null }
  return ($norm -join '\')
}

function Test-InsideRoot([string]$targetPath, [string]$rootReal, [bool]$allowRoot) {
  $rootNorm = [IO.Path]::GetFullPath($rootReal).TrimEnd('\')
  if ($rootNorm -match '^[A-Za-z]:$') { $rootNorm = "$rootNorm\" }
  $rootPrefix = if ($rootNorm.EndsWith('\')) { $rootNorm } else { "$rootNorm\" }

  $full = [IO.Path]::GetFullPath($targetPath).TrimEnd('\')
  if ($full -match '^[A-Za-z]:$') { $full = "$full\" }

  $isRoot = ($full.Equals($rootNorm, [StringComparison]::OrdinalIgnoreCase))
  if ($isRoot) {
    if (-not $allowRoot) { return $false }
  } elseif (-not $full.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    return $false
  }

  if (-not $isRoot) {
    $relPart = $full.Substring($rootPrefix.Length)
    $cur = $rootNorm
    foreach ($seg in ($relPart -split '\\')) {
      if (-not $seg) { continue }
      $cur = Join-Path $cur $seg
      if (Test-Path -LiteralPath $cur) {
        $item = Get-Item -LiteralPath $cur -Force -ErrorAction SilentlyContinue
        if ($item -and (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) {
          $linkTarget = $null
          try {
            if ($item.PSObject.Properties['ResolvedTarget'] -and $item.ResolvedTarget) {
              $linkTarget = [string]$item.ResolvedTarget
            } elseif ($item.PSObject.Properties['Target'] -and $item.Target) {
              $t = $item.Target
              $linkTarget = if ($t -is [System.Array]) { [string]$t[0] } else { [string]$t }
            }
          } catch {}
          if (-not $linkTarget) { return $false }
          $resolvedLink = if ([IO.Path]::IsPathRooted($linkTarget)) {
            [IO.Path]::GetFullPath($linkTarget).TrimEnd('\')
          } else {
            [IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $cur) $linkTarget)).TrimEnd('\')
          }
          if (-not ($resolvedLink.Equals($rootNorm, [StringComparison]::OrdinalIgnoreCase) -or $resolvedLink.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase))) {
            return $false
          }
        }
      }
    }
  }
  return $true
}

function Convert-GlobToRegex([string]$glob) {
  $g = $glob.Replace('\', '/').Trim()
  $sb = [Text.StringBuilder]::new('^')
  $i = 0
  if ($g -notmatch '/') {
    $sb.Append('(?:.*/)?') | Out-Null
  }
  while ($i -lt $g.Length) {
    $c = $g[$i]
    if ($c -eq '*') {
      if (($i + 1) -lt $g.Length -and $g[$i + 1] -eq '*') {
        if (($i + 2) -lt $g.Length -and $g[$i + 2] -eq '/') {
          $sb.Append('(?:.*/)?') | Out-Null
          $i += 3
          continue
        }
        $sb.Append('.*') | Out-Null
        $i += 2
        continue
      }
      $sb.Append('[^/]*') | Out-Null
    } elseif ($c -eq '?') {
      $sb.Append('[^/]') | Out-Null
    } else {
      $sb.Append([regex]::Escape([string]$c)) | Out-Null
    }
    $i++
  }
  $sb.Append('$') | Out-Null
  return [regex]::new($sb.ToString(), [Text.RegularExpressions.RegexOptions]::IgnoreCase)
}

function Test-BinaryFile([string]$filePath) {
  try {
    $fs = [IO.File]::OpenRead($filePath)
    try {
      $buf = New-Object byte[] 4096
      $n = $fs.Read($buf, 0, $buf.Length)
      for ($i = 0; $i -lt $n; $i++) {
        if ($buf[$i] -eq 0) { return $true }
      }
      return $false
    } finally { $fs.Dispose() }
  } catch { return $true }
}

function Send-TunnelHttpResult([string]$id, [string]$status, $exit, $mtime, [byte[]]$out) {
  $resultHeaders = @{ Authorization = "Bearer $Token"; 'X-K-Id' = $id; 'X-K-Status' = $status }
  if ($null -ne $exit) { $resultHeaders['X-K-Exit'] = "$exit" }
  if ($null -ne $mtime) { $resultHeaders['X-K-Mtime'] = "$mtime" }
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try {
      Invoke-RestMethod -Method Post -Uri "$Url/tunnel/result" -Headers $resultHeaders -Body $out -ContentType 'application/octet-stream' -TimeoutSec 60 | Out-Null
      return
    } catch {
      $code = 0
      try { $code = [int]$_.Exception.Response.StatusCode } catch {}
      if ($code -in @(400, 401, 403, 404, 413)) { break }
      if ($attempt -lt 3) { Start-Sleep -Seconds $attempt }
    }
  }
  Write-Host "[k-node] failed to post result for $id"
}

$execJobs = @{}

function Invoke-ReapJobs {
  Get-Job | Where-Object { $_.State -in @('Completed', 'Failed', 'Stopped') } | ForEach-Object {
    $rmKey = $null
    foreach ($kv in $execJobs.GetEnumerator()) {
      if ($kv.Value.Id -eq $_.Id) { $rmKey = $kv.Key; break }
    }
    if ($rmKey) { $execJobs.Remove($rmKey) }
    Remove-Job -Job $_ -Force -ErrorAction SilentlyContinue
  }
}

function Invoke-NodeCommand([string]$id, [string]$op, [string]$p, [string]$cwdRel, [string]$tRaw, [byte[]]$bodyBytes, [scriptblock]$sendResult) {
  if (-not $id) { return }

  if ($op -eq 'cancel') {
    if ($p -and ($p -match '^[A-Za-z0-9_-]+$')) {
      $pidFile = Join-Path ([IO.Path]::GetTempPath()) "knode-$p.pid"
      if (Test-Path -LiteralPath $pidFile) {
        try {
          $cpid = (Get-Content -LiteralPath $pidFile -ErrorAction Stop | Select-Object -First 1).Trim()
          if ($cpid -match '^\d+$') {
            & taskkill /PID $cpid /T /F 2>$null | Out-Null
          }
        } catch {}
      }
      if ($execJobs.ContainsKey($p)) {
        $j = $execJobs[$p]
        try { Stop-Job -Job $j -ErrorAction SilentlyContinue } catch {}
        try { Remove-Job -Job $j -Force -ErrorAction SilentlyContinue } catch {}
        $execJobs.Remove($p)
      }
    }
    return
  }

  if ($op -eq 'exec') {
    $relCwd = Get-SafeRel $cwdRel $true
    $wd = if ($relCwd) { Join-Path $Root $relCwd } else { $Root }
    if ($null -eq $relCwd -or -not (Test-InsideRoot $wd $Root $true)) {
      & $sendResult $id 'error' $null $null ([Text.Encoding]::UTF8.GetBytes('path rejected (must stay inside node root)'))
      return
    }
    if (-not (Test-Path -LiteralPath $wd -PathType Container)) {
      & $sendResult $id 'error' $null $null ([Text.Encoding]::UTF8.GetBytes("cwd not a directory: $cwdRel"))
      return
    }
    $tSec = 120
    $parsedT = 0
    if ([int]::TryParse($tRaw, [ref]$parsedT)) {
      $tSec = [Math]::Max(5, [Math]::Min(300, $parsedT))
    }
    $cmdBytes = if ($null -eq $bodyBytes) { [byte[]]@() } else { $bodyBytes }

    while (@(Get-Job -State Running).Count -ge 4) {
      Start-Sleep -Milliseconds 200
      Invoke-ReapJobs
    }

    $job = Start-Job -ScriptBlock {
      param($u, $tok, $jid, $workDir, $cBytes, $timeoutSec)
      $ErrorActionPreference = 'Stop'
      try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}
      $cmdText = [Text.Encoding]::UTF8.GetString($cBytes)
      $tmpDir = [IO.Path]::GetTempPath()
      $tmpCmd = Join-Path $tmpDir "knode-$jid.cmd"
      $pidFile = Join-Path $tmpDir "knode-$jid.pid"
      $outText = ''
      $exitCode = -1
      try {
        [IO.File]::WriteAllText($tmpCmd, $cmdText, [Text.UTF8Encoding]::new($false))
        $psi = [System.Diagnostics.ProcessStartInfo]::new('cmd.exe', "/d /c `"call `"$tmpCmd`"`"")
        $psi.WorkingDirectory = $workDir
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardInput = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true

        $proc = [System.Diagnostics.Process]::Start($psi)
        [IO.File]::WriteAllText($pidFile, [string]$proc.Id)
        $proc.StandardInput.Close()
        $outTask = $proc.StandardOutput.ReadToEndAsync()
        $errTask = $proc.StandardError.ReadToEndAsync()

        $done = $proc.WaitForExit($timeoutSec * 1000)
        if (-not $done) {
          try { & taskkill /PID $proc.Id /T /F 2>$null | Out-Null } catch {}
          $exitCode = 124
          try { $proc.WaitForExit(2000) | Out-Null } catch {}
          $stdOut = if ($outTask.IsCompleted) { $outTask.Result } else { '' }
          $stdErr = if ($errTask.IsCompleted) { $errTask.Result } else { '' }
          $outText = "$stdOut$stdErr`n[k-node] command timed out after ${timeoutSec}s"
        } else {
          $proc.WaitForExit()
          $exitCode = $proc.ExitCode
          $outText = $outTask.GetAwaiter().GetResult() + $errTask.GetAwaiter().GetResult()
        }
      } catch {
        $outText = $_.Exception.Message
      } finally {
        try { Remove-Item -LiteralPath $tmpCmd -Force -ErrorAction SilentlyContinue } catch {}
        try { Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue } catch {}
      }
      if ($outText.Length -gt 1MB) { $outText = $outText.Substring(0, 1MB) + "`n[k-node] output truncated at 1MB" }
      $outBytes = [Text.Encoding]::UTF8.GetBytes($outText)
      $rh = @{ Authorization = "Bearer $tok"; 'X-K-Id' = $jid; 'X-K-Status' = 'ok'; 'X-K-Exit' = "$exitCode" }
      for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
          Invoke-RestMethod -Method Post -Uri "$u/tunnel/result" -Headers $rh -Body $outBytes -ContentType 'application/octet-stream' -TimeoutSec 60 | Out-Null
          break
        } catch {
          $code = 0
          try { $code = [int]$_.Exception.Response.StatusCode } catch {}
          if ($code -in @(400, 401, 403, 404, 413)) { break }
          if ($attempt -lt 3) { Start-Sleep -Seconds $attempt }
        }
      }
    } -ArgumentList $Url, $Token, $id, $wd, $cmdBytes, $tSec
    $execJobs[$id] = $job

    Write-Host ("[k-node] {0} exec . (async timeout={1}s)" -f (Get-Date -Format HH:mm:ss), $tSec)
    return
  }

  $status = 'ok'; $exit = $null; $mtime = $null; $out = [byte[]]@()
  $allowRoot = ($op -in @('list', 'tree', 'glob', 'grep'))
  $rel = Get-SafeRel $p $allowRoot
  $target = if ($rel) { Join-Path $Root $rel } else { $Root }

  if ($null -eq $rel -or -not (Test-InsideRoot $target $Root $allowRoot)) {
    $status = 'error'
    $out = [Text.Encoding]::UTF8.GetBytes('path rejected (must stay inside node root)')
  } else {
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
          if ($fi.Length -gt 4MB) { throw "file too large (>4MB): $p" }
          $mtime = [DateTimeOffset]::new($fi.LastWriteTimeUtc).ToUnixTimeSeconds()
          $out = [IO.File]::ReadAllBytes($target)
        }
        'write' {
          $parent = Split-Path -Parent $target
          if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
          $bytes = if ($null -eq $bodyBytes) { [byte[]]@() } else { $bodyBytes }
          $tmpWrite = Join-Path $parent (".knode.tmp." + [Guid]::NewGuid().ToString('N'))
          try {
            [IO.File]::WriteAllBytes($tmpWrite, $bytes)
            Move-Item -LiteralPath $tmpWrite -Destination $target -Force
          } catch {
            try { Remove-Item -LiteralPath $tmpWrite -Force -ErrorAction SilentlyContinue } catch {}
            [IO.File]::WriteAllBytes($target, $bytes)
          }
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
          function Walk-Node([string]$dir, [string]$relWalk, [int]$depth, $lines, $ignore) {
            if ($depth -gt 4) { return }
            Get-ChildItem -LiteralPath $dir -Force | ForEach-Object {
              $name = $_.Name
              if ($name -match "[`t`n]") { return }
              $childRel = if ($relWalk) { "$relWalk/$name" } else { $name }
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
        'glob' {
          if (-not (Test-Path -LiteralPath $target -PathType Container)) { throw "not a directory: $p" }
          $pat = ([Text.Encoding]::UTF8.GetString($bodyBytes) -split "`r?`n")[0].Trim()
          if (-not $pat) { throw 'missing glob pattern' }
          $rx = Convert-GlobToRegex $pat
          $ignore = @('node_modules','.git','dist','.pnpm-store','.next','.turbo','coverage')
          $matches = New-Object System.Collections.Generic.List[string]
          function Walk-Glob([string]$dir, [string]$relWalk) {
            if ($matches.Count -ge 500) { return }
            Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue | ForEach-Object {
              if ($matches.Count -ge 500) { return }
              $name = $_.Name
              $childRel = if ($relWalk) { "$relWalk/$name" } else { $name }
              if ($_.PSIsContainer) {
                if ($ignore -notcontains $name) { Walk-Glob $_.FullName $childRel }
              } else {
                if ($rx.IsMatch($childRel)) { $matches.Add($childRel) }
              }
            }
          }
          Walk-Glob $target ''
          $out = [Text.Encoding]::UTF8.GetBytes(($matches -join "`n"))
        }
        'grep' {
          if (-not (Test-Path -LiteralPath $target)) { throw "path not found: $p" }
          $pat = [Text.Encoding]::UTF8.GetString($bodyBytes)
          if (-not $pat) { throw 'missing grep pattern' }
          $parts = $cwdRel -split ':', 4
          $cs = ($parts.Count -ge 1 -and $parts[0] -eq '1')
          $isRx = ($parts.Count -ge 2 -and $parts[1] -eq '1')
          $maxN = 100
          if ($parts.Count -ge 3) {
            $tmpMax = 0
            if ([int]::TryParse($parts[2], [ref]$tmpMax)) { $maxN = [Math]::Max(1, [Math]::Min(200, $tmpMax)) }
          }
          $uglob = if ($parts.Count -ge 4) { $parts[3] } else { '' }
          $globRx = if ($uglob) { Convert-GlobToRegex $uglob } else { $null }
          $rxOpts = [Text.RegularExpressions.RegexOptions]::None
          if (-not $cs) { $rxOpts = $rxOpts -bor [Text.RegularExpressions.RegexOptions]::IgnoreCase }
          $rxPat = if ($isRx) { $pat } else { [regex]::Escape($pat) }
          $matchRx = [regex]::new($rxPat, $rxOpts)
          $ignore = @('node_modules','.git','dist','.pnpm-store','.next','.turbo','coverage')
          $hits = New-Object System.Collections.Generic.List[string]

          function Scan-GrepFile([string]$fullFile, [string]$dispRel) {
            if ($hits.Count -ge $maxN) { return }
            $fi = Get-Item -LiteralPath $fullFile -ErrorAction SilentlyContinue
            if (-not $fi -or $fi.Length -gt 2MB) { return }
            if (Test-BinaryFile $fullFile) { return }
            try {
              $ln = 0
              foreach ($lineText in [IO.File]::ReadLines($fullFile)) {
                $ln++
                if ($matchRx.IsMatch($lineText)) {
                  $snip = if ($lineText.Length -gt 500) { $lineText.Substring(0, 500) } else { $lineText }
                  $hits.Add("${dispRel}:${ln}:${snip}")
                  if ($hits.Count -ge $maxN) { break }
                }
              }
            } catch {}
          }

          if (Test-Path -LiteralPath $target -PathType Leaf) {
            Scan-GrepFile $target (Split-Path -Leaf $target)
          } else {
            function Walk-Grep([string]$dir, [string]$relWalk) {
              if ($hits.Count -ge $maxN) { return }
              Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue | ForEach-Object {
                if ($hits.Count -ge $maxN) { return }
                $name = $_.Name
                $childRel = if ($relWalk) { "$relWalk/$name" } else { $name }
                if ($_.PSIsContainer) {
                  if ($ignore -notcontains $name) { Walk-Grep $_.FullName $childRel }
                } else {
                  if ($null -eq $globRx -or $globRx.IsMatch($childRel)) {
                    Scan-GrepFile $_.FullName $childRel
                  }
                }
              }
            }
            Walk-Grep $target ''
          }
          $out = [Text.Encoding]::UTF8.GetBytes(($hits -join "`n"))
        }
        default { throw "unknown op: $op" }
      }
    } catch {
      $status = 'error'
      $out = [Text.Encoding]::UTF8.GetBytes($_.Exception.Message)
    }
  }

  Write-Host ("[k-node] {0} {1} {2}" -f (Get-Date -Format HH:mm:ss), $op, $(if ($p) { $p } else { '.' }))
  & $sendResult $id $status $exit $mtime $out
}

function Invoke-WsSession {
  $wsBase = if ($Url -like 'https://*') { 'wss://' + $Url.Substring(8) } elseif ($Url -like 'http://*') { 'ws://' + $Url.Substring(7) } else { return 'unavailable' }
  $wsUri = [Uri]::new("$wsBase/tunnel/ws")
  $ws = [System.Net.WebSockets.ClientWebSocket]::new()
  $opened = $false
  try {
    $ws.Options.SetRequestHeader('Authorization', "Bearer $Token")
    $ws.Options.SetRequestHeader('X-K-Platform', 'Windows')
    $ws.Options.SetRequestHeader('X-K-Host', $HostB64)
    $ws.Options.KeepAliveInterval = [TimeSpan]::FromSeconds(20)

    $cts = [System.Threading.CancellationTokenSource]::new(15000)
    try {
      $ws.ConnectAsync($wsUri, $cts.Token).GetAwaiter().GetResult()
    } catch {
      return 'unavailable'
    } finally { $cts.Dispose() }

    $opened = $true
    Write-Host '[k-node] connected OK (ws)'

    $sendWsResult = {
      param([string]$rid, [string]$rst, $rexit, $rmtime, [byte[]]$rout)
      if ($ws.State -ne [System.Net.WebSockets.WebSocketState]::Open) {
        Send-TunnelHttpResult $rid $rst $rexit $rmtime $rout
        return
      }
      $payload = @{
        type     = 'result'
        id       = $rid
        ok       = ($rst -eq 'ok')
        exitCode = $rexit
        mtimeMs  = $rmtime
        body     = if ($rout -and $rout.Length -gt 0) { [Convert]::ToBase64String($rout) } else { '' }
      } | ConvertTo-Json -Compress
      $seg = [ArraySegment[byte]]::new([Text.Encoding]::UTF8.GetBytes($payload))
      try {
        $ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, [System.Threading.CancellationToken]::None).GetAwaiter().GetResult()
      } catch {
        Send-TunnelHttpResult $rid $rst $rexit $rmtime $rout
      }
    }

    $buf = New-Object byte[] 65536
    while ($ws.State -eq [System.Net.WebSockets.WebSocketState]::Open) {
      Invoke-ReapJobs
      $ms = [IO.MemoryStream]::new()
      try {
        do {
          $seg = [ArraySegment[byte]]::new($buf)
          $res = $ws.ReceiveAsync($seg, [System.Threading.CancellationToken]::None).GetAwaiter().GetResult()
          if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) {
            $cc = if ($ws.CloseStatus) { [int]$ws.CloseStatus } else { 0 }
            if ($cc -eq 4001) { return 'revoked' }
            if ($cc -eq 4009) { return 'superseded' }
            return 'dropped'
          }
          if ($res.Count -gt 0) { $ms.Write($buf, 0, $res.Count) }
        } while (-not $res.EndOfMessage)
        if ($res.MessageType -ne [System.Net.WebSockets.WebSocketMessageType]::Text) { continue }
        $txt = [Text.Encoding]::UTF8.GetString($ms.ToArray())
      } finally { $ms.Dispose() }

      $msg = $null
      try { $msg = $txt | ConvertFrom-Json } catch { continue }
      if ($null -eq $msg -or $msg.type -ne 'cmd') { continue }

      $bBytes = if ($msg.body) {
        try { [Convert]::FromBase64String([string]$msg.body) } catch { [byte[]]@() }
      } else { [byte[]]@() }
      $cPath = if ($null -ne $msg.path) { [string]$msg.path } else { '' }
      $cCwd = if ($null -ne $msg.cwd) { [string]$msg.cwd } else { '' }
      $cTimeout = if ($null -ne $msg.timeoutSec) { [string]$msg.timeoutSec } else { '120' }
      Invoke-NodeCommand ([string]$msg.id) ([string]$msg.op) $cPath $cCwd $cTimeout $bBytes $sendWsResult
    }
    return $(if ($opened) { 'dropped' } else { 'unavailable' })
  } catch {
    return $(if ($opened) { 'dropped' } else { 'unavailable' })
  } finally {
    try { $ws.Dispose() } catch {}
  }
}

Write-Host "[k-node] root=$Root"
Write-Host "[k-node] connecting to $Url (transport=$Transport) ..."

if ($Transport -ne 'poll') {
  while ($true) {
    $wsStatus = Invoke-WsSession
    if ($wsStatus -eq 'revoked') {
      if ($UsedSaved) {
        try { Remove-Item -LiteralPath $CredFile -Force } catch {}
        Write-Host '[k-node] saved credential rejected (WS 4001) - removed. Copy a fresh connect command and run again.'
      } else {
        Write-Host '[k-node] auth rejected (WS 4001) - token revoked/invalid? Copy a fresh command.'
      }
      exit 1
    }
    if ($wsStatus -eq 'superseded') {
      Write-Host '[k-node] superseded by another connection on this node - backing off 15s (stop duplicate client)'
      Start-Sleep -Seconds 15
      continue
    }
    if ($wsStatus -eq 'dropped') {
      Write-Host '[k-node] WS connection dropped, reconnecting...'
      Start-Sleep -Seconds 2
      continue
    }
    if ($Transport -eq 'ws') {
      Write-Host '[k-node] WS connection failed, retrying...'
      Start-Sleep -Seconds 3
      continue
    }
    Write-Host '[k-node] WS unavailable - falling back to HTTP long-poll'
    break
  }
}

$connected = $false
$sendHttpResult = {
  param([string]$rid, [string]$rst, $rexit, $rmtime, [byte[]]$rout)
  Send-TunnelHttpResult $rid $rst $rexit $rmtime $rout
}

while ($true) {
  Invoke-ReapJobs

  $r = $null
  try {
    $r = Invoke-WebRequest -Uri "$Url/tunnel/poll" -Headers $pollHeaders -TimeoutSec 40 -UseBasicParsing -MaximumRedirection 0
  } catch {
    $code = 0
    try { $code = [int]$_.Exception.Response.StatusCode } catch {}
    if ($code -eq 401 -or $code -eq 403) {
      if ($UsedSaved) {
        try { Remove-Item -LiteralPath $CredFile -Force } catch {}
        Write-Host "[k-node] saved credential rejected (HTTP $code) - removed. Copy a fresh connect command and run again."
      } else {
        Write-Host "[k-node] auth rejected (HTTP $code) - token revoked/invalid? Copy a fresh command."
      }
      exit 1
    }
    if ($code -eq 409) {
      Write-Host '[k-node] superseded by another connection on this node - backing off 15s (stop duplicate client)'
      $connected = $false
      Start-Sleep -Seconds 15
      continue
    }
    if ($code -eq 429) {
      Write-Host '[k-node] rate limited (HTTP 429) - backing off 15s'
      $connected = $false
      Start-Sleep -Seconds 15
      continue
    }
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

  if ($r.StatusCode -eq 204) { if (-not $connected) { Write-Host '[k-node] connected OK'; $connected = $true }; continue }
  if ($r.StatusCode -ne 200) { Start-Sleep -Seconds 3; continue }
  if (-not $connected) { Write-Host '[k-node] connected OK'; $connected = $true }

  $id = Get-Hdr $r.Headers 'X-K-Id'
  $op = Get-Hdr $r.Headers 'X-K-Op'
  if (-not $id) { continue }
  $p = ''; $cwdRel = ''
  $pB64 = Get-Hdr $r.Headers 'X-K-Path'
  $cB64 = Get-Hdr $r.Headers 'X-K-Cwd'
  if ($pB64) { try { $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($pB64)) } catch {} }
  if ($cB64) { try { $cwdRel = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($cB64)) } catch {} }
  $tRaw = Get-Hdr $r.Headers 'X-K-Timeout'
  $bodyBytes = $r.Content
  if ($null -eq $bodyBytes) { $bodyBytes = [byte[]]@() }
  if ($bodyBytes -is [string]) { $bodyBytes = [Text.Encoding]::UTF8.GetBytes($bodyBytes) }

  Invoke-NodeCommand $id $op $p $cwdRel $tRaw $bodyBytes $sendHttpResult
}
