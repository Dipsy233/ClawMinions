# One-click Windows build & release wrapper for ClawMinions
param(
  [switch]$SkipCheck,
  [switch]$SkipSmoke,
  [switch]$NoArchive,
  [switch]$Install,
  [ValidateSet("", "bun", "node")]
  [string]$Compiler = "",
  [string]$OutDir = ""
)
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$NodeArgs = @((Join-Path $RepoRoot "scripts\package\dist.mjs"))
if ($SkipCheck) { $NodeArgs += "--skip-check" }
if ($SkipSmoke) { $NodeArgs += "--skip-smoke" }
if ($NoArchive) { $NodeArgs += "--no-archive" }
if ($Install)   { $NodeArgs += "--install" }
if ($Compiler)  { $NodeArgs += "--compiler=$Compiler" }
if ($OutDir)    { $NodeArgs += "--out=$OutDir" }

& node @NodeArgs
exit $LASTEXITCODE
