$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$exe = Join-Path $root 'node_modules\electron\dist\electron.exe'

if (-not (Test-Path -LiteralPath $exe)) {
  Write-Error "找不到 Electron：$exe。请先在项目目录执行 npm install。"
  exit 1
}

$cmd = '"' + $exe + '" "' + $root + '"'
$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = $cmd
  CurrentDirectory = $root
}
Write-Output "Pet started PID: $($res.ProcessId), Return: $($res.ReturnValue)"
