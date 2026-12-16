# Install ClawMinions (`clawminions`) into ~/.clawminions/bin and initialize ~/.clawminions directories
param(
  [switch]$NoPathUpdate,
  [string]$StageDir = ""
)
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$ClawHome = if ($env:CLAWMINIONS_DIR) { $env:CLAWMINIONS_DIR } else { Join-Path $HOME ".clawminions" }
$BinDir = Join-Path $ClawHome "bin"

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
foreach ($sub in @("models", "plugins", "mcp", "skills")) {
  New-Item -ItemType Directory -Force -Path (Join-Path $ClawHome $sub) | Out-Null
}

$ReleaseDir = if ($StageDir) { $StageDir } else { Join-Path $RepoRoot "release\clawminions-windows-x64" }
$BundleFile = Join-Path $RepoRoot "dist\bundle\clawminions.mjs"

if ((Test-Path (Join-Path $ReleaseDir "clawminions.exe")) -or (Test-Path (Join-Path $ReleaseDir "clawminions.cmd"))) {
  Copy-Item -Recurse -Force "$ReleaseDir\*" $BinDir
} else {
  if (-not (Test-Path $BundleFile)) {
    Push-Location $RepoRoot
    try { npm run build } finally { Pop-Location }
  }
  Copy-Item -Force $BundleFile (Join-Path $BinDir "clawminions.mjs")
  $CmdContent = "@echo off`r`nnode `"%~dp0clawminions.mjs`" %*`r`n"
  Set-Content -Path (Join-Path $BinDir "clawminions.cmd") -Value $CmdContent -Encoding ASCII
}

if (-not $NoPathUpdate) {
  $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not $UserPath) { $UserPath = "" }
  $Parts = $UserPath -split ";" | Where-Object { $_ -ne "" }
  if ($Parts -notcontains $BinDir) {
    $NewPath = ($Parts + $BinDir) -join ";"
    [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
    Write-Host "Added $BinDir to User PATH (restart terminal to take effect)."
  }
}

Write-Host "ClawMinions installed to $BinDir"
Write-Host "Global config directory: $ClawHome"
