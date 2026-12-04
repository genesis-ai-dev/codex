param([Parameter(Mandatory)][string]$Assets, [Parameter(Mandatory)][string]$Arch)
$ErrorActionPreference = 'Stop'
function Assert-Publisher($path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $path
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Frontier R&D Ltd') {
        throw "Untrusted signature on $path ($($signature.Status))"
    }
}
function Invoke-Setup($path, $flags) {
    $process = Start-Process -FilePath $path -ArgumentList $flags -PassThru
    if (!$process.WaitForExit(300000) -or $process.ExitCode -ne 0) { throw "Setup failed: $path ($($process.ExitCode))" }
}
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Use a disposable hosted runner' }
Assert-Publisher (Get-Item "$Assets/CodexInstall-$Arch-*.exe").FullName
foreach ($scope in 'UserSetup','Setup') {
    $package = (Get-Item "$Assets/Codex$scope-$Arch-*.exe").FullName
    Assert-Publisher $package
    $dir = Join-Path $env:RUNNER_TEMP "signed-install-$scope"
    if (Test-Path $dir) { throw "Occupied test destination: $dir" }
    Invoke-Setup $package "/SP- /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=`"$dir`" /MERGETASKS=!runcode,!addtopath"
    $uninstaller = (Get-Item "$dir/unins000.exe").FullName
    Assert-Publisher $uninstaller
    Invoke-Setup $uninstaller '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART'
    if (Test-Path "$dir/Codex.exe") { throw "Uninstall did not finish for $scope" }
}
