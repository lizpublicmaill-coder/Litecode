# Authenticode-sign the Windows exes. Used by the GitHub workflow and runnable locally on Windows.
#
#   CI:     set the repository secrets WINDOWS_CERT_BASE64 (your .pfx, base64) and WINDOWS_CERT_PASSWORD.
#   Local:  $env:CERT_FILE = 'C:\path\cert.pfx'; $env:CERT_PASSWORD = '...'; pwsh scripts/sign.ps1
#
# The signed exes are test-run afterwards; if signing broke one, the unsigned copy is restored.
param([string[]]$Files = @('dist/litecode.exe', 'dist/litecode-cli.exe'))
$ErrorActionPreference = 'Stop'

$pfx = $env:CERT_FILE; $temp = $false
if (-not $pfx) {
  if (-not $env:CERT_B64) { Write-Host 'No certificate configured: leaving the exes unsigned.'; exit 0 }
  $pfx = Join-Path ($env:RUNNER_TEMP ?? [IO.Path]::GetTempPath()) 'litecode-cert.pfx'
  [IO.File]::WriteAllBytes($pfx, [Convert]::FromBase64String($env:CERT_B64)); $temp = $true
}
try {
  $tool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
  if (-not $tool) { throw 'signtool.exe not found (install the Windows SDK).' }
  $stamp = if ($env:TIMESTAMP_URL) { $env:TIMESTAMP_URL } else { 'http://timestamp.digicert.com' }
  foreach ($f in $Files) {
    Copy-Item $f "$f.unsigned" -Force
    & $tool.FullName sign /fd SHA256 /f $pfx /p $env:CERT_PASSWORD /tr $stamp /td SHA256 /d 'LiteCode' $f
    if ($LASTEXITCODE -ne 0) { Move-Item "$f.unsigned" $f -Force; throw "signtool failed for $f" }
    # the packaged exe must still start after signing
    $p = Start-Process -FilePath $f -ArgumentList '--version' -Wait -PassThru -WindowStyle Hidden
    if ($p.ExitCode -ne 0) { Move-Item "$f.unsigned" $f -Force; Write-Warning "$f no longer starts after signing; kept it UNSIGNED."; continue }
    Remove-Item "$f.unsigned" -Force
    & $tool.FullName verify /pa $f
    if ($LASTEXITCODE -ne 0) { Write-Warning "$f is signed, but Windows does not trust the certificate chain (normal for a self-signed test certificate)." }
    else { Write-Host "Signed and verified: $f" }
  }
} finally { if ($temp) { Remove-Item $pfx -Force -ErrorAction SilentlyContinue } }
