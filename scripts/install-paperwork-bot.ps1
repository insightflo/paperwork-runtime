# Download the prebuilt Paperwork personal endpoint bot, verify its SHA-256,
# install it, and optionally run the one-command pairing setup.
[CmdletBinding()]
param(
  [string]$Server,
  [string]$Name,
  [string[]]$Folder,
  [Alias('PairCode')][string]$Code,
  [string]$Version,
  [string]$BaseUrl,
  [string]$BinDir,
  [switch]$NoService,
  [switch]$NoLoad
)

$ErrorActionPreference = 'Stop'

if (-not $Server) { $Server = $env:PAPERWORK_SERVER_URL }
if (-not $Name) { $Name = $env:PAPERWORK_BOT_NAME }
if (-not $Code) { $Code = $env:PAPERWORK_PAIR_CODE }
if (-not $Version) { $Version = $env:PAPERWORK_BOT_VERSION }
if (-not $BaseUrl) { $BaseUrl = $env:PAPERWORK_BOT_BASE_URL }
if (-not $BinDir) { $BinDir = $env:PAPERWORK_BOT_BIN_DIR }
if ((-not $Folder -or $Folder.Count -eq 0) -and $env:PAPERWORK_BOT_FOLDER) {
  $Folder = @($env:PAPERWORK_BOT_FOLDER)
}

$arch = $env:PROCESSOR_ARCHITEW6432
if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
if (-not $arch) { $arch = '' }
switch ($arch.ToUpperInvariant()) {
  'ARM64' { $target = 'aarch64-pc-windows-msvc' }
  'AMD64' { $target = 'x86_64-pc-windows-msvc' }
  default { throw "unsupported Windows processor architecture: $arch" }
}
$archiveName = "paperwork-bot-$target.zip"

if (-not $BaseUrl) {
  if ($Version) {
    $BaseUrl = "https://github.com/insightflo/paperwork-runtime/releases/download/$Version"
  } else {
    $BaseUrl = 'https://github.com/insightflo/paperwork-runtime/releases/latest/download'
  }
}
$BaseUrl = $BaseUrl.TrimEnd('/')
$isLocalHttpBase = $BaseUrl -match '^http://(127\.0\.0\.1|localhost)(:\d+)?(/.*)?$'
if (-not ($BaseUrl -match '^https://' -or $BaseUrl -match '^file://' -or $isLocalHttpBase)) {
  throw 'base url must use https:// (or file://, http://127.0.0.1, or http://localhost for local dev)'
}

if (-not $BinDir) {
  if (-not $env:LOCALAPPDATA) { throw 'LOCALAPPDATA is not set; pass -BinDir' }
  $BinDir = Join-Path $env:LOCALAPPDATA 'Paperwork\bin'
}

$tmpBin = $null
$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('paperwork-bot-install-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null

function Get-ExpectedSha256 {
  param([string]$SumsPath, [string]$FileName)
  foreach ($line in Get-Content -LiteralPath $SumsPath) {
    if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$' -and $Matches[2] -eq $FileName) {
      return $Matches[1].ToLowerInvariant()
    }
  }
  return $null
}

function Add-UserPathIfMissing {
  param([string]$Directory)
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $parts = @()
  if ($userPath) { $parts = @($userPath -split ';' | Where-Object { $_ -ne '' }) }
  if ($parts -notcontains $Directory) {
    $newPath = if ($userPath) { "$userPath;$Directory" } else { $Directory }
    [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
  }
  $sessionParts = @($env:Path -split ';' | Where-Object { $_ -ne '' })
  if ($sessionParts -notcontains $Directory) { $env:Path = "$env:Path;$Directory" }
}

function Format-ExternalArg {
  param([string]$Value)
  return '"' + ($Value -replace '"', '\"') + '"'
}

try {
  $zipPath = Join-Path $tempRoot $archiveName
  $sumsPath = Join-Path $tempRoot 'SHA256SUMS.txt'
  Write-Host "==> downloading $archiveName"
  Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/$archiveName" -OutFile $zipPath
  Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $sumsPath

  $expected = Get-ExpectedSha256 -SumsPath $sumsPath -FileName $archiveName
  if (-not $expected) { throw "SHA256SUMS.txt has no SHA-256 entry for $archiveName" }
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $zipPath).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "SHA-256 mismatch for $archiveName; refusing to extract" }

  $extractDir = Join-Path $tempRoot 'extract'
  Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
  $extracted = Join-Path $extractDir 'paperwork-bot.exe'
  if (-not (Test-Path -LiteralPath $extracted -PathType Leaf)) {
    throw 'verified archive does not contain paperwork-bot.exe'
  }

  New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
  $binPath = Join-Path $BinDir 'paperwork-bot.exe'
  $tmpBin = Join-Path $BinDir ".paperwork-bot.$PID.tmp.exe"
  Copy-Item -LiteralPath $extracted -Destination $tmpBin -Force
  Move-Item -Force $tmpBin $binPath
  Add-UserPathIfMissing -Directory $BinDir
  Write-Host "==> installed $binPath"

  if ($Server -and $Code) {
    $setupArgs = @('setup', '--server', $Server, '--code', $Code)
    if ($Name) { $setupArgs += '--name'; $setupArgs += $Name }
    foreach ($item in @($Folder)) {
      if ($item) { $setupArgs += '--folder'; $setupArgs += $item }
    }
    if ($NoService) { $setupArgs += '--no-service' }
    if ($NoLoad) { $setupArgs += '--no-load' }
    Write-Host '==> pairing and configuring endpoint'
    & $binPath @setupArgs
    if ($LASTEXITCODE -ne 0) { throw "paperwork-bot setup failed with exit code $LASTEXITCODE" }
  } else {
    $serverArg = if ($Server) { $Server } else { '<paperwork-server-url>' }
    $codeArg = if ($Code) { $Code } else { '<6-character-pairing-code>' }
    $hint = @((Format-ExternalArg $binPath), 'setup', '--server', (Format-ExternalArg $serverArg), '--code', (Format-ExternalArg $codeArg))
    if ($Name) { $hint += '--name'; $hint += (Format-ExternalArg $Name) }
    foreach ($item in @($Folder)) {
      if ($item) { $hint += '--folder'; $hint += (Format-ExternalArg $item) }
    }
    if ($NoService) { $hint += '--no-service' }
    if ($NoLoad) { $hint += '--no-load' }
    Write-Host ('Next step: ' + ($hint -join ' '))
  }
} finally {
  if ($tmpBin -and (Test-Path -LiteralPath $tmpBin)) { Remove-Item -LiteralPath $tmpBin -Force }
  if (Test-Path -LiteralPath $tempRoot) { Remove-Item -LiteralPath $tempRoot -Recurse -Force }
}
