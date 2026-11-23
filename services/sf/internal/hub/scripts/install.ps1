$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Hub = if ($env:SF_HUB) { $env:SF_HUB.Trim().TrimEnd("/") } else { "" }
$Token = if ($env:SF_TOKEN) { $env:SF_TOKEN.Trim() } else { "" }
$CfId = if ($env:SF_CF_CLIENT_ID) { $env:SF_CF_CLIENT_ID.Trim() } else { "" }
$CfSecret = if ($env:SF_CF_CLIENT_SECRET) { $env:SF_CF_CLIENT_SECRET.Trim() } else { "" }

if (-not $Hub -or -not $Token) {
    throw "SF_HUB and SF_TOKEN environment variables are required."
}
if ($CfId.StartsWith("<") -or $CfSecret.StartsWith("<")) {
    throw "Replace <CF_CLIENT_ID> and <CF_CLIENT_SECRET> placeholders before running."
}

$Headers = @{
    "Authorization" = "Bearer $Token"
}
if ($CfId -and $CfSecret) {
    $Headers["CF-Access-Client-Id"] = $CfId
    $Headers["CF-Access-Client-Secret"] = $CfSecret
}

$Asset = "sf-windows-amd64.exe"
$BinUrl = "$Hub/dl/$Asset"
$SumUrl = "$Hub/dl/SHA256SUMS.txt"

$InstallDir = Join-Path $HOME ".local\bin"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$Target = Join-Path $InstallDir "sf.exe"

$TmpFile = Join-Path $env:TEMP ("sf-install-" + [Guid]::NewGuid().ToString("N") + ".exe")
try {
    Write-Host "Downloading $Asset from $BinUrl..."
    Invoke-WebRequest -Uri $BinUrl -Headers $Headers -OutFile $TmpFile -UseBasicParsing
    $SumsText = [string](Invoke-RestMethod -Uri $SumUrl -Headers $Headers -UseBasicParsing)

    $WantSum = ""
    foreach ($line in ($SumsText -split "`n")) {
        $trimmed = $line.Trim()
        if (-not $trimmed) { continue }
        $parts = $trimmed -split "\s+"
        if ($parts.Length -ge 2) {
            $name = $parts[1].TrimStart("*")
            if ($name -eq $Asset -or [System.IO.Path]::GetFileName($name) -eq $Asset) {
                $WantSum = $parts[0].ToLowerInvariant()
                break
            }
        }
    }
    if (-not $WantSum) {
        throw "Checksum entry for $Asset missing in SHA256SUMS.txt"
    }

    $GotSum = (Get-FileHash -Algorithm SHA256 -Path $TmpFile).Hash.ToLowerInvariant()
    if ($GotSum -ne $WantSum) {
        throw "Checksum mismatch for $Asset (got $GotSum, want $WantSum)"
    }

    Get-Process -Name sf -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
    if (Test-Path $Target) {
        $OldTarget = "$Target.old"
        Remove-Item -Force -Path $OldTarget -ErrorAction SilentlyContinue
        try {
            Move-Item -Force -Path $Target -Destination $OldTarget -ErrorAction Stop
        } catch {
            # ignore if already removed
        }
    }
    Move-Item -Force -Path $TmpFile -Destination $Target
} finally {
    if (Test-Path $TmpFile) { Remove-Item -Force $TmpFile -ErrorAction SilentlyContinue }
}

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not $UserPath) { $UserPath = "" }
if ($UserPath -notlike "*$InstallDir*") {
    $NewPath = if ($UserPath.TrimEnd(";") -eq "") { $InstallDir } else { "$($UserPath.TrimEnd(';'));$InstallDir" }
    [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
    $env:Path = "$env:Path;$InstallDir"
}

Write-Host "Installed verified sf.exe -> $Target"
& $Target join
