#!/usr/bin/env pwsh
<#
.SYNOPSIS
  一键打包 ClawMinions Tauri 桌面版（Windows 绿色便携版 / 可选 NSIS 安装包）
.EXAMPLE
  pwsh ./desktop/scripts/package/build-desktop.ps1
  pwsh ./desktop/scripts/package/build-desktop.ps1 -Slim
  pwsh ./desktop/scripts/package/build-desktop.ps1 -Installer
#>
param(
  [switch]$Slim,
  [switch]$Installer,
  [switch]$NoArchive
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$nodeArgs = @((Join-Path $scriptDir 'build-desktop.mjs'))

if ($Slim) { $nodeArgs += '--no-embed-node' }
if ($Installer) { $nodeArgs += '--installer' }
if ($NoArchive) { $nodeArgs += '--no-archive' }

& node @nodeArgs
exit $LASTEXITCODE
