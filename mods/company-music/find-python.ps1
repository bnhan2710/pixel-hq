[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$keys = @(
  'HKCU:\Software\Python\PythonCore\*\InstallPath',
  'HKLM:\Software\Python\PythonCore\*\InstallPath',
  'HKLM:\Software\WOW6432Node\Python\PythonCore\*\InstallPath'
)
Get-Item -Path $keys -ErrorAction SilentlyContinue | ForEach-Object {
  $exe = $_.GetValue('ExecutablePath')
  $dir = $_.GetValue('')
  if (-not $exe -and $dir) { $exe = Join-Path $dir 'python.exe' }
  if ($exe -and (Test-Path -LiteralPath $exe -PathType Leaf)) { $exe }
} | Select-Object -Unique
exit 0
