#Requires -Version 7.6
# The verified assembly is inspected without executing it. The installer
# and all writable inputs use a separate, synthetic local installation.
param([string]$AssemblyPath)
. (Join-Path $PSScriptRoot 'local-quit.ps1')
if ($AssemblyPath -and !(Test-RembobineQuit $AssemblyPath)) {
    throw 'The verified Windows build cannot be detected as supporting --quit.'
}
$Source = Join-Path $PSScriptRoot 'install-local.ps1'
$ErrorActionPreference='Stop'
$root = Join-Path ([IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../artifacts/verify'))) ('installer-case-' + [guid]::NewGuid().ToString('N'))
$env:LOCALAPPDATA = Join-Path $root 'artifacts/local'
$env:APPDATA = Join-Path $root 'artifacts/roaming'
$profilePath = Join-Path $env:APPDATA 'Rembobine'
$install = Join-Path $env:LOCALAPPDATA 'Segra/current'
$caseScript = Join-Path $root '.github/scripts/install-local.ps1'
$package = Join-Path $root 'artifacts/package'
$catalog = Join-Path $root 'artifacts/library'
$archive = Join-Path $root 'Obs/OBS 2.0.4.zip'
foreach ($folder in $install,$profilePath,(Join-Path $profilePath 'metadata/Session'),(Join-Path $profilePath '.migrations'),(Split-Path $caseScript),$package,$catalog,(Split-Path $archive)) {
    [void][IO.Directory]::CreateDirectory($folder)
}
function Put-File([string]$Path,[string]$Value) {
    if (!$Path.StartsWith($root + '\')) {throw 'fixture path outside workspace'}
    [IO.File]::WriteAllText($Path,$Value)
}
function Verify-File($Path,$Expected){
    if (![IO.File]::Exists($Path) -or [IO.File]::ReadAllText($Path) -cne $Expected) {
        throw "Unexpected value in $Path"
    }
}
function Invoke-Update($Expected, [string[]]$Switches=@()) {
    $out = & pwsh -NoLogo -NoProfile -File $caseScript @Switches 2>&1 | Out-String
    if (($LASTEXITCODE -eq 0) -ne ($Expected -eq 0)) {throw "Unexpected result ($LASTEXITCODE) for update $Expected. $out"}
    $out
}
# The test process cannot see any real recorder. The malformed executable
# in the fixture would fail if this ever tried to start it.
$sourceText = [IO.File]::ReadAllText($Source).Replace('Get-Process -Name Rembobine','Get-Process -Name TestFixtureUnknown_5b8c0')
Put-File $caseScript $sourceText
Put-File (Join-Path $root '.github/scripts/local-quit.ps1') ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'local-quit.ps1')))
$decoy = Join-Path $root 'artifacts/fake.dll'
[IO.File]::WriteAllText($decoy, 'WindowsQuitCommand RequestAsync --quit', [Text.Encoding]::Unicode)
if ((Test-RembobineQuit $decoy) -or (Test-RembobineQuit ([object].Assembly.Location))) {
    throw 'Accepted a decoy or an unrelated assembly as a recorder.'
}
Write-Output 'Normal shutdown metadata checks passed.'
Put-File (Join-Path $root '.gitignore') "artifacts/"
Put-File (Join-Path $root '.gitattributes') 'Obs/*.zip filter=lfs diff=lfs merge=lfs -text'
Put-File (Join-Path $install 'Rembobine.dll') 'old'
Put-File (Join-Path $install 'Rembobine.exe') 'dummy old'
Put-File (Join-Path $install 'obs.dll') 'old obs'
Put-File (Join-Path $install 'unknown.bin') 'keep'
$manifest = '<package><metadata><id>Segra</id><title>Rembobine</title><mainExe>Rembobine.exe</mainExe></metadata></package>'
Put-File (Join-Path $install 'sq.version') $manifest.Replace('Rembobine','Segra')
Put-File (Join-Path $profilePath 'settings.json') (@{cacheFolder=$profilePath;contentFolder=$catalog} |ConvertTo-Json)
Put-File (Join-Path $profilePath 'metadata/Session/1.json') 'bookmark'
Put-File (Join-Path $profilePath '.migrations/applied.json') 'migration'
Put-File (Join-Path $catalog 'game.mp4') 'precious'
Put-File (Join-Path $package 'obs.dll') 'new obs'
Put-File (Join-Path $package 'ffmpeg.exe') 'dummy'
[IO.Compression.ZipFile]::CreateFromDirectory($package,$archive)
git -C $root init -q
if ($LASTEXITCODE -or [IO.Path]::GetFullPath((git -C $root rev-parse --show-toplevel)) -ne $root) { throw 'Could not create an isolated repository' }
git -C $root add .gitignore .gitattributes Obs .github
git -C $root -c user.email=fixture@example.invalid -c user.name=Fixture -c commit.gpgsign=false -c core.hooksPath=artifacts/no-hooks commit -qm 'Synthetic install'
$head=git -C $root rev-parse --verify HEAD
$stage = [guid]::NewGuid().ToString('N')
$build = Join-Path $root "artifacts/verify/$stage"
[void][IO.Directory]::CreateDirectory($build)
$data = [ordered]@{commit=$head;directory=$stage;files=[ordered]@{}}
foreach ($name in 'Rembobine.exe','Rembobine.dll','Rembobine.deps.json','other.dll') {
    $target = Join-Path $build $name
    Put-File $target "new $name"
    $data.files[$name]=(Get-FileHash $target).Hash
}
$stamp = Join-Path $root "artifacts/verify/$head.json"
Put-File $stamp ($data|ConvertTo-Json)
if ((Invoke-Update 1 @('-Plan')) -notmatch 'Standalone Segra') {throw 'Fork detection failed'}
Put-File (Join-Path $install 'sq.version') $manifest
$plan=Invoke-Update 0 @('-Plan')
Verify-File (Join-Path $install 'Rembobine.dll') 'old'
$plan
Put-File (Join-Path $build 'Rembobine.dll') 'tampered'
$bad=Invoke-Update 1
if ($bad -notmatch 'mismatch') {throw 'Unvalidated build accepted'}
Put-File (Join-Path $build 'Rembobine.dll') 'new Rembobine.dll'
$lock = [IO.File]::Open((Join-Path $install 'Rembobine.exe'),'Open','Read','Read')
try {
    $rollback = Invoke-Update 1
    if ($rollback -notmatch 'program changes reverted') {throw "Expected rollback. $rollback"}
    Verify-File (Join-Path $install 'obs.dll') 'old obs'
    Verify-File (Join-Path $install 'Rembobine.dll') 'old'
    if ((Get-ChildItem -LiteralPath $install -Filter '*.new') -or [IO.File]::Exists((Join-Path $install 'other.dll'))) {throw 'New file left in installation'}
} finally { $lock.Dispose() }
$success = Invoke-Update 0
$success
Verify-File (Join-Path $install 'Rembobine.dll') 'new Rembobine.dll'
Verify-File (Join-Path $install 'obs.dll') 'new obs'
Verify-File (Join-Path $catalog 'game.mp4') 'precious'
Verify-File (Join-Path $install 'unknown.bin') 'keep'
Verify-File (Join-Path $profilePath 'metadata/Session/1.json') 'bookmark'
if ((Invoke-Update 0 @('-Plan')) -notmatch '0 changed files') {throw 'Update not idempotent'}
$copies=Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'Rembobine/LocalUpdates') -Directory
foreach($copy in $copies){
    Verify-File (Join-Path $copy.FullName 'runtime/Rembobine.dll') 'old'
    Verify-File (Join-Path $copy.FullName 'profile/metadata/Session/1.json') 'bookmark'
}
Write-Output 'OK: rejected Segra, verified build, locked executable rollback, upgrade, backups, idempotency, and library preservation.'
