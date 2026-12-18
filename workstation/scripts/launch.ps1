#Requires -Version 5.1
<#
.SYNOPSIS
  Desktop launcher for dsh-workstation: start the server when it is not running,
  then open the workbench in a chrome-less browser window.

.DESCRIPTION
  This file is a TEMPLATE. workstation\scripts\install.ps1 copies it to
  <AppDir>\launch.ps1 and substitutes exactly three placeholders:

    __NODE_PATH__     absolute path of node.exe, resolved at install time
    __DATA_DIR__      absolute path of DSH_HOME (the workstation data root)
    __PORT__          the port install.ps1 was told to use, as the default here

  Every other path is derived from the installed layout, so the copied file can
  still be read to see what a double-click actually does:

    <AppDir>\runtime\node_modules\@deepseek-ai\dsh\lib\bin.js   the CLI entry
    <AppDir>\server.pid        PID of the server serving the port
    <AppDir>\server.out.log    server stdout, for a failed start
    <AppDir>\server.err.log    server stderr, for a failed start

  Order of operations:

    1. export DSH_HOME=<DataDir> for the child process;
    2. probe http://127.0.0.1:<Port>/workstation/api/health. When it answers the
       server is already up and nothing else is needed;
    3. otherwise start node detached with --no-open, record the PID in
       server.pid, and poll the same endpoint for up to -TimeoutSeconds;
    4. open the workbench UI at /workstation/ui in an Edge app window, or in the
       default browser when Edge is not installed.

  --no-open keeps the DSH web app from opening a management window of its own at
  startup: double-clicking the shortcut must produce exactly one window, the
  workbench. The DSH management UI (plugins, model providers) is opened on demand
  from the workbench settings page, which links to /manage and redirects through
  the launch token this launcher's stdout log carries.

  No API key is read, printed, or written here. Model credentials live in the
  DSH credentials document at <DataDir>\.credentials.yaml: the installer or the
  DSH management UI stores them under `refs`, and the credentials service
  resolves each provider's `apiKeyEnv` from there, falling back to the process
  environment. The launcher therefore only inherits the environment it was
  given and never reads a key file from the Desktop.

  The shortcut runs powershell with -WindowStyle Hidden, so every failure ends in
  a message box; a console message alone would close with the window unseen.

  This file is deliberately ASCII-only. Windows PowerShell 5.1 decodes a BOM-less
  script with the ANSI code page, so a non-ASCII literal here would be mangled and
  can break the parse. The few strings the user sees are therefore stored
  Base64-encoded (UTF-8) and decoded at run time. Regenerate one with:
    [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('text'))

.PARAMETER Port
  Listen port. Omit to use the port install.ps1 was given, which is also the port
  baked into start.ps1.

.PARAMETER Browser
  auto (default): an Edge app window when Edge exists, else the default browser.
  edge:           require the Edge app window, fail when Edge is missing.
  default:        always hand the URL to the default browser.
  <path>:         any other value is run as a browser executable in app mode.

.PARAMETER NoBrowser
  Start (or reuse) the server without opening a window; used by automated checks.

.PARAMETER TimeoutSeconds
  How long to wait for /workstation/api/health after starting the server.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File D:\dsh-workstation\app\launch.ps1

.EXAMPLE
  # A different port, the default browser instead of the Edge app window.
  powershell -NoProfile -ExecutionPolicy Bypass -File D:\dsh-workstation\app\launch.ps1 -Port 18090 -Browser default
#>
[CmdletBinding()]
param(
  # 0 means "use the port baked in at install time"; see the resolution below.
  [int]$Port = 0,
  [string]$Browser = 'auto',
  [switch]$NoBrowser,
  [int]$TimeoutSeconds = 60
)

$ErrorActionPreference = 'Stop'

# ---- Install-time substitutions ---------------------------------------------
# install.ps1 replaces these three literals. Running this file straight from the
# source tree leaves them untouched, so each one falls back to a computed value
# instead of failing on a literal path.
$NodePath = '__NODE_PATH__'
$DataDir = '__DATA_DIR__'
$DefaultPort = '__PORT__'

$AppDir = $PSScriptRoot

if ($NodePath -eq '__NODE_PATH__') {
  $nodeHint = Join-Path $AppDir 'node.path'
  if (Test-Path -LiteralPath $nodeHint) {
    $NodePath = (Get-Content -LiteralPath $nodeHint -Raw).Trim()
  }
}
if ($DataDir -eq '__DATA_DIR__') {
  # Default install layout: <root>\app\launch.ps1 beside <root>\data.
  $DataDir = Join-Path (Split-Path -Parent $AppDir) 'data'
}
if ($Port -le 0) {
  # The stored port keeps this launcher's default equal to the one install.ps1
  # baked into start.ps1, so the two never disagree after a -Port install.
  $Port = 18082
  $storedPort = 0
  if ([int]::TryParse($DefaultPort, [ref]$storedPort) -and $storedPort -gt 0) {
    $Port = $storedPort
  }
}

$RuntimeBin = Join-Path $AppDir 'runtime\node_modules\@deepseek-ai\dsh\lib\bin.js'
$PidFile = Join-Path $AppDir 'server.pid'
$StdoutLog = Join-Path $AppDir 'server.out.log'
$StderrLog = Join-Path $AppDir 'server.err.log'
$HealthUrl = 'http://127.0.0.1:' + $Port + '/workstation/api/health'
$WorkbenchUrl = 'http://127.0.0.1:' + $Port + '/workstation/ui/'

# Base64(UTF-8) user-facing strings; see .DESCRIPTION for regenerating one.
$MsgTitle = 'RFNIIOW3peS9nOWPsA=='
$MsgTimeout = '5bel5L2c5Y+w5rKh5pyJ5ZyoIDYwIOenkuWGheWwsee7quOAggoK56uv5Y+j77yaezB9CuaXpeW/l++8mnsxfQoK5Y+v6L+Q6KGMIHN0b3AucHMxIOWBnOatouW3suWQr+WKqOeahOi/m+eoi+OAgg=='
$MsgDied = '5bel5L2c5Y+w6L+b56iL5ZCv5Yqo5ZCO56uL5Y2z6YCA5Ye644CCCgrpgIDlh7rnoIHvvJp7MH0K5pel5b+X77yaezF9Cgror7fmn6XnnIvml6Xlv5fjgII='
$MsgRuntimeMissing = '5a6J6KOF5LiN5a6M5pW077ya5om+5LiN5YiwIERTSCBydW50aW1l44CCCgrnvLrlsJHmlofku7bvvJp7MH0KCuivt+mHjeaWsOi/kOihjCBpbnN0YWxsLnBzMeOAgg=='

# ---- Helpers ----------------------------------------------------------------

# Decode one of the Base64 literals above back into UTF-8 text.
function ConvertFrom-Base64Utf8 {
  param([string]$Value)
  return [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($Value))
}

# Report a failure. The shortcut runs with no visible console, so the message box
# is the channel that reaches the user; the console line is the fallback for a
# machine where WinForms cannot load, and for a launch from a terminal.
function Show-Failure {
  param([string]$Message)
  Write-Host $Message -ForegroundColor Red
  try {
    Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
    $title = ConvertFrom-Base64Utf8 $MsgTitle
    [void][System.Windows.Forms.MessageBox]::Show($Message, $title, 'OK', 'Error')
  } catch {
    Write-Host ('(message box unavailable: ' + $_.Exception.Message + ')') -ForegroundColor DarkGray
  }
}

# True when the workbench API answers on $HealthUrl within $TimeoutSec.
function Test-WorkstationHealth {
  param([int]$TimeoutSec = 2)
  try {
    # -UseBasicParsing keeps this request off the Internet Explorer engine: that
    # engine is absent or disabled on some machines, and then even a plain GET
    # throws before a byte is read.
    $response = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec $TimeoutSec
    return ($response.StatusCode -eq 200)
  } catch {
    # Any transport failure means "not up yet"; the caller only branches on bool.
    return $false
  }
}

# PID of whatever listens on $TargetPort, or 0 when it cannot be determined.
# Used only to make stop.ps1 work for a server this script did not start.
function Get-ListenerPid {
  param([int]$TargetPort)
  try {
    $connection = Get-NetTCPConnection -LocalPort $TargetPort -State Listen -ErrorAction Stop |
      Select-Object -First 1
    if ($null -ne $connection) { return [int]$connection.OwningProcess }
  } catch {
    # The NetTCPIP module is missing on older builds; 0 means "unknown".
    return 0
  }
  return 0
}

# Absolute path of msedge.exe on this machine, or '' when Edge is not installed.
function Find-Edge {
  $candidates = @()
  if (-not [string]::IsNullOrWhiteSpace(${env:ProgramFiles})) {
    $candidates += (Join-Path ${env:ProgramFiles} 'Microsoft\Edge\Application\msedge.exe')
  }
  if (-not [string]::IsNullOrWhiteSpace(${env:ProgramFiles(x86)})) {
    $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe')
  }
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $candidates += (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe')
  }
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  return ''
}

# Open $TargetUrl and return a short description of what was used.
function Open-Workbench {
  param([string]$TargetUrl, [string]$Mode)

  $browserMode = $Mode
  if ([string]::IsNullOrWhiteSpace($browserMode)) { $browserMode = 'auto' }

  $executable = ''
  if ($browserMode -eq 'auto') {
    $executable = Find-Edge
  } elseif ($browserMode -eq 'edge') {
    $executable = Find-Edge
    if ([string]::IsNullOrWhiteSpace($executable)) {
      throw 'Microsoft Edge was not found on this machine (use -Browser default).'
    }
  } elseif ($browserMode -ne 'default') {
    # Not a keyword: treat the value as a browser executable to run in app mode.
    $executable = $browserMode
    if (-not (Test-Path -LiteralPath $executable)) {
      throw ('Browser executable not found: ' + $executable)
    }
  }

  if (-not [string]::IsNullOrWhiteSpace($executable)) {
    # App mode drops the address bar, the tab strip, and the browser menus, so the
    # window reads as a desktop application rather than as a browser tab. When
    # Edge is already running, this hands the window to that instance and returns.
    Start-Process -FilePath $executable `
      -ArgumentList @(('--app=' + $TargetUrl), '--window-size=1440,900') | Out-Null
    return ('an app window via ' + $executable)
  }

  # No Edge (or -Browser default): the shell resolves the registered handler.
  Start-Process $TargetUrl | Out-Null
  return 'the default browser'
}

# ---- 1. DSH_HOME ------------------------------------------------------------

$env:DSH_HOME = $DataDir

# ---- 2. Server probe --------------------------------------------------------

# Credentials are not this launcher's business: the DSH credentials service reads
# them from <DataDir>\.credentials.yaml when a provider resolves its `apiKeyEnv`,
# and only falls back to the environment for a reference the file does not
# define. The child inherits this process's environment unchanged; no key file is
# read here.
$reuseServer = Test-WorkstationHealth

# ---- 3. Reuse or start the server -------------------------------------------

if ($reuseServer) {
  Write-Host ('Workbench already answering on port ' + $Port + '.') -ForegroundColor DarkGray
  if (-not (Test-Path -LiteralPath $PidFile)) {
    # A server started by start.ps1 or by hand still has to be stoppable later.
    $listenerPid = Get-ListenerPid -TargetPort $Port
    if ($listenerPid -gt 0) {
      Set-Content -LiteralPath $PidFile -Value $listenerPid -Encoding ASCII
      Write-Host ('Recorded PID ' + $listenerPid + ' from the listening socket.') -ForegroundColor DarkGray
    } else {
      Write-Host 'Server PID unknown; stop.ps1 cannot stop this instance.' -ForegroundColor DarkYellow
    }
  }
} else {
  if (-not (Test-Path -LiteralPath $RuntimeBin)) {
    Show-Failure ((ConvertFrom-Base64Utf8 $MsgRuntimeMissing) -f $RuntimeBin)
    exit 1
  }
  if ([string]::IsNullOrWhiteSpace($NodePath) -or -not (Test-Path -LiteralPath $NodePath)) {
    Show-Failure ('The node executable recorded at install time is missing: ' + $NodePath +
      "`nIf you moved this installation, run install.ps1 -Force again.")
    exit 1
  }

  # Pre-quote the CLI path: Start-Process joins -ArgumentList with spaces and does
  # not add quotes itself, so a path with a space would otherwise split in two.
  # --no-open is the flag that keeps the DSH web app from opening its own window;
  # only the workbench window below is opened by a double-click.
  $argumentLine = '"' + $RuntimeBin + '" --profile workstation --port ' + $Port + ' --no-open'
  try {
    $server = Start-Process -FilePath $NodePath -ArgumentList $argumentLine `
      -WorkingDirectory $AppDir -WindowStyle Hidden -PassThru `
      -RedirectStandardOutput $StdoutLog -RedirectStandardError $StderrLog
  } catch {
    Show-Failure ('Failed to start the server: ' + $_.Exception.Message +
      "`nCommand: `"$NodePath`" $argumentLine")
    exit 1
  }

  # Written before the wait, so stop.ps1 can clean up even a server that never
  # becomes healthy.
  Set-Content -LiteralPath $PidFile -Value $server.Id -Encoding ASCII
  Write-Host ('Started server: PID ' + $server.Id + ', log: ' + $StderrLog) -ForegroundColor DarkGray

  $startedAt = Get-Date
  $ready = $false
  while (((Get-Date) - $startedAt).TotalSeconds -lt $TimeoutSeconds) {
    Start-Sleep -Milliseconds 500
    if (Test-WorkstationHealth) { $ready = $true; break }
    # An exited process can never become healthy: report now instead of waiting
    # out the whole timeout.
    if ($server.HasExited) { break }
  }

  if (-not $ready) {
    if ($server.HasExited) {
      Show-Failure ((ConvertFrom-Base64Utf8 $MsgDied) -f $server.ExitCode, $StderrLog)
    } else {
      Show-Failure ((ConvertFrom-Base64Utf8 $MsgTimeout) -f $Port, $StderrLog)
    }
    exit 1
  }
  $elapsed = [int](((Get-Date) - $startedAt).TotalSeconds)
  Write-Host ('Workbench ready after ' + $elapsed + 's.') -ForegroundColor DarkGray
}

# ---- 4. Window --------------------------------------------------------------

if ($NoBrowser) {
  Write-Host ('Server ready: ' + $WorkbenchUrl) -ForegroundColor Green
  exit 0
}

try {
  $target = Open-Workbench -TargetUrl $WorkbenchUrl -Mode $Browser
  Write-Host ('Opened ' + $target + ': ' + $WorkbenchUrl) -ForegroundColor Green
} catch {
  Show-Failure ('The server is up at ' + $WorkbenchUrl + ', but no window could be opened: ' +
    $_.Exception.Message)
  exit 1
}

exit 0
