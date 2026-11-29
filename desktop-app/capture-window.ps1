param(
  [Parameter(Mandatory = $true)][string]$Out,
  [Parameter(Mandatory = $true)][string[]]$Titles
)

# 桌面壳首屏取证用：按窗口标题捞可见顶层窗口，取它们的并集矩形，截屏落 PNG。
# 只读截图，不动窗口、不点任何东西。

Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Win32Cap {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
"@

$rects = New-Object System.Collections.ArrayList
$cb = [Win32Cap+EnumWindowsProc] {
  param($h, $l)
  if (-not [Win32Cap]::IsWindowVisible($h)) { return $true }
  $len = [Win32Cap]::GetWindowTextLength($h)
  if ($len -le 0) { return $true }
  $sb = New-Object System.Text.StringBuilder ($len + 1)
  [void][Win32Cap]::GetWindowText($h, $sb, $sb.Capacity)
  $title = $sb.ToString()
  foreach ($t in $Titles) {
    if ($title.Contains($t)) {
      $r = New-Object Win32Cap+RECT
      [void][Win32Cap]::GetWindowRect($h, [ref]$r)
      [void]$rects.Add($r)
      break
    }
  }
  return $true
}
[void][Win32Cap]::EnumWindows($cb, [IntPtr]::Zero)

if ($rects.Count -eq 0) {
  Write-Error ("没找到标题含 [{0}] 的可见窗口" -f ($Titles -join ', '))
  exit 2
}

$left = ($rects | ForEach-Object { $_.Left } | Measure-Object -Minimum).Minimum
$top = ($rects | ForEach-Object { $_.Top } | Measure-Object -Minimum).Minimum
$right = ($rects | ForEach-Object { $_.Right } | Measure-Object -Maximum).Maximum
$bottom = ($rects | ForEach-Object { $_.Bottom } | Measure-Object -Maximum).Maximum
$w = $right - $left
$h = $bottom - $top

$dir = Split-Path -Parent $Out
if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }

$bitmap = New-Object System.Drawing.Bitmap $w, $h
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.CopyFromScreen($left, $top, 0, 0, (New-Object System.Drawing.Size($w, $h)))
$graphics.Dispose()
$bitmap.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bitmap.Dispose()

$names = @()
foreach ($t in $Titles) { $names += $t }
Write-Output ("saved {0} ({1}x{2}) windows={3} titles=[{4}]" -f $Out, $w, $h, $rects.Count, ($names -join ' | '))
