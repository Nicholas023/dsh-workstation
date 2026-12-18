#Requires -Version 5.1
<#
.SYNOPSIS
  Stop the dsh-workstation server that launch.ps1 started.

.DESCRIPTION
  Reads <AppDir>\server.pid, terminates that process together with its children,
  and deletes the pid file.

  PID reuse is the one way a stop can go wrong, so the recorded PID is only
  terminated when its command line still names the installed CLI entry
  (<AppDir>\runtime\node_modules\@deepseek-ai\dsh\lib\bin.js). A process that does
  not match is left alone and the reason is printed; -Force skips that check, for
  a case where the installation really was moved and the server has to go anyway.

  The whole tree is terminated, not just the listener: the server also owns child
  node processes (tool subprocesses, delegated agents), and stopping only the
  parent would orphan them.

  The script is idempotent: with no pid file, or with a pid file whose process is
  already gone, it reports that and exits 0.

  This file is deliberately ASCII-only: Windows PowerShell 5.1 decodes a BOM-less
  script with the ANSI code page, so a non-ASCII literal would be mangled.

.PARAMETER AppDir
  Directory that holds server.pid. Defaults to this script's own directory, which
  is where install.ps1 copies it.
.PARAMETER Force
  Terminate the recorded PID even when its command line does not match the
  installed CLI entry.

.PARAMETER Port
  Port used for the post-stop health check. Default 18080.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File D:\dsh-workstation\app\stop.ps1
#>
[CmdletBinding()]
param(
  # Resolved in the body below: Windows PowerShell 5.1 leaves $PSScriptRoot empty
  # while parameter defaults are bound, so it cannot be the default here.
  [string]$AppDir = '',
  [int]$Port = 18080,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($AppDir)) {
  $AppDir = $PSScriptRoot
  # A shortcut or a copy launched through a link may still lack it.
  if ([string]::IsNullOrWhiteSpace($AppDir)) {
    $AppDir = Split-Path -Parent $MyInvocation.MyCommand.Path
  }
}

$PidFile = Join-Path $AppDir 'server.pid'
$RuntimeBin = Join-Path $AppDir 'runtime\node_modules\@deepseek-ai\dsh\lib\bin.js'
$HealthUrl = 'http://127.0.0.1:' + $Port + '/workstation/api/health'

# Base64(UTF-8) user-facing strings; regenerate one with
#   [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('text'))
$MsgNoPid = '5rKh5pyJ5om+5YiwIHNlcnZlci5waWTvvIzlj6/og73lt6XkvZzlj7DmsqHmnInpgJrov4cgbGF1bmNoLnBzMSDlkK/liqjjgII='
$MsgStopped = '5bey5YGc5q2iIERTSCDlt6XkvZzlj7DvvIhQSUQgezB977yJ44CC'
$MsgMismatch = 'UElEIHswfSDkuI3mmK8gRFNIIOW3peS9nOWPsOi/m+eoi++8jOW3sui3s+i/h+WBnOatou+8iOmBv+WFjeivr+adgO+8ieOAgg=='

# Decode one of the Base64 literals above back into UTF-8 text.
function ConvertFrom-Base64Utf8 {
  param([string]$Value)
  return [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($Value))
}

# True when this process was started by Explorer, i.e. the user double-clicked the
# script. Such a console closes the instant the script ends, so the caller keeps
# it open to let the result be read.
function Test-DoubleClicked {
  try {
    $self = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $PID) -ErrorAction Stop
    if ($null -eq $self) { return $false }
    $parent = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $self.ParentProcessId) -ErrorAction Stop
    if ($null -eq $parent) { return $false }
    return ($parent.Name -ieq 'explorer.exe')
  } catch {
    # WMI unavailable: treat it as a scripted run and never block.
    return $false
  }
}

# True when the workbench API still answers after the stop.
function Test-WorkstationHealth {
  param([int]$TimeoutSec = 2)
  try {
    $response = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec $TimeoutSec
    return ($response.StatusCode -eq 200)
  } catch {
    return $false
  }
}

$doubleClicked = Test-DoubleClicked

# ---- 1. Locate the recorded process -----------------------------------------

if (-not (Test-Path -LiteralPath $PidFile)) {
  Write-Host (ConvertFrom-Base64Utf8 $MsgNoPid) -ForegroundColor Yellow
  Write-Host ('No pid file at ' + $PidFile + '; nothing to stop.') -ForegroundColor DarkGray
  if ($doubleClicked) { [void](Read-Host 'Press Enter to close') }
  exit 0
}

$rawPid = (Get-Content -LiteralPath $PidFile -Raw)
if ($null -eq $rawPid) { $rawPid = '' }
$rawPid = $rawPid.Trim()

$serverPid = 0
if (-not [int]::TryParse($rawPid, [ref]$serverPid) -or $serverPid -le 0) {
  Write-Host ('Unreadable pid file (' + $PidFile + '): ' + $rawPid) -ForegroundColor Yellow
  Write-Host 'Removing it so the next launch can record a fresh PID.' -ForegroundColor DarkGray
  Remove-Item -LiteralPath $PidFile -Force
  if ($doubleClicked) { [void](Read-Host 'Press Enter to close') }
  exit 0
}

$process = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $serverPid) -ErrorAction SilentlyContinue
if ($null -eq $process) {
  # The server was stopped by something else (or the machine was rebooted).
  Write-Host ('PID ' + $serverPid + ' is gone; removing the stale pid file.') -ForegroundColor Yellow
  Remove-Item -LiteralPath $PidFile -Force
  if ($doubleClicked) { [void](Read-Host 'Press Enter to close') }
  exit 0
}

# ---- 2. Verify the PID still belongs to this installation -------------------

$commandLine = $process.CommandLine
if ($null -eq $commandLine) { $commandLine = '' }
if ((-not $Force) -and ($commandLine.IndexOf($RuntimeBin, [System.StringComparison]::OrdinalIgnoreCase) -lt 0)) {
  Write-Host ((ConvertFrom-Base64Utf8 $MsgMismatch) -f $serverPid) -ForegroundColor Yellow
  Write-Host ''
  Write-Host ('  expected: ' + $RuntimeBin) -ForegroundColor DarkGray
  Write-Host ('  actual:   ' + $commandLine) -ForegroundColor DarkGray
  Write-Host ''
  Write-Host 'The PID was reused by another program, or this installation moved.' -ForegroundColor Yellow
  Write-Host 'Nothing was terminated. Re-run with -Force to kill it regardless.' -ForegroundColor Yellow
  if ($doubleClicked) { [void](Read-Host 'Press Enter to close') }
  exit 2
}

# ---- 3. Terminate the tree --------------------------------------------------

Write-Host ('Stopping DSH workstation (PID ' + $serverPid + ', tree)...') -ForegroundColor Cyan
# taskkill /T walks the child processes; Stop-Process only ends the one process.
# Accepting taskkill's own failure keeps the poll below worth running.
$taskkillExit = 1
try {
  & taskkill.exe /PID $serverPid /T /F 2>&1 | Out-Null
  $taskkillExit = $LASTEXITCODE
} catch {
  Write-Host ('taskkill unavailable: ' + $_.Exception.Message) -ForegroundColor DarkYellow
}
if ($taskkillExit -ne 0) {
  Write-Host 'taskkill reported failure; falling back to Stop-Process.' -ForegroundColor DarkYellow
  Stop-Process -Id $serverPid -Force -ErrorAction SilentlyContinue
}

# Give the tree a moment to disappear before declaring success.
$deadline = (Get-Date).AddSeconds(15)
while (((Get-Date) -lt $deadline) -and ($null -ne (Get-Process -Id $serverPid -ErrorAction SilentlyContinue))) {
  Start-Sleep -Milliseconds 250
}

$stillRunning = $null -ne (Get-Process -Id $serverPid -ErrorAction SilentlyContinue)
if ($stillRunning) {
  Write-Host ('PID ' + $serverPid + ' is still running; it may need administrator rights.') -ForegroundColor Red
  if ($doubleClicked) { [void](Read-Host 'Press Enter to close') }
  exit 1
}

# ---- 4. Clean up ------------------------------------------------------------

Remove-Item -LiteralPath $PidFile -Force
Write-Host ((ConvertFrom-Base64Utf8 $MsgStopped) -f $serverPid) -ForegroundColor Green

# Something else may already own the port; report it instead of implying success.
if (Test-WorkstationHealth) {
  Write-Host ('Port ' + $Port + ' still answers /workstation/api/health: another instance is serving it.') -ForegroundColor Yellow
}

if ($doubleClicked) { [void](Read-Host 'Press Enter to close') }
exit 0
