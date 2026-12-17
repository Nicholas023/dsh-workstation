#Requires -Version 5.1
<#
.SYNOPSIS
  Install the dsh-workstation bundle next to a private DSH home, without touching any
  other installation.

.DESCRIPTION
  Target layout:

    D:\dsh-workstation\app\             runtime code + launcher
      runtime\                          pnpm deploy output: node_modules\@deepseek-ai\dsh (real files)
      workstation\                      this bundle: lib/, package.json, cordis.patch.yml, ui\dist
      start.ps1                         generated launcher (node <runtime bin> --profile workstation)
      launch.ps1                        desktop launcher: start if needed, then open a window
      stop.ps1                          stops the server recorded in server.pid
      icon.ico                          drawn here; icon of both shortcuts
      server.pid, server.*.log          written by launch.ps1 at run time
    D:\dsh-workstation\data\            DSH_HOME: profiles/, session stores
      profiles\workstation\             the private profile: package.json, cordis.patch.yml, node_modules\
      workstation\                      the bundle's dataDir: ledger sqlite and settings

  What this script does, in order:
    0. check the deployed runtime (<AppDir>\runtime\...) and resolve the node executable;
    1. create the app, data, sandbox, profile, and bundle-data directories;
    2. copy this bundle's lib\, package.json, cordis.patch.yml, and locale\ (when present)
       into <AppDir>\workstation, replacing a previous copy only with -Force;
    3. write the profile manifest (<DataDir>\profiles\workstation\package.json) whose
       dependencies link back to <AppDir>\workstation and whose dsh.profile.bundles list
       @deepseek-ai/dsh-base, @deepseek-ai/dsh-web-app, and dsh-workstation in that order;
    4. write the profile's own patch layer, which supplies the required
       `dsh-workstation` dataDir, appDir and sandboxDir settings. Only
       missing fields are added, so -Force never erases operator configuration;
    5. link <DataDir>\profiles\workstation\node_modules\dsh-workstation to the installed
       bundle, so DSH resolves the bundle name from the profile directory;
    6. write <AppDir>\start.ps1, the launcher that sets DSH_HOME and runs the runtime bin
       under node;
    7. copy launch.ps1 (with its node path and DSH_HOME filled in) and stop.ps1 into
       <AppDir>, draw <AppDir>\icon.ico, and create the desktop and Start Menu
       shortcuts that run powershell -WindowStyle Hidden -File launch.ps1.

  The script installs into -AppDir, -DataDir and -SandboxDir. It writes nothing inside a running
  DSH installation, and it never runs pnpm, git, or the build. It also never modifies
  <AppDir>\runtime: that tree is the deploy output.

  This file is deliberately pure ASCII: Windows PowerShell 5.1 decodes a BOM-less script
  with the ANSI code page, so non-ASCII text here would corrupt the parse. Keep it ASCII.

  Prerequisites, checked but not installed here:
    - a deployed runtime: from the repository root, run pnpm deploy for
      dsh-workstation-deploy-root into <AppDir>\runtime (see workstation\README.md);
    - a built bundle: run `cd workstation && pnpm exec tsdown` first (lib\index.js must exist);
    - node on PATH, or $env:DSH_NODE_EXECUTABLE pointing at node.exe; the resolved node must satisfy ^24.22.3 || >=26.13.1.

.EXAMPLE
  # Authorize this yourself after reading it; the agent that wrote it does not run it.
  powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1

.EXAMPLE
  .\scripts\install.ps1 -AppDir E:\ws\app -DataDir E:\ws\data -SandboxDir E:\ws\sandbox -Port 18082 -Force
#>
[CmdletBinding()]
param(
  # Runtime code root. Holds workstation\ and the generated start.ps1.
  [string]$AppDir = 'D:\dsh-workstation\app',

  # DSH_HOME root. Holds profiles\ and the workbench data directory.
  [string]$DataDir = 'D:\dsh-workstation\data',

  # Installation sandbox root. Holds agent worktrees, task books, attachments and inbox.
  [string]$SandboxDir = 'D:\dsh-workstation\sandbox',

  # Port baked into the generated launcher; pass 0 to let the OS pick a free one.
  [int]$Port = 18082,

  # Replace an existing <AppDir>\workstation copy and the generated profile files.
  [switch]$Force,

  # Skip the desktop and Start Menu shortcuts; used by automated checks.
  [switch]$NoShortcut
)

$ErrorActionPreference = 'Stop'
function Assert-NodeVersion {
    param([string]$Path)
    $versionText = ''
    try {
        $versionText = [string]((& $Path --version 2>$null) | Select-Object -First 1)
    } catch {
        throw ("Unable to run node at '" + $Path + "' to check its version: " + $_.Exception.Message)
    }
    $trimmed = $versionText.Trim()
    if ($LASTEXITCODE -ne 0 -or $trimmed -notmatch '^v?(\d+)\.(\d+)\.(\d+)') {
        throw ("Unable to determine the node version at '" + $Path + "'. DSH 0.3.0-rc.3 requires node ^24.22.3 || >=26.13.1.")
    }
    $major = [int]$Matches[1]
    $minor = [int]$Matches[2]
    $patch = [int]$Matches[3]
    $supported = ($major -eq 24 -and ($minor -gt 22 -or ($minor -eq 22 -and $patch -ge 3))) -or ($major -ge 26 -and ($major -gt 26 -or $minor -gt 13 -or ($minor -eq 13 -and $patch -ge 1)))
    if (-not $supported) {
        throw ("Unsupported node version " + $trimmed + " at '" + $Path + "'. DSH 0.3.0-rc.3 requires node ^24.22.3 || >=26.13.1; set DSH_NODE_EXECUTABLE to a supported node executable.")
    }
}
function Resolve-InstallTarget {
  param([string]$Path)
  $cursor = [System.IO.Path]::GetFullPath($Path)
  $tail = New-Object 'System.Collections.Generic.List[string]'
  while (-not (Test-Path -LiteralPath $cursor)) {
    $leaf = [System.IO.Path]::GetFileName($cursor)
    if ([string]::IsNullOrEmpty($leaf)) { throw "Cannot resolve installation path: $Path" }
    $tail.Insert(0, $leaf)
    $parent = [System.IO.Path]::GetDirectoryName($cursor)
    if ([string]::IsNullOrEmpty($parent) -or $parent -eq $cursor) { throw "Cannot resolve installation path: $Path" }
    $cursor = $parent
  }
  $resolved = (Resolve-Path -LiteralPath $cursor).ProviderPath
  foreach ($part in $tail) { $resolved = [System.IO.Path]::Combine($resolved, $part) }
  return [System.IO.Path]::GetFullPath($resolved)
}
$AppDir = Resolve-InstallTarget $AppDir
$DataDir = Resolve-InstallTarget $DataDir
$SandboxDir = Resolve-InstallTarget $SandboxDir
function Test-PathOverlap {
  param([string]$Left, [string]$Right)
  $leftFull = [System.IO.Path]::GetFullPath($Left).TrimEnd('\', '/')
  $rightFull = [System.IO.Path]::GetFullPath($Right).TrimEnd('\', '/')
  $comparison = [System.StringComparison]::OrdinalIgnoreCase
  if ([string]::Equals($leftFull, $rightFull, $comparison)) { return $true }
  return $leftFull.StartsWith($rightFull + [System.IO.Path]::DirectorySeparatorChar, $comparison) -or
    $rightFull.StartsWith($leftFull + [System.IO.Path]::DirectorySeparatorChar, $comparison)
}
foreach ($pair in @(@($AppDir, $DataDir), @($AppDir, $SandboxDir), @($DataDir, $SandboxDir))) {
  if (Test-PathOverlap -Left $pair[0] -Right $pair[1]) {
    throw "AppDir, DataDir and SandboxDir must be separate sibling trees: '$($pair[0])' overlaps '$($pair[1])'."
  }
}

# UTF-8 without BOM: JSON.parse and the YAML loader both reject a byte-order mark.
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Step {
  param([string]$Message)
  Write-Host ("==> " + $Message) -ForegroundColor Cyan
}

function Write-Note {
  param([string]$Message)
  Write-Host ("    " + $Message) -ForegroundColor DarkGray
}

# Write one text file as UTF-8 without BOM, creating its parent directory.
function Write-TextFile {
  param(
    [string]$Path,
    [string]$Content
  )
  $parent = Split-Path -Parent $Path
  if (-not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
  [System.IO.File]::WriteAllText($Path, $Content, $Utf8NoBom)
}

# Single-quoted YAML scalar: double every embedded quote.
function Format-YamlScalar {
  param([string]$Value)
  return "'" + ($Value -replace "'", "''") + "'"
}

# Single-quoted PowerShell literal for the generated launcher: double every embedded
# quote, so a path containing an apostrophe cannot break out of the string.
function Format-PsLiteral {
  param([string]$Value)
  return "'" + ($Value -replace "'", "''") + "'"
}

# Body of a single-quoted PowerShell literal, without the enclosing quotes. Used
# to fill a template that already carries those quotes, so a path containing an
# apostrophe still cannot break out of the string.
function Format-PsLiteralBody {
  param([string]$Value)
  return ($Value -replace "'", "''")
}

# Decode a Base64(UTF-8) literal back into text. This file stays ASCII, so every
# Chinese string it needs is stored encoded; regenerate one with
#   [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('text'))
function ConvertFrom-Base64Utf8 {
  param([string]$Value)
  return [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($Value))
}

# Create one .lnk through WScript.Shell. The COM object is released explicitly:
# a leaked shell handle keeps the desktop's COM host alive after the install.
function New-Shortcut {
  param(
    [string]$Path,
    [string]$TargetPath,
    [string]$Arguments,
    [string]$WorkingDirectory,
    [string]$IconPath,
    [string]$Description
  )
  $shell = New-Object -ComObject WScript.Shell
  try {
    $shortcut = $shell.CreateShortcut($Path)
    $shortcut.TargetPath = $TargetPath
    $shortcut.Arguments = $Arguments
    $shortcut.WorkingDirectory = $WorkingDirectory
    if (-not [string]::IsNullOrWhiteSpace($IconPath)) {
      $shortcut.IconLocation = $IconPath + ',0'
    }
    if (-not [string]::IsNullOrWhiteSpace($Description)) {
      $shortcut.Description = $Description
    }
    $shortcut.Save()
  } finally {
    [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell)
  }
}

# Relative path from directory From to directory To, using forward slashes.
# Windows PowerShell 5.1 runs on .NET Framework, which has no
# [System.IO.Path]::GetRelativePath, so the common prefix is walked here.
function Get-RelativePath {
  param(
    [string]$From,
    [string]$To
  )
  $fromParts = $From.TrimEnd('\', '/') -split '[\\/]'
  $toParts = $To.TrimEnd('\', '/') -split '[\\/]'
  $common = 0
  while ($common -lt $fromParts.Count -and $common -lt $toParts.Count -and $fromParts[$common] -ieq $toParts[$common]) {
    $common++
  }
  $segments = @()
  # One '..' per directory left below the common prefix on the From side.
  for ($index = $common; $index -lt $fromParts.Count; $index++) { $segments += '..' }
  # Then the remaining To-side segments, when there are any.
  if ($common -lt $toParts.Count) { $segments += $toParts[$common..($toParts.Count - 1)] }
  return ($segments -join '/')
}

$bundleDir = Split-Path -Parent $PSScriptRoot
$appBundleDir = Join-Path $AppDir 'workstation'
$profileDir = Join-Path $DataDir 'profiles\workstation'
$dataWorkDir = Join-Path $DataDir 'workstation'
$sandboxDir = [System.IO.Path]::GetFullPath($SandboxDir)
$runtimeDir = Join-Path $AppDir 'runtime'
# The launcher runs the deployed CLI under node; nothing here reads PATH at launch.
$runtimeBin = Join-Path $runtimeDir 'node_modules\@deepseek-ai\dsh\lib\bin.js'

# ---- 1. Preconditions -------------------------------------------------------

Write-Step 'Check the installation source'
if (-not (Test-Path -LiteralPath (Join-Path $bundleDir 'package.json'))) {
  throw "No bundle manifest: $bundleDir\package.json. Run this script from workstation\scripts."
}
if (-not (Test-Path -LiteralPath (Join-Path $bundleDir 'cordis.patch.yml'))) {
  throw "No bundle patch: $bundleDir\cordis.patch.yml"
}
if (-not (Test-Path -LiteralPath (Join-Path $bundleDir 'lib\index.js'))) {
  throw "No build output: $bundleDir\lib\index.js. Build first (this script never builds): cd workstation; pnpm exec tsdown"
}
if (-not (Test-Path -LiteralPath $runtimeBin)) {
  throw ("No deployed DSH runtime: " + $runtimeBin + ".`n" +
    'Deploy it first from the repository root (see workstation\README.md, "Deploy"):' + "`n" +
    '  pnpm --filter dsh-workstation-deploy-root deploy --prod --config.allow-unused-patches=true ' +
    '--config.node-linker=hoisted --config.pnpmfile=<repo>\scripts\python-runtime-deploy.pnpmfile.mjs ' +
    '--config.link-workspace-packages=true --config.hoist-workspace-packages=false "' + $runtimeDir + '"' + "`n" +
    'Then materialize the staged links with scripts\build-exe-for-python-sdk-staging.ts.')
}
Write-Note ("runtime: " + $runtimeBin)

# Resolve node once and bake its absolute path into the launcher: the install must not
# depend on what PATH happens to contain when the workstation is started later.
#
# Only a node launcher can run the CLI: DSH_NODE_EXECUTABLE may point at the Electron
# desktop app, so a value that is not node.exe is reported and skipped rather than
# baked in. A .exe beats a PATH shim, which may be a .cmd wrapper.
$nodePath = ''
$nodeOverride = $env:DSH_NODE_EXECUTABLE
if (-not [string]::IsNullOrWhiteSpace($nodeOverride)) {
  $leaf = [System.IO.Path]::GetFileName($nodeOverride).ToLowerInvariant()
  if (($leaf -eq 'node.exe' -or $leaf -eq 'node') -and (Test-Path -LiteralPath $nodeOverride)) {
    $nodePath = (Resolve-Path -LiteralPath $nodeOverride).ProviderPath
  } else {
    Write-Note ('ignoring DSH_NODE_EXECUTABLE (not a node launcher): ' + $nodeOverride)
  }
}
if ([string]::IsNullOrWhiteSpace($nodePath)) {
  foreach ($candidate in @('node.exe', 'node')) {
    $nodeCommand = Get-Command $candidate -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $nodeCommand) {
      $nodePath = $nodeCommand.Source
      break
    }
  }
}
if ([string]::IsNullOrWhiteSpace($nodePath) -or -not (Test-Path -LiteralPath $nodePath)) {
  throw ("No node executable. Put node on PATH, or set DSH_NODE_EXECUTABLE to node.exe.`n" +
    'DSH 0.3.0-rc.3 requires node ^24.22.3 || >=26.13.1.')
}
$nodePath = (Resolve-Path -LiteralPath $nodePath).ProviderPath
Assert-NodeVersion $nodePath
Write-Note ("node:    " + $nodePath)

if ((Test-Path -LiteralPath $appBundleDir) -and (-not $Force)) {
  throw "$appBundleDir already exists; pass -Force to replace it"
}

# ---- 2. Directories ---------------------------------------------------------

Write-Step 'Create directories'
$directories = @(
  $AppDir,
  $DataDir,
  $profileDir,
  $dataWorkDir,
  $sandboxDir,
  (Join-Path $sandboxDir 'inbox'),
  (Join-Path $sandboxDir 'worktrees'),
  (Join-Path $sandboxDir '.dsh-workstation'),
  (Join-Path $sandboxDir '.dsh-workstation\tasks'),
  (Join-Path $sandboxDir '.dsh-workstation\tasks\attachments')
)
foreach ($directory in $directories) {
  New-Item -ItemType Directory -Path $directory -Force | Out-Null
  Write-Note $directory
}

# ---- 3. Bundle files --------------------------------------------------------

Write-Step 'Install the bundle files'
if (Test-Path -LiteralPath $appBundleDir) {
  Remove-Item -LiteralPath $appBundleDir -Recurse -Force
}
New-Item -ItemType Directory -Path $appBundleDir -Force | Out-Null

Copy-Item -LiteralPath (Join-Path $bundleDir 'lib') -Destination $appBundleDir -Recurse -Force
Copy-Item -LiteralPath (Join-Path $bundleDir 'package.json') -Destination $appBundleDir -Force
Copy-Item -LiteralPath (Join-Path $bundleDir 'cordis.patch.yml') -Destination $appBundleDir -Force
$localeDir = Join-Path $bundleDir 'locale'
if (Test-Path -LiteralPath $localeDir) {
  Copy-Item -LiteralPath $localeDir -Destination $appBundleDir -Recurse -Force
} else {
  Write-Note 'No locale\ directory; skipped (the bundle ships one only when it has entries).'
}
# The standalone workbench UI is served by the Host plugin from ui\dist.
$uiDist = Join-Path $bundleDir 'ui\dist'
if (Test-Path -LiteralPath (Join-Path $uiDist 'index.html')) {
  $uiTarget = Join-Path $appBundleDir 'ui'
  New-Item -ItemType Directory -Path $uiTarget -Force | Out-Null
  Copy-Item -LiteralPath $uiDist -Destination $uiTarget -Recurse -Force
  Write-Note 'Copied ui\dist (workbench UI).'
} else {
  Write-Note 'No ui\dist; the workbench UI is not built (run: cd workstation\ui; pnpm exec vite build).'
}
Write-Note $appBundleDir

# ---- 4. Profile manifest ----------------------------------------------------

Write-Step 'Write the profile'
# The profile is <DataDir>\profiles\workstation, so its dependency has to reach the
# bundle under <AppDir>. Compute the relative link instead of hardcoding a depth:
# '..\workstation' would resolve back into the profile directory itself.
$relativeBundle = Get-RelativePath -From $profileDir -To $appBundleDir
$profileManifest = [ordered]@{
  name = 'dsh-workstation-profile'
  private = $true
  version = '0.0.0'
  dependencies = [ordered]@{
    'dsh-workstation' = ('link:' + $relativeBundle)
  }
  dsh = [ordered]@{
    profile = [ordered]@{
      # Order matters: the base layer, the web surface over it, then this bundle's
      # Host row and agent presets.
      bundles = @(
        '@deepseek-ai/dsh-base',
        '@deepseek-ai/dsh-web-app',
        'dsh-workstation'
      )
    }
  }
}
$profileManifestPath = Join-Path $profileDir 'package.json'
Write-TextFile -Path $profileManifestPath -Content ($profileManifest | ConvertTo-Json -Depth 8)
Write-Note ($profileManifestPath + '  (dsh-workstation -> ' + $relativeBundle + ')')

# pnpm settings a DSH profile expects; needed only if the user later runs `dsh plugin`.
$pnpmWorkspace = "packages:`n  - .`n`nnodeLinker: hoisted`nautoInstallPeers: false`n"
Write-TextFile -Path (Join-Path $profileDir 'pnpm-workspace.yaml') -Content $pnpmWorkspace

# The bundle layer deliberately declares the Host row without config. This layer
# supplies dataDir and the installation sandboxDir. The profile patch is also
# where deployment-specific configuration lives; existing lines are preserved.
$profilePatchPath = Join-Path $profileDir 'cordis.patch.yml'
$dataDirYamlLine = '    dataDir: ' + (Format-YamlScalar $dataWorkDir)
$appDirYamlLine = '    appDir: ' + (Format-YamlScalar $AppDir)
$dataDirFieldPattern = '(?m)^\s+dataDir\s*:'
$appDirFieldPattern = '(?m)^\s+appDir\s*:'
$sandboxDirYamlLine = '    sandboxDir: ' + (Format-YamlScalar $sandboxDir)
$sandboxDirFieldPattern = '(?m)^\s+sandboxDir\s*:'
$workstationRowPattern = '^\s*-\s*id:\s*[''"]?dsh-workstation[''"]?\s*$'

# Return a new array with $NewLines inserted before index $Index.
function Insert-Lines {
  param(
    [string[]]$Lines,
    [int]$Index,
    [string[]]$NewLines
  )
  $before = @()
  if ($Index -gt 0) { $before = @($Lines[0..($Index - 1)]) }
  $after = @()
  if ($Index -lt $Lines.Length) { $after = @($Lines[$Index..($Lines.Length - 1)]) }
  return @($before) + @($NewLines) + @($after)
}

if (-not (Test-Path -LiteralPath $profilePatchPath)) {
# First install: only the required Host row. Provider configuration is
# deployment data and is added by the operator, never by this template.
  $basePatch = @"
# dsh-workstation profile layer, applied after every bundle layer.
#
# `config.dataDir` is required by the dsh-workstation Host plugin: the ledger
# database and settings live under it. Task worktrees, task books, attachments
# and the controlled-copy inbox live under config.sandboxDir.
- id: dsh-workstation
  config:
    dataDir: $(Format-YamlScalar $dataWorkDir)
    appDir: $(Format-YamlScalar $AppDir)
    sandboxDir: $(Format-YamlScalar $sandboxDir)
"@
  Write-TextFile -Path $profilePatchPath -Content ($basePatch + "`n")
  Write-Note ($profilePatchPath + '  (new base layer)')
} else {
  $existingPatch = [System.IO.File]::ReadAllText($profilePatchPath)
  $lines = @($existingPatch -split "`r?`n")
  $rowIndex = -1
  for ($i = 0; $i -lt $lines.Length; $i += 1) {
    if ($lines[$i] -match $workstationRowPattern) { $rowIndex = $i; break }
  }
  $workstationRowText = ''
  if ($rowIndex -ge 0) {
    $rowEndForFields = $lines.Length
    for ($i = $rowIndex + 1; $i -lt $lines.Length; $i += 1) {
      if ($lines[$i] -match '^-(\s|$)') { $rowEndForFields = $i; break }
    }
    if ($rowEndForFields -gt $rowIndex + 1) {
      $workstationRowText = ($lines[($rowIndex + 1)..($rowEndForFields - 1)] -join "`n")
    }
  }
  $missingFields = @()
  if ($workstationRowText -notmatch $dataDirFieldPattern) { $missingFields += $dataDirYamlLine }
  if ($workstationRowText -notmatch $appDirFieldPattern) { $missingFields += $appDirYamlLine }
  if ($workstationRowText -notmatch $sandboxDirFieldPattern) { $missingFields += $sandboxDirYamlLine }
  if ($missingFields.Count -eq 0) {
    Write-Note ($profilePatchPath + '  (kept; existing patch layer preserved)')
  } elseif ($rowIndex -lt 0) {
    $lines = $lines + @('- id: dsh-workstation', '  config:') + $missingFields
    $newPatch = ($lines -join "`n")
    if (-not $newPatch.EndsWith("`n")) { $newPatch += "`n" }
    Write-TextFile -Path $profilePatchPath -Content $newPatch
    Write-Note ($profilePatchPath + '  (kept; added missing Host config fields)')
  } else {
    $rowEnd = $lines.Length
    for ($i = $rowIndex + 1; $i -lt $lines.Length; $i += 1) {
      if ($lines[$i] -match '^-(\s|$)') { $rowEnd = $i; break }
    }
    $configIndex = -1
    for ($i = $rowIndex + 1; $i -lt $rowEnd; $i += 1) {
      if ($lines[$i] -match '^\s+config:\s*$') { $configIndex = $i; break }
    }
    if ($configIndex -ge 0) {
      $lines = Insert-Lines -Lines $lines -Index ($configIndex + 1) -NewLines $missingFields
    } else {
      $lines = Insert-Lines -Lines $lines -Index ($rowIndex + 1) -NewLines (@('  config:') + $missingFields)
    }
    $newPatch = ($lines -join "`n")
    if (-not $newPatch.EndsWith("`n")) { $newPatch += "`n" }
    Write-TextFile -Path $profilePatchPath -Content $newPatch
    Write-Note ($profilePatchPath + '  (kept; added missing Host config fields)')
  }
}

# ---- 5. Bundle resolution for the profile ----------------------------------

Write-Step 'Link the bundle into the profile'
$nodeModulesDir = Join-Path $profileDir 'node_modules'
New-Item -ItemType Directory -Path $nodeModulesDir -Force | Out-Null
$linkedBundle = Join-Path $nodeModulesDir 'dsh-workstation'
# A junction whose target was just removed by -Force still has to be replaced, but
# Test-Path reports a dangling link as absent and Remove-Item can throw
# NullReferenceException on an existing one. Directory.Delete removes the link itself,
# never recursing into the target; a missing path is the only expected failure.
try {
  [System.IO.Directory]::Delete($linkedBundle)
} catch [System.IO.DirectoryNotFoundException] {
} catch [System.IO.FileNotFoundException] {
}
New-Item -ItemType Junction -Path $linkedBundle -Target $appBundleDir | Out-Null
Write-Note ($linkedBundle + ' -> ' + $appBundleDir)

# ---- 6. Launcher ------------------------------------------------------------

Write-Step 'Write the launcher'
# The launcher runs the deployed CLI under the node executable resolved above:
#   node <runtime bin> --profile workstation --port <port>
# There is no `web` subcommand; --profile picks the surface, and that profile's
# bundle layers decide the plugins. The launcher passes only the web app's own
# flags (--port, --host, --no-open, ...).
#
# Both paths are baked in as single-quoted literals, so neither PATH nor the
# current directory affects a later start.
$nodeLiteral = Format-PsLiteral $nodePath
$runtimeLiteral = Format-PsLiteral $runtimeBin
$dataHomeLiteral = Format-PsLiteral $DataDir
$startScript = @"
#Requires -Version 5.1
<#
.SYNOPSIS
  Start dsh-workstation. Generated by workstation\scripts\install.ps1.

.DESCRIPTION
  Sets DSH_HOME to the workstation data root, then runs the deployed dsh CLI under
  node to boot the 'workstation' profile (dsh-base + dsh-web-app + dsh-workstation)
  and prints the Web URL.

  The launcher passes --no-open by default, so a foreground start does not open a
  DSH window of its own; the only entry to the DSH management UI is the workbench
  settings page, which links to /manage and redirects through the launch token.

  The node executable and the CLI entry are fixed at install time; edit this file
  only if you move either tree.

.PARAMETER Port
  Listen port; 0 lets the OS pick a free one.

.PARAMETER NoOpen
  Do not open the default browser. On by default; pass -NoOpen:`$false to let DSH
  open its own window again.
#>
[CmdletBinding()]
param(
  [int]`$Port = $Port,
  [switch]`$NoOpen = `$true
)

`$env:DSH_HOME = $dataHomeLiteral

# Model credentials are resolved by the DSH credentials service from
# <DataDir>\.credentials.yaml, which the installer or the DSH management UI
# writes under `refs`. This launcher never reads a key file: it only inherits
# this process's environment, and a variable is used only when the file defines
# no entry for that reference.

# --no-open: the workbench desktop launcher owns window creation; this foreground
# launcher must not add a second, DSH-owned window on top of it.
`$arguments = @('--profile', 'workstation', '--port', "`$Port")
if (`$NoOpen) { `$arguments += '--no-open' }

Write-Host ("DSH_HOME=" + `$env:DSH_HOME) -ForegroundColor DarkGray
Write-Host ("node " + $runtimeLiteral + " " + (`$arguments -join ' ')) -ForegroundColor DarkGray
& $nodeLiteral $runtimeLiteral @arguments
exit `$LASTEXITCODE
"@
$startPath = Join-Path $AppDir 'start.ps1'
Write-TextFile -Path $startPath -Content $startScript
Write-Note $startPath

# ---- 7. Desktop integration -------------------------------------------------

Write-Step 'Install the desktop launcher'
# launch.ps1 and stop.ps1 are copied into <AppDir> so the shortcuts have a stable
# target that a re-install refreshes. launch.ps1 is a template: its two
# placeholders are the only install-specific values, substituted here so the copy
# never has to resolve a runtime path at launch.
$launchTemplate = Join-Path $bundleDir 'scripts\launch.ps1'
$stopTemplate = Join-Path $bundleDir 'scripts\stop.ps1'
if (-not (Test-Path -LiteralPath $launchTemplate)) {
  throw "No launcher template: $launchTemplate"
}
if (-not (Test-Path -LiteralPath $stopTemplate)) {
  throw "No stop template: $stopTemplate"
}

$launchPath = Join-Path $AppDir 'launch.ps1'
$launchText = [System.IO.File]::ReadAllText($launchTemplate)
$launchText = $launchText.Replace('__NODE_PATH__', (Format-PsLiteralBody $nodePath))
$launchText = $launchText.Replace('__DATA_DIR__', (Format-PsLiteralBody $DataDir))
# The launcher's default port has to match this install, or a -Port install would
# leave the two launchers listening on different ports.
$launchText = $launchText.Replace('__PORT__', [string]$Port)
# A leftover placeholder would send the launcher to a literal path. Fail here,
# with the file name, rather than at the first double-click.
foreach ($placeholder in @('__NODE_PATH__', '__DATA_DIR__', '__PORT__')) {
  if ($launchText.Contains($placeholder)) {
    throw ("Unsubstituted placeholder in the launcher template: " + $placeholder)
  }
}
Write-TextFile -Path $launchPath -Content $launchText
Write-Note $launchPath

$stopPath = Join-Path $AppDir 'stop.ps1'
Copy-Item -LiteralPath $stopTemplate -Destination $stopPath -Force
Write-Note $stopPath

Write-Step 'Generate the application icon'
# The icon is cosmetic: when it cannot be drawn the install still finishes and the
# shortcuts keep the default icon, which is reported below.
$iconPath = Join-Path $AppDir 'icon.ico'
$iconScript = Join-Path $bundleDir 'scripts\new-icon.ps1'
if (Test-Path -LiteralPath $iconScript) {
  try {
    & $iconScript -OutFile $iconPath
  } catch {
    Write-Note ('icon generation failed: ' + $_.Exception.Message)
  }
} else {
  Write-Note ('no icon generator: ' + $iconScript)
}
if (-not (Test-Path -LiteralPath $iconPath)) {
  $iconPath = ''
  Write-Note 'No icon; the shortcuts will use the system default.'
}

Write-Step 'Create shortcuts'
if ($NoShortcut) {
  Write-Note 'Skipped (-NoShortcut).'
} else {
  # The shortcut runs PowerShell hidden: launch.ps1 must therefore report every
  # failure through a message box, which it does.
  $powershellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  if (-not (Test-Path -LiteralPath $powershellExe)) { $powershellExe = 'powershell.exe' }
  $launchArguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $launchPath + '"'

  $shortcutName = (ConvertFrom-Base64Utf8 'RFNIIOi2hee6pyBBZ2VudCDlt6XkvZzlj7A=') + '.lnk'
  # Both folders come from the shell, so a OneDrive-redirected Desktop and a
  # localized Start Menu resolve to their real locations instead of to literals.
  $desktopDir = [Environment]::GetFolderPath('Desktop')
  $programsDir = [Environment]::GetFolderPath('Programs')
  if ([string]::IsNullOrWhiteSpace($desktopDir)) { throw 'The Desktop folder could not be resolved.' }
  if ([string]::IsNullOrWhiteSpace($programsDir)) { throw 'The Start Menu Programs folder could not be resolved.' }

  foreach ($shortcutTarget in @(
      (Join-Path $desktopDir $shortcutName),
      (Join-Path $programsDir $shortcutName))) {
    try {
      New-Shortcut -Path $shortcutTarget -TargetPath $powershellExe -Arguments $launchArguments `
        -WorkingDirectory $AppDir -IconPath $iconPath -Description 'dsh-workstation'
      Write-Note $shortcutTarget
    } catch {
      # Shortcut creation is the whole point of this step, so a failure stops the
      # install with the exact command to reproduce by hand.
      throw ("Could not create the shortcut '" + $shortcutTarget + "': " + $_.Exception.Message + "`n" +
        'WScript.Shell is blocked by some endpoint-protection policies. Create it by hand:' + "`n" +
        ('  Target:    ' + $powershellExe + "`n") +
        ('  Arguments: ' + $launchArguments + "`n") +
        ('  Start in:  ' + $AppDir))
    }
  }
}

# ---- 8. Next steps ----------------------------------------------------------

Write-Host ''
Write-Host 'Installed. No process was started.' -ForegroundColor Green
Write-Host ("  launcher: " + $launchPath + '   (double-click shortcut; starts the server if needed)')
Write-Host ("  stop:     " + $stopPath)
Write-Host ("  start:    " + $startPath + '   (foreground; prints the URL)')
Write-Host ("  DSH_HOME: " + $DataDir)
Write-Host ("  dataDir:  " + $dataWorkDir)
Write-Host ("  sandbox:  " + $sandboxDir)
if (-not $NoShortcut -and -not [string]::IsNullOrWhiteSpace($shortcutName)) {
  Write-Host ("  desktop:  " + (Join-Path $desktopDir $shortcutName))
  Write-Host ("  startmenu:" + (Join-Path $programsDir $shortcutName))
}
Write-Host ''
Write-Host 'Next:' -ForegroundColor Yellow
Write-Host ('  1. Model credentials live in ' + $DataDir + '\.credentials.yaml under `refs`, or use the Web settings page.')
Write-Host '     The launcher reads no key file; an environment value is used only when the file has no entry.'
Write-Host '  2. The workbench starts without a stored credential; the provider that needs one reports it.'
Write-Host '  3. Double-click the desktop shortcut: it starts the server and opens the app window.'
Write-Host ('  4. To stop it: powershell -ExecutionPolicy Bypass -File "' + $stopPath + '"')
Write-Host '  5. The cucc provider, when present in the profile patch, uses the Desktop mac-tunnel on 127.0.0.1:20010.'
