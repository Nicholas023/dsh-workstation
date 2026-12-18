#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$installer = Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts/install.ps1'
$base = Join-Path ([IO.Path]::GetTempPath()) ('workstation smoke ' + [guid]::NewGuid().ToString('N'))
$app = Join-Path $base 'app'
$data = Join-Path $base 'data'
$sandbox = Join-Path $base 'sandbox'
$profilePatch = Join-Path $data 'profiles/workstation/cordis.patch.yml'
$runtime = Join-Path $app 'runtime/node_modules/@deepseek-ai/dsh/lib/bin.js'
$options = @{ AppDir = $app; DataDir = $data; SandboxDir = $sandbox; NoShortcut = $true }

function Assert-Profile {
  param([string]$ExpectedDataDir)
  $text = [IO.File]::ReadAllText($profilePatch)
  if ([regex]::Matches($text, '(?m)^- id: dsh-workstation\s*$').Count -ne 1) { throw 'Expected one Host row' }
  foreach ($key in @("dataDir: '$ExpectedDataDir'", "appDir: '$app'", "sandboxDir: '$sandbox'")) {
    if (-not $text.Contains("    $key")) { throw "Missing Host path: $key" }
  }
}

try {
  New-Item -ItemType Directory -Path (Split-Path -Parent $runtime) -Force | Out-Null
  [IO.File]::WriteAllText($runtime, '// inert runtime fixture')
  try {
    & $installer -AppDir $app -DataDir $data -SandboxDir (Join-Path $data 'nested') -NoShortcut
    throw 'Overlapping roots accepted'
  } catch {
    if ($_.Exception.Message -notmatch 'overlaps') { throw }
  }
  if (Test-Path -LiteralPath $data) { throw 'Validation ran after directory creation' }

  & $installer @options
  Assert-Profile (Join-Path $data 'workstation')
  foreach ($name in @('inbox', 'worktrees', '.dsh-workstation/tasks/attachments')) {
    if (-not (Test-Path -LiteralPath (Join-Path $sandbox $name) -PathType Container)) { throw "Missing $name" }
  }
  $sentinel = Join-Path $sandbox 'inbox/keep.txt'
  [IO.File]::WriteAllText($sentinel, 'keep')

  $custom = Join-Path $data 'custom'
  $legacy = @(
    '- id: dsh-workstation', '  config:', "    dataDir: '$custom'", '    operatorField: preserve-me',
    '- id: other-layer', '  config:', '    sandboxDir: preserve-other'
  ) -join "`n"
  [IO.File]::WriteAllText($profilePatch, $legacy)
  & $installer @options -Force
  Assert-Profile $custom
  $patched = [IO.File]::ReadAllText($profilePatch)
  if (-not $patched.Contains('operatorField: preserve-me') -or -not $patched.Contains('sandboxDir: preserve-other')) {
    throw 'Operator fields changed'
  }
  & $installer @options -Force
  if ([IO.File]::ReadAllText($profilePatch) -cne $patched) { throw 'Reinstall rewrote the patch' }
  if ([IO.File]::ReadAllText($sentinel) -cne 'keep') { throw 'Reinstall changed the sandbox' }
  if ([IO.File]::ReadAllText($runtime) -cne '// inert runtime fixture') { throw 'Runtime changed' }
  Write-Output 'PASS: overlap, fresh install, upgrade, idempotent reinstall, sandbox and runtime preservation'
} finally {
  if ((Test-Path -LiteralPath $base) -and (Resolve-Path -LiteralPath $base).ProviderPath -eq $base) {
    $link = Join-Path $data 'profiles/workstation/node_modules/dsh-workstation'
    if (Test-Path -LiteralPath $link) { [IO.Directory]::Delete($link) }
    Remove-Item -LiteralPath $base -Recurse -Force
  }
}
