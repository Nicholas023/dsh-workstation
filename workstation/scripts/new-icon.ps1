#Requires -Version 5.1
<#
.SYNOPSIS
  Draw the dsh-workstation application icon and write it as a multi-size .ico.

.DESCRIPTION
  install.ps1 calls this to produce <AppDir>\icon.ico, the icon of the desktop and
  Start Menu shortcuts. It is also runnable on its own to regenerate the file:

    powershell -ExecutionPolicy Bypass -File workstation\scripts\new-icon.ps1 -OutFile icon.ico

  The artwork is drawn from scratch with System.Drawing: a rounded square filled
  with a vertical gradient, plus a white wordmark. No official DeepSeek Harness
  artwork is copied or traced; this is a local placeholder that any .ico file of
  the same name can replace.

  Sizes 16 and 32 px use a single "D" because the three-letter wordmark turns into
  mush below roughly 48 px; 48 and 256 px carry "DSH".

  Two format decisions, both driven by what Windows and .NET actually read:

  - The ICO container is written by hand because System.Drawing has no ICO
    encoder. Icon.FromHandle(bitmap.GetHicon()) exists, but the GDI handle loses
    the alpha channel and the result comes back with a black border.
  - Each entry stores a 32-bit DIB (BITMAPINFOHEADER + bottom-up BGRA rows + AND
    mask), not a PNG. PNG-compressed entries display in Explorer, but
    System.Drawing.Icon refuses to decode them ("requested range extends past the
    end of the array"), which would leave this file unverifiable on the machine
    that ships it. DIB costs more bytes and reads everywhere.

  This file is deliberately ASCII-only: Windows PowerShell 5.1 decodes a BOM-less
  script with the ANSI code page, so a non-ASCII literal would be mangled.

.PARAMETER OutFile
  Destination .ico path. Defaults to icon.ico beside this script.

.PARAMETER Sizes
  Icon sizes in pixels; each becomes one ICONDIR entry. Default 16, 32, 48, 256.

.PARAMETER Png
  Write a PNG preview of the 256 px frame beside the .ico (a visual check target).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File workstation\scripts\new-icon.ps1 -OutFile D:\dsh-workstation\app\icon.ico
#>
[CmdletBinding()]
param(
  # Empty means "icon.ico beside this script". Resolved in the body because
  # Windows PowerShell 5.1 leaves $PSScriptRoot empty during parameter binding.
  [string]$OutFile = '',
  [int[]]$Sizes = @(16, 32, 48, 256)
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($OutFile)) {
  $OutFile = Join-Path $PSScriptRoot 'icon.ico'
}

Add-Type -AssemblyName System.Drawing

# Gradient endpoints: a deep indigo top edge into a teal bottom edge.
$TopColor = [System.Drawing.Color]::FromArgb(255, 38, 64, 214)
$BottomColor = [System.Drawing.Color]::FromArgb(255, 24, 186, 168)
$MarkColor = [System.Drawing.Color]::FromArgb(255, 255, 255, 255)

# Choose a usable UI font once: Segoe UI is the Windows default face, Arial is the
# fallback for a stripped-down image. The resolved name lives at script scope so
# the shrink pass below can rebuild an equivalent font without touching a
# disposed Font object.
$MarkFontFamily = 'Segoe UI'
try {
  $probe = New-Object System.Drawing.Font($MarkFontFamily, 12, [System.Drawing.FontStyle]::Bold)
  $probe.Dispose()
} catch {
  $MarkFontFamily = 'Arial'
}

# Build a rounded-rectangle path with corners of $Radius.
function New-RoundedPath {
  param(
    [float]$X,
    [float]$Y,
    [float]$Width,
    [float]$Height,
    [float]$Radius
  )
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $diameter = $Radius * 2
  # Four quarter arcs, clockwise from the top-left corner.
  $path.AddArc($X, $Y, $diameter, $diameter, 180, 90)
  $path.AddArc(($X + $Width - $diameter), $Y, $diameter, $diameter, 270, 90)
  $path.AddArc(($X + $Width - $diameter), ($Y + $Height - $diameter), $diameter, $diameter, 0, 90)
  $path.AddArc($X, ($Y + $Height - $diameter), $diameter, $diameter, 90, 90)
  $path.CloseFigure()
  return $path
}

# Font for the wordmark: large sizes carry three letters and need room, small
# sizes carry one letter and use a larger relative size.
function New-MarkFont {
  param([int]$Size)
  $nominal = if ($Size -ge 48) { [float]($Size * 0.30) } else { [float]($Size * 0.58) }
  return New-Object System.Drawing.Font(
    $MarkFontFamily, $nominal, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
}

# Render one size and return its 32-bit DIB payload.
function New-IconDib {
  param([int]$Size)

  $bitmap = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $path = $null
  $brush = $null
  $font = $null
  $markBrush = $null
  $format = $null
  $stride = $Size * 4
  $pixels = $null

  try {
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    # Transparent outside the rounded square, so the icon sits on any background.
    $graphics.Clear([System.Drawing.Color]::Transparent)

    # Inset by a hair so the anti-aliased outer edge is not clipped by the canvas.
    $inset = [float][Math]::Max(0.5, $Size * 0.02)
    $rect = New-Object System.Drawing.RectangleF(
      $inset, $inset, [float]($Size - (2 * $inset)), [float]($Size - (2 * $inset)))
    $path = New-RoundedPath -X $rect.X -Y $rect.Y -Width $rect.Width -Height $rect.Height `
      -Radius ([float]($rect.Width * 0.24))
    $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
      $rect, $TopColor, $BottomColor, [System.Drawing.Drawing2D.LinearGradientMode]::Vertical)
    $graphics.FillPath($brush, $path)

    # Below ~48 px three letters are illegible, so the mark collapses to one.
    $text = if ($Size -ge 48) { 'DSH' } else { 'D' }
    $font = New-MarkFont -Size $Size

    # Shrink once when the wordmark would overflow the badge.
    $measure = $graphics.MeasureString($text, $font)
    $limit = [float]($rect.Width * 0.80)
    if ($measure.Width -gt $limit) {
      $scaled = $font.Size * ($limit / $measure.Width)
      $font.Dispose()
      $font = New-Object System.Drawing.Font(
        $MarkFontFamily, $scaled, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    }

    $format = New-Object System.Drawing.StringFormat
    $format.Alignment = [System.Drawing.StringAlignment]::Center
    $format.LineAlignment = [System.Drawing.StringAlignment]::Center
    $format.FormatFlags = [System.Drawing.StringFormatFlags]::NoClip
    $markBrush = New-Object System.Drawing.SolidBrush($MarkColor)
    $graphics.DrawString($text, $font, $markBrush, $rect, $format)

    # Pull the pixels out as top-down BGRA; the DIB below stores bottom-up rows.
    $bounds = New-Object System.Drawing.Rectangle(0, 0, $Size, $Size)
    $lockedBits = $bitmap.LockBits($bounds, [System.Drawing.Imaging.ImageLockMode]::ReadOnly,
      [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
      $stride = $lockedBits.Stride
      $pixels = New-Object 'byte[]' ($stride * $Size)
      [System.Runtime.InteropServices.Marshal]::Copy($lockedBits.Scan0, $pixels, 0, $pixels.Length)
    } finally {
      $bitmap.UnlockBits($lockedBits)
    }
  } finally {
    # Every GDI object is released even when a draw call throws.
    if ($null -ne $format) { $format.Dispose() }
    if ($null -ne $markBrush) { $markBrush.Dispose() }
    if ($null -ne $font) { $font.Dispose() }
    if ($null -ne $brush) { $brush.Dispose() }
    if ($null -ne $path) { $path.Dispose() }
    $graphics.Dispose()
    $bitmap.Dispose()
  }

  # ---- DIB payload ----------------------------------------------------------
  # BITMAPINFOHEADER (40 bytes), XOR bitmap (32 bpp, bottom-up), AND mask (1 bpp,
  # rows padded to 4 bytes, bottom-up). biHeight doubles to cover both bitmaps.
  $maskStride = [int]([Math]::Floor(($Size + 31) / 32)) * 4
  $stream = New-Object System.IO.MemoryStream
  $writer = New-Object System.IO.BinaryWriter($stream)
  try {
    $writer.Write([uint32]40)
    $writer.Write([int32]$Size)
    $writer.Write([int32]($Size * 2))
    $writer.Write([uint16]1)
    $writer.Write([uint16]32)
    $writer.Write([uint32]0)
    $writer.Write([uint32]0)
    $writer.Write([int32]0)
    $writer.Write([int32]0)
    $writer.Write([uint32]0)
    $writer.Write([uint32]0)

    for ($y = $Size - 1; $y -ge 0; $y--) {
      $writer.Write($pixels, ($y * $stride), $stride)
    }

    $maskRow = New-Object 'byte[]' $maskStride
    for ($y = $Size - 1; $y -ge 0; $y--) {
      [System.Array]::Clear($maskRow, 0, $maskStride)
      for ($x = 0; $x -lt $Size; $x++) {
        # A fully transparent pixel is masked out: the fallback for a 32-bit
        # aware reader, and the whole mask for one that only uses the AND bits.
        if ($pixels[(($y * $stride) + ($x * 4) + 3)] -eq 0) {
          $maskRow[[int][Math]::Floor($x / 8)] = $maskRow[[int][Math]::Floor($x / 8)] -bor [byte](1 -shl (7 - ($x % 8)))
        }
      }
      $writer.Write($maskRow, 0, $maskStride)
    }
    $writer.Flush()
    return $stream.ToArray()
  } finally {
    $writer.Dispose()
    $stream.Dispose()
  }
}

# Render every requested size, keeping the order that the ICONDIR entries need.
# The list is typed as byte[]: a plain += would let PowerShell unroll each payload
# into individual bytes, and every entry would then claim a length of 1.
$payloads = New-Object 'System.Collections.Generic.List[byte[]]'
foreach ($size in $Sizes) {
  if ($size -lt 1 -or $size -gt 256) { throw ('Unsupported icon size: ' + $size + ' (1..256)') }
  [byte[]]$payload = New-IconDib -Size $size
  $payloads.Add($payload)
}

# ---- ICONDIR ----------------------------------------------------------------
# Header:  reserved u16 = 0, type u16 = 1 (icon), count u16.
# Entry:   width u8 (0 means 256), height u8, colorCount u8 = 0, reserved u8 = 0,
#          planes u16 = 1, bitCount u16 = 32, bytesInRes u32, imageOffset u32.
# Payload: one DIB per entry, in the same order.
$count = $payloads.Count
$stream = New-Object System.IO.MemoryStream
$writer = New-Object System.IO.BinaryWriter($stream)
try {
  $writer.Write([uint16]0)
  $writer.Write([uint16]1)
  $writer.Write([uint16]$count)

  $offset = 6 + (16 * $count)
  for ($index = 0; $index -lt $count; $index++) {
    $size = $Sizes[$index]
    $payload = $payloads[$index]
    $dimension = if ($size -ge 256) { 0 } else { $size }
    $writer.Write([byte]$dimension)
    $writer.Write([byte]$dimension)
    $writer.Write([byte]0)
    $writer.Write([byte]0)
    $writer.Write([uint16]1)
    $writer.Write([uint16]32)
    $writer.Write([uint32]$payload.Length)
    $writer.Write([uint32]$offset)
    $offset += $payload.Length
  }
  foreach ($payload in $payloads) { $writer.Write($payload, 0, $payload.Length) }
  $writer.Flush()
  $bytes = $stream.ToArray()
} finally {
  $writer.Dispose()
  $stream.Dispose()
}

$parent = Split-Path -Parent $OutFile
if (-not [string]::IsNullOrWhiteSpace($parent) -and -not (Test-Path -LiteralPath $parent)) {
  New-Item -ItemType Directory -Path $parent -Force | Out-Null
}
[System.IO.File]::WriteAllBytes($OutFile, $bytes)
Write-Host ('Icon written: ' + $OutFile + ' (' + $bytes.Length + ' bytes, sizes ' + ($Sizes -join '/') + ')') -ForegroundColor Green
