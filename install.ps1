# Self-contained installer for glade-board on Windows (x64 & arm64).
# Downloads a SHA-256 verified GitHub Release archive containing the native
# `glade-board.exe` binary and its bundled Node.js 24 LTS runtime -- no system
# Node.js or npm required.
#
# Usage:
#   irm https://raw.githubusercontent.com/gladeai/glade-board/main/install.ps1 | iex
#
# Optional environment overrides:
#   $env:GLADE_BOARD_VERSION          Pin a strict semver release (e.g. 0.5.0)
#   $env:GLADE_BOARD_HOME             Managed install root (default: %LOCALAPPDATA%\glade-board)
#   $env:GLADE_BOARD_BIN_DIR          Launcher directory (default: %LOCALAPPDATA%\glade-board\bin)
#   $env:GLADE_BOARD_RELEASE_BASE_URL Override release base URL (supports file:// for testing)
#   $env:GLADE_BOARD_REPO             GitHub repo slug (default: gladeai/glade-board)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Write-Log([string]$Message) {
  Write-Host "[glade-board] $Message"
}

function Test-StrictSemver([string]$Value) {
  return $Value -match '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$'
}

function Get-PlatformKey {
  $arch = $null
  try {
    $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
  } catch {
    $arch = $env:PROCESSOR_ARCHITECTURE
  }
  switch -Regex ($arch) {
    '^(X64|AMD64)$' { return 'win32-x64' }
    '^Arm64$'       { return 'win32-arm64' }
    default         { throw "Unsupported Windows CPU architecture: $arch" }
  }
}

function Fetch-File([string]$Url, [string]$DestPath) {
  if ($Url.StartsWith('file://', [System.StringComparison]::OrdinalIgnoreCase)) {
    $srcPath = ([System.Uri]$Url).LocalPath
    Copy-Item -LiteralPath $srcPath -Destination $DestPath -Force
    return
  }
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest -Uri $Url -OutFile $DestPath -UseBasicParsing -Headers @{ 'User-Agent' = 'glade-board-installer' }
}

function Resolve-Version([string]$Repo, [string]$BaseUrl, [string]$DefaultBaseUrl, [string]$TempDir) {
  if ($env:GLADE_BOARD_VERSION) {
    $v = $env:GLADE_BOARD_VERSION.Trim().TrimStart('v')
    if (-not (Test-StrictSemver $v)) {
      throw "Invalid GLADE_BOARD_VERSION '$($env:GLADE_BOARD_VERSION)': expected strict major.minor.patch (e.g. 0.5.0)."
    }
    return $v
  }

  $trimmedBase = $BaseUrl.TrimEnd('/')
  if ($trimmedBase -ne $DefaultBaseUrl) {
    foreach ($meta in @('latest.json', 'LATEST')) {
      $metaPath = Join-Path $TempDir $meta
      try {
        Fetch-File "$trimmedBase/$meta" $metaPath
        $raw = (Get-Content -LiteralPath $metaPath -Raw).Trim()
        try {
          $parsed = $raw | ConvertFrom-Json
          foreach ($k in @('version', 'tag_name', 'tagName')) {
            if ($parsed.PSObject.Properties[$k] -and $parsed.$k) {
              $cand = ([string]$parsed.$k).Trim().TrimStart('v')
              if (Test-StrictSemver $cand) { return $cand }
            }
          }
        } catch {
          $cand = $raw.TrimStart('v')
          if (Test-StrictSemver $cand) { return $cand }
        }
      } catch {
        # try next metadata candidate
      }
    }
    throw "Could not resolve latest version from $trimmedBase. Set `$env:GLADE_BOARD_VERSION."
  }

  $apiPath = Join-Path $TempDir 'latest.json'
  Fetch-File "https://api.github.com/repos/$Repo/releases/latest" $apiPath
  $json = Get-Content -LiteralPath $apiPath -Raw | ConvertFrom-Json
  $tag = ([string]$json.tag_name).Trim().TrimStart('v')
  if (-not (Test-StrictSemver $tag)) {
    throw "Could not parse strict semver from latest GitHub release tag '$($json.tag_name)'."
  }
  return $tag
}

function Add-UserPathEntry([string]$Dir) {
  $current = [Environment]::GetEnvironmentVariable('Path', 'User')
  $parts = @()
  if ($current) {
    $parts = @($current.Split(';') | Where-Object { $_.Trim().Length -gt 0 })
  }
  $normTarget = $Dir.TrimEnd('\')
  $alreadyPresent = $false
  foreach ($p in $parts) {
    if ($p.TrimEnd('\').Equals($normTarget, [System.StringComparison]::OrdinalIgnoreCase)) {
      $alreadyPresent = $true
      break
    }
  }
  if (-not $alreadyPresent) {
    $next = if ($parts.Count -gt 0) { ($parts + $Dir) -join ';' } else { $Dir }
    [Environment]::SetEnvironmentVariable('Path', $next, 'User')
    if (-not (($env:Path -split ';') | Where-Object { $_.TrimEnd('\').Equals($normTarget, [System.StringComparison]::OrdinalIgnoreCase) })) {
      $env:Path = "$Dir;$env:Path"
    }
    return $true
  }
  return $false
}

$Repo = if ($env:GLADE_BOARD_REPO) { $env:GLADE_BOARD_REPO } else { 'gladeai/glade-board' }
$DefaultBaseUrl = "https://github.com/$Repo/releases/download"
$BaseUrl = if ($env:GLADE_BOARD_RELEASE_BASE_URL) { $env:GLADE_BOARD_RELEASE_BASE_URL } else { $DefaultBaseUrl }
$LocalAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\Local' }
$AppData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $HOME 'AppData\Roaming' }
$RootDir = if ($env:GLADE_BOARD_HOME) { $env:GLADE_BOARD_HOME } else { Join-Path $LocalAppData 'glade-board' }
$BinDir = if ($env:GLADE_BOARD_BIN_DIR) { $env:GLADE_BOARD_BIN_DIR } else { Join-Path $RootDir 'bin' }
$TargetsToml = if ($env:AGENT_DELEGATION_CONFIG) { $env:AGENT_DELEGATION_CONFIG } else { Join-Path $AppData 'agent-delegation\targets.toml' }

$Platform = Get-PlatformKey
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("glade-board-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

try {
  $Version = Resolve-Version -Repo $Repo -BaseUrl $BaseUrl -DefaultBaseUrl $DefaultBaseUrl -TempDir $TempDir
  $ArchiveName = "glade-board-v$Version-$Platform.zip"
  $ReleaseDirUrl = "$($BaseUrl.TrimEnd('/'))/v$Version"
  $ArchivePath = Join-Path $TempDir $ArchiveName
  $SumsPath = Join-Path $TempDir 'SHA256SUMS'

  Write-Log "Installing glade-board v$Version ($Platform)..."
  Fetch-File "$ReleaseDirUrl/SHA256SUMS" $SumsPath
  Fetch-File "$ReleaseDirUrl/$ArchiveName" $ArchivePath

  $ExpectedSha = $null
  foreach ($line in (Get-Content -LiteralPath $SumsPath)) {
    if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
      if ($Matches[2] -eq $ArchiveName) {
        $ExpectedSha = $Matches[1].ToLowerInvariant()
        break
      }
    }
  }
  if (-not $ExpectedSha) {
    throw "No SHA-256 entry found for $ArchiveName in SHA256SUMS."
  }

  $ActualSha = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ActualSha -ne $ExpectedSha) {
    throw "SHA-256 mismatch for ${ArchiveName}: expected $ExpectedSha, got $ActualSha"
  }
  Write-Log "Verified SHA-256 ($ActualSha)"

  $VersionsDir = Join-Path $RootDir 'versions'
  New-Item -ItemType Directory -Path $VersionsDir -Force | Out-Null
  New-Item -ItemType Directory -Path $BinDir -Force | Out-Null

  $Nonce = [System.Guid]::NewGuid().ToString('N').Substring(0, 8)
  $StagingDir = Join-Path $VersionsDir ".staging-$Version-$Nonce"
  $TargetDir = Join-Path $VersionsDir $Version

  Expand-Archive -LiteralPath $ArchivePath -DestinationPath $StagingDir -Force

  $ExtractedRoot = $StagingDir
  if (-not (Test-Path -LiteralPath (Join-Path $ExtractedRoot 'bin\glade-board.exe'))) {
    $childDirs = @(Get-ChildItem -LiteralPath $StagingDir -Directory)
    if ($childDirs.Count -eq 1 -and (Test-Path -LiteralPath (Join-Path $childDirs[0].FullName 'bin\glade-board.exe'))) {
      $ExtractedRoot = $childDirs[0].FullName
    }
  }

  $StagedBin = Join-Path $ExtractedRoot 'bin\glade-board.exe'
  $StagedNode = Join-Path $ExtractedRoot 'runtime\node.exe'
  $StagedCli = Join-Path $ExtractedRoot 'runtime\cli.mjs'
  if (-not (Test-Path -LiteralPath $StagedBin))  { throw 'Archive is missing bin\glade-board.exe' }
  if (-not (Test-Path -LiteralPath $StagedNode)) { throw 'Archive is missing runtime\node.exe' }
  if (-not (Test-Path -LiteralPath $StagedCli))  { throw 'Archive is missing runtime\cli.mjs' }

  $prevDispatched = $env:GLADE_BOARD_DISPATCHED
  $env:GLADE_BOARD_DISPATCHED = '1'
  try {
    $verOut = (& $StagedBin --version 2>&1) -join ' '
  } finally {
    if ($null -eq $prevDispatched) { Remove-Item Env:GLADE_BOARD_DISPATCHED -ErrorAction SilentlyContinue }
    else { $env:GLADE_BOARD_DISPATCHED = $prevDispatched }
  }
  if ($verOut -notlike "*$Version*") {
    throw "Staged binary failed --version verification (expected $Version, got: $verOut)"
  }

  $BackupDir = $null
  if (Test-Path -LiteralPath $TargetDir) {
    $BackupDir = Join-Path $VersionsDir ".backup-$Version-$Nonce"
    Move-Item -LiteralPath $TargetDir -Destination $BackupDir -Force
  }
  Move-Item -LiteralPath $ExtractedRoot -Destination $TargetDir -Force
  if ($ExtractedRoot -ne $StagingDir -and (Test-Path -LiteralPath $StagingDir)) {
    Remove-Item -LiteralPath $StagingDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ($BackupDir -and (Test-Path -LiteralPath $BackupDir)) {
    Remove-Item -LiteralPath $BackupDir -Recurse -Force -ErrorAction SilentlyContinue
  }

  $BinaryPath = Join-Path $TargetDir 'bin\glade-board.exe'
  $NodePath = Join-Path $TargetDir 'runtime\node.exe'
  $CliPath = Join-Path $TargetDir 'runtime\cli.mjs'
  $InstalledAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')

  $StateObj = [ordered]@{
    schemaVersion = 2
    version       = $Version
    origin        = 'managed'
    binaryPath    = $BinaryPath
    nodePath      = $NodePath
    cliPath       = $CliPath
    installedAt   = $InstalledAt
  }
  $StateTmp = Join-Path $RootDir ".current.json.tmp.$Nonce"
  $StateJson = ($StateObj | ConvertTo-Json -Depth 4) + "`n"
  # Write UTF-8 without BOM so Rust serde_json and Node JSON.parse read current.json cleanly on PS 5.1.
  [System.IO.File]::WriteAllText($StateTmp, $StateJson, (New-Object System.Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $StateTmp -Destination (Join-Path $RootDir 'current.json') -Force

  # Install outer native glade-board.exe (and GUI-subsystem glade-boardw.exe)
  # launchers using Windows rename-aside so upgrading while an existing launcher
  # is running never fails with EBUSY.
  $LauncherPath = Join-Path $BinDir 'glade-board.exe'
  foreach ($binEntry in @(
    @{ Src = $BinaryPath; Name = 'glade-board.exe'; Required = $true },
    @{ Src = (Join-Path $TargetDir 'bin\glade-boardw.exe'); Name = 'glade-boardw.exe'; Required = $false }
  )) {
    if (-not (Test-Path -LiteralPath $binEntry.Src)) {
      if ($binEntry.Required) { throw "Missing extracted binary: $($binEntry.Src)" }
      continue
    }
    $destPath = Join-Path $BinDir $binEntry.Name
    $tmpPath = Join-Path $BinDir (".$($binEntry.Name).tmp.$Nonce")
    $oldPath = Join-Path $BinDir "$($binEntry.Name).old"
    Copy-Item -LiteralPath $binEntry.Src -Destination $tmpPath -Force
    if (Test-Path -LiteralPath $oldPath) {
      Remove-Item -LiteralPath $oldPath -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $destPath) {
      Move-Item -LiteralPath $destPath -Destination $oldPath -Force
    }
    Move-Item -LiteralPath $tmpPath -Destination $destPath -Force
    Remove-Item -LiteralPath $oldPath -Force -ErrorAction SilentlyContinue
  }

  # Clean up legacy 0.4.0 .cmd / .ps1 / .vbs shims cleanly without touching targets.toml.
  foreach ($legacy in @('glade-board.cmd', 'glade-board.ps1', 'supervisor.vbs')) {
    $legacyPath = Join-Path $BinDir $legacy
    if (Test-Path -LiteralPath $legacyPath) {
      Remove-Item -LiteralPath $legacyPath -Force -ErrorAction SilentlyContinue
    }
  }

  $pathAdded = Add-UserPathEntry $BinDir
  Write-Log "Installed glade-board v$Version -> $TargetDir"
  Write-Log "Launcher: $LauncherPath"
  if ($pathAdded) {
    Write-Log "Added $BinDir to your User PATH. Open a fresh terminal if 'glade-board' is not yet recognized."
  }

  if (Test-Path -LiteralPath $TargetsToml) {
    Write-Log "Existing targets.toml preserved at $TargetsToml."
    Write-Log "Next: run 'glade-board status' (or 'glade-board setup' if upgrading from 0.4.0 to refresh the login service)."
  } else {
    Write-Log "Next: run 'glade-board setup' to configure targets.toml and start the background login service."
  }
} finally {
  if (Test-Path -LiteralPath $TempDir) {
    Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
