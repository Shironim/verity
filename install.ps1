# ==============================================================================
# Verity Standalone Binary Installer (Windows PowerShell)
# https://github.com/Shironim/verity
# ==============================================================================

[CmdletBinding()]
param (
    [string]$Version = $(if ($env:VERITY_VERSION) { $env:VERITY_VERSION } else { $env:VERSION }),
    [string]$InstallDir = $env:VERITY_INSTALL_DIR,
    [string]$Repo = $(if ($env:VERITY_REPO) { $env:VERITY_REPO } else { "Shironim/verity" })
)

$ErrorActionPreference = "Stop"
$BinaryName = "verity.exe"

function Write-Info {
    param([string]$Message)
    Write-Host "[info] " -ForegroundColor Cyan -NoNewline
    Write-Host $Message
}

function Write-Success {
    param([string]$Message)
    Write-Host "[success] " -ForegroundColor Green -NoNewline
    Write-Host $Message -ForegroundColor White
}

function Write-Warn {
    param([string]$Message)
    Write-Host "[warn] " -ForegroundColor Yellow -NoNewline
    Write-Host $Message
}

function Write-Err {
    param([string]$Message)
    Write-Host "[error] " -ForegroundColor Red -NoNewline
    Write-Host $Message
    exit 1
}

$Arch = if ([System.Environment]::Is64BitOperatingSystem) { "x64" } else { "x86" }
if ($Arch -ne "x64") {
    Write-Err "Verity only supports 64-bit Windows architectures (x64)."
}

$Target = "verity-windows-x64.exe"
Write-Info "Detected Windows x64 architecture (target: $Target)"

if ($Version) {
    $BaseUrl = "https://github.com/$Repo/releases/download/$Version"
    Write-Info "Installing specified version: $Version"
} else {
    $BaseUrl = "https://github.com/$Repo/releases/latest/download"
    Write-Info "Fetching latest release from GitHub..."
}

$DownloadUrl = "$BaseUrl/$Target"
$ChecksumUrl = "$BaseUrl/checksums.txt"

if (-not $InstallDir) {
    $InstallDir = Join-Path $env:LOCALAPPDATA "Programs\verity"
}

if (-not (Test-Path $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}

$TargetFile = Join-Path $InstallDir $BinaryName
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ([System.Guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

try {
    $TempBin = Join-Path $TempDir $BinaryName
    $TempChecksums = Join-Path $TempDir "checksums.txt"
    Write-Info "Downloading $Target..."

    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $DownloadUrl -OutFile $TempBin -UseBasicParsing
    Invoke-WebRequest -Uri $ChecksumUrl -OutFile $TempChecksums -UseBasicParsing

    Write-Info "Verifying SHA256 checksum..."
    $ChecksumContent = Get-Content $TempChecksums
    $Match = $ChecksumContent | Where-Object { $_ -match ([regex]::Escape($Target) + "$") } | Select-Object -First 1
    if (-not $Match) {
        Write-Err "Missing SHA-256 checksum entry for $Target."
    }
    $ExpectedHash = ($Match -split '\s+')[0].Trim().ToLower()
    $ActualHash = (Get-FileHash -Path $TempBin -Algorithm SHA256).Hash.ToLower()
    if ($ExpectedHash -ne $ActualHash) {
        Write-Err "Checksum verification failed! Expected: $ExpectedHash, Actual: $ActualHash"
    }
    Write-Info "Checksum verified: $ActualHash"

    Move-Item -Path $TempBin -Destination $TargetFile -Force
} finally {
    if (Test-Path $TempDir) {
        Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$UserPath = [System.Environment]::GetEnvironmentVariable("Path", [System.EnvironmentVariableTarget]::User)
$PathEntries = $UserPath -split ';' | Where-Object { $_ -ne "" }

if ($PathEntries -notcontains $InstallDir) {
    Write-Info "Adding $InstallDir to User PATH..."
    $NewPath = if ($UserPath) { "$UserPath;$InstallDir" } else { $InstallDir }
    [System.Environment]::SetEnvironmentVariable("Path", $NewPath, [System.EnvironmentVariableTarget]::User)
    $env:Path = "$env:Path;$InstallDir"
    Write-Warn "Note: Newly opened terminal windows will automatically recognize 'verity'."
}

Write-Host ""
Write-Success "Verity successfully installed at: $TargetFile"

try {
    $VersionOutput = & $TargetFile --version
    Write-Host "       $VersionOutput" -ForegroundColor Gray
} catch {
    # Non-blocking if execution fails in restricted PowerShell session
}

Write-Host ""
Write-Host "Quick Start:" -ForegroundColor White
Write-Host "  1. Run 'verity init' in your project root to set up invariants, skills, and hooks."
Write-Host "  2. Configure MCP server command: 'verity mcp'"
Write-Host ""
