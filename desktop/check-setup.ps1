# Run only on a disposable Windows runner.
$ErrorActionPreference = "Stop"
$installers = @(Get-ChildItem -File "$PSScriptRoot\dist\*-Setup.exe")
if ($installers.Count -ne 1) { throw "Expected one installer" }
$target = Join-Path $env:RUNNER_TEMP "ShelfHubSetupTest"
if (Test-Path -LiteralPath $target) { throw "Target directory is not empty" }
$setup = Start-Process -PassThru -FilePath $installers[0].FullName -ArgumentList "/S", "/D=$target"
if (-not $setup.WaitForExit(120000) -or $setup.ExitCode -ne 0) { throw "Installer failed" }
$exe = Join-Path $target "ShelfHub Accounts.exe"
if (-not (Test-Path -LiteralPath $exe)) { throw "Missing installed executable" }
$test = Start-Process -PassThru -FilePath $exe -ArgumentList "--smoke-test"
if (-not $test.WaitForExit(60000) -or $test.ExitCode -ne 0) {
  throw "Installed app test failed. Exit code $($test.ExitCode)"
}
Write-Output "SMOKE_OK installed Windows x64"
Get-FileHash -Algorithm SHA256 $installers[0].FullName | Format-List
