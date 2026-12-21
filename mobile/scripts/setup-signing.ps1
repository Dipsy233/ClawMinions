# One-time Windows bootstrap. Never replace an existing signing identity.
$ErrorActionPreference = 'Stop'
$repo = 'Dipsy233/ClawMinions'
$dir = Join-Path $HOME '.android/clawminions'
$key = Join-Path $dir 'release.jks'
$password = Join-Path $dir 'password.txt'
$names = gh secret list -R $repo --json name -q '.[].name'
if ($LASTEXITCODE) { throw 'Unable to check GitHub secrets' }
if ($names -contains 'ANDROID_KEYSTORE_BASE64') { throw 'Existing GitHub signing key; refusing to overwrite.' }
if (!(Test-Path $dir)) {
    if ($names -contains 'ANDROID_KEYSTORE_PASSWORD') { throw 'Restore the original local signing directory before retrying.' }
    $javaHome = (java -XshowSettings:properties -version 2>&1 | Select-String 'java.home = ').ToString().Split('=', 2)[1].Trim()
    $tool = Join-Path $javaHome 'bin/keytool.exe'
    if (!(Test-Path $tool)) { throw 'JDK keytool required' }
    New-Item -ItemType Directory -Path $dir | Out-Null
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    icacls $dir /inheritance:r /grant:r "*${sid}:(OI)(CI)F" | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot protect local signing directory' }
    $pass = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
    [IO.File]::WriteAllText($password, $pass)
    & $tool -genkeypair -keystore $key -storetype JKS -alias clawminions -keyalg RSA -keysize 4096 -validity 36500 -dname 'CN=ClawMinions' -storepass:file $password -keypass:file $password
    if ($LASTEXITCODE) { throw 'Key generation failed' }
}
$encoded = [Convert]::ToBase64String([IO.File]::ReadAllBytes($key))
[IO.File]::ReadAllText($password) | gh secret set ANDROID_KEYSTORE_PASSWORD -R $repo
if ($LASTEXITCODE) { throw 'Password upload failed' }
$encoded | gh secret set ANDROID_KEYSTORE_BASE64 -R $repo
if ($LASTEXITCODE) { throw 'Keystore upload failed' }
Write-Host "Signing configured. Back up $dir securely."
