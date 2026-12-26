#Requires -Version 7.6
# Update a verified Rembobine installation. Never run Velopack or stop a
# recorder forcefully. The package id alone is ambiguous on early installs.
[CmdletBinding()]
param([switch]$Plan)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (!$IsWindows) { throw 'Local installation requires Windows.' }
. (Join-Path $PSScriptRoot 'local-quit.ps1')
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$profileRoot = Join-Path $env:APPDATA 'Rembobine'
$changes = [Collections.Generic.List[object]]::new()

function Get-ChildPath([string]$Base,[string]$Name) {
    if (!$Name -or [IO.Path]::IsPathRooted($Name) -or $Name -match '[:*?"<>|]|(^|[\\/])\.{1,2}([\\/]|$)|[. ]([\\/]|$)') {
        throw "Invalid package path $Name"
    }
    $folder = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($Base))
    $path = [IO.Path]::GetFullPath([IO.Path]::Combine($folder,$Name))
    if (!$path.StartsWith($folder + '\',[StringComparison]::OrdinalIgnoreCase)) { throw "Path outside $folder" }
    for ($cursor=$path; $cursor; $cursor=[IO.Path]::GetDirectoryName($cursor)) {
        if ([IO.Path]::Exists($cursor) -and ([IO.File]::GetAttributes($cursor) -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Refusing to follow a link at $cursor"
        }
    }
    return $path
}
function Test-Fork([string]$Folder) {
    $manifestPath = Get-ChildPath $Folder 'sq.version'
    if (![IO.File]::Exists($manifestPath)) { return $false }
    [xml]$manifest = [IO.File]::ReadAllText($manifestPath)
    $info = $manifest.package.metadata
    return $info.id -in 'Segra','Rembobine' -and $info.title -eq 'Rembobine' -and
        $info.mainExe -eq 'Rembobine.exe' -and [IO.File]::Exists((Get-ChildPath $Folder 'Rembobine.exe')) -and
        [IO.File]::Exists((Get-ChildPath $Folder 'Rembobine.dll')) -and ![IO.File]::Exists((Join-Path $Folder 'Segra.exe'))
}
function Get-FileDigest([string]$Path) {
    if ([IO.File]::Exists($Path)) { return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }
    if ([IO.Path]::Exists($Path)) { throw "Expected a file at $Path" }
}
function Add-Replacement([string]$Part,[string]$Name,[string]$Source,[string]$Expected) {
    $base = if ($Part -eq 'runtime') { $install } else { $profileRoot }
    $path = Get-ChildPath $base $Name
    if ($Expected -notmatch '^[0-9a-f]{64}$' -or (Get-FileDigest $Source) -ne $Expected) {
        throw "Build or archive mismatch for $Name. Run npm run verify again."
    }
    $previous = Get-FileDigest $path
    if ($previous -eq $Expected) { return }
    if ($path -in $changes.Target) { throw "Duplicate output $Name" }
    $changes.Add([pscustomobject]@{ Part=$Part; Name=$Name; Target=$path; Source=$Source; Before=$previous; After=$Expected })
}
function Assert-CleanCheckout {
    if ((git -C $root rev-parse --verify HEAD) -ne $head -or (git -C $root status --porcelain --untracked-files=normal) -or
        (Test-Path -LiteralPath (git -C $root rev-parse --path-format=absolute --git-path MERGE_HEAD))) {
        throw 'Finish or commit the merge and any local changes before installing.'
    }
}
function Get-InstalledProcess {
    $running = @(Get-Process -Name Rembobine -ErrorAction SilentlyContinue)
    if ($running.Count -gt 1 -or ($running.Count -eq 1 -and $running[0].Path -ne $exe)) {
        throw 'A different Rembobine instance is running. Nothing was stopped.'
    }
    if ($running.Count) { return $running[0] }
}
function Stop-InstalledApp {
    if (!(Test-Fork $install)) { throw 'This is not the selected Rembobine installation.' }
    $running = Get-InstalledProcess
    if (!$running) { return }
    if (!(Test-RembobineQuit (Get-ChildPath $install 'Rembobine.dll'))) {
        throw 'Could not verify --quit in the running build. Use Quit Rembobine in the tray before installing.'
    }
    Write-Host 'Waiting for Rembobine to finish recording and quit normally...'
    $quit = Start-Process -FilePath $exe -ArgumentList '--quit' -WorkingDirectory $install -WindowStyle Hidden -Wait -PassThru
    if ($quit.ExitCode -ne 0 -or !$running.WaitForExit(3000) -or (Get-InstalledProcess)) {
        throw "Rembobine did not confirm shutdown (exit $($quit.ExitCode)). No files will be replaced."
    }
}
function Start-InstalledApp {
    if (!(Test-Fork $install)) { throw 'Unexpected installation during restart.' }
    Start-Process -FilePath $exe -WorkingDirectory $install -WindowStyle Hidden -ArgumentList '--restart-minimized' -PassThru
}
function Copy-Checked([string]$Source,[string]$Target,[string]$Expected) {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Target))
    [IO.File]::Copy($Source,$Target,$false)
    if ((Get-FileDigest $Target) -ne $Expected) { throw "Backup verification failed for $Target" }
}
function Set-CheckedFile([string]$Source,[string]$Target,[string]$Expected,$Previous) {
    $temporary = $Target + '.' + [guid]::NewGuid().ToString('N') + '.new'
    Copy-Checked $Source $temporary $Expected
    try {
        if ((Get-FileDigest $Target) -ne $Previous) { throw "Target changed during update at $Target" }
        [IO.File]::Move($temporary,$Target,($null -ne $Previous))
    } finally {
        if ([IO.File]::Exists($temporary) -and (Get-FileDigest $temporary) -eq $Expected) {
            $aside = Get-ChildPath $backup ('unused-' + [guid]::NewGuid().ToString('N'))
            [IO.File]::Move($temporary,$aside)
        }
    }
}
function Backup-Profile {
    # Never copy media or credential-bearing settings into the Git checkout.
    $files = @(Get-ChildItem -LiteralPath $profileRoot -File -Force -Filter '*.json*')
    foreach ($sub in '.migrations','metadata','interrupted') {
        $base = if ($sub -eq '.migrations') { $profileRoot } else { $cache }
        $folder = Get-ChildPath $base $sub
        if ([IO.Directory]::Exists($folder)) {
            foreach ($file in Get-ChildItem -LiteralPath $folder -File -Recurse -Force) {
                $part = [IO.Path]::GetRelativePath($base,$file.FullName)
                $path = Get-ChildPath $base $part
                Copy-Checked $path (Get-ChildPath $backup "profile\$part") (Get-FileDigest $path)
            }
        }
    }
    foreach ($file in $files) {
        $path = Get-ChildPath $profileRoot $file.Name
        Copy-Checked $path (Get-ChildPath $backup "profile\$($file.Name)") (Get-FileDigest $path)
    }
}
function Wait-ForStartup([Diagnostics.Process]$App,[string]$Revision,[string]$ObsVersion) {
    $deadline = [datetime]::UtcNow.AddSeconds(90)
    $startup = $App.StartTime.AddSeconds(-1)
    $log = Get-ChildPath $profileRoot 'logs.log'
    do {
        if ($App.HasExited) { throw "Rembobine exited unexpectedly ($($App.ExitCode))." }
        if ([IO.File]::Exists($log)) {
            $tail = (Get-Content -LiteralPath $log -Tail 2400) -join [Environment]::NewLine
            $start = $tail.LastIndexOf('Application starting up...',[StringComparison]::Ordinal)
            if ($start -ge 0) {
                $recent = $tail.Substring($start)
                $line = $tail.Substring(0,$start).Split([char]10)[-1]
                $timestamp = [datetime]::MinValue
                if ($line.Length -ge 23 -and [datetime]::TryParseExact($line.Substring(0,23),'yyyy-MM-dd HH:mm:ss.fff',
                    [cultureinfo]::InvariantCulture,[Globalization.DateTimeStyles]::None,[ref]$timestamp) -and $timestamp -ge $startup -and
                    $recent.Contains("Rembobine build $Revision,") -and $recent.Contains('Starting application minimized') -and
                    $recent.Contains("OBS version: $ObsVersion") -and $recent.Contains('OBS initialized successfully!') -and
                    (Get-InstalledProcess).Id -eq $App.Id) {
                    Write-Host "Running Rembobine $Revision with OBS $ObsVersion, PID $($App.Id)."
                    return
                }
            }
        }
        Start-Sleep -Milliseconds 500
    } while ([datetime]::UtcNow -lt $deadline)
    throw 'The verified revision or OBS initialization could not be confirmed.'
}

$head = git -C $root rev-parse --verify HEAD
Assert-CleanCheckout
$possible = @('Rembobine/current','Segra/current' | ForEach-Object { Join-Path $env:LOCALAPPDATA $_ } | Where-Object { Test-Fork $_ })
if ($possible.Count -ne 1) { throw 'Expected exactly one Rembobine installation. Standalone Segra is never a target.' }
$install = $possible[0]
$exe = Get-ChildPath $install 'Rembobine.exe'
$settingsFile = Get-ChildPath $profileRoot 'settings.json'
$prefs = Get-Content -LiteralPath $settingsFile -Raw | ConvertFrom-Json
$cache = if ($prefs.cacheFolder) { [IO.Path]::GetFullPath($prefs.cacheFolder) } else { $profileRoot }
if (![IO.Directory]::Exists($cache) -or ![IO.Directory]::Exists($prefs.contentFolder)) { throw 'The configured library or cache is offline.' }
if ($prefs.pendingOBSUpdate) { throw 'Resolve the pending OBS update first.' }
$stamp = Get-ChildPath $root "artifacts\verify\$head.json"
if (![IO.File]::Exists($stamp)) {
    if ($Plan) { throw 'Run npm run verify on this revision before previewing it.' }
    pwsh -NoLogo -NoProfile -File (Join-Path $PSScriptRoot 'test-integration.ps1')
    Assert-CleanCheckout
}
$tested = Get-Content -LiteralPath $stamp -Raw | ConvertFrom-Json -AsHashtable
if ($tested.commit -ne $head -or $tested.directory -notmatch '^[0-9a-f]{32}$' -or
    !$tested.files['Rembobine.exe'] -or !$tested.files['Rembobine.dll'] -or !$tested.files['Rembobine.deps.json']) {
    throw 'No verified Windows build for this revision.'
}
$build = Get-ChildPath $root "artifacts\verify\$($tested.directory)"
foreach ($name in $tested.files.Keys) {
    if ($name -notmatch '\.(dll|exe|ico|png|json)$' -or $name -in 'Segra.exe','Segra.dll','Update.exe','Rembobine.Hotkeys.exe') { throw "Unexpected package file $name" }
    Add-Replacement 'runtime' $name (Get-ChildPath $build $name) $tested.files[$name]
}

# Respect a pinned OBS version. Only a committed, checksum-verified LFS archive
# is eligible, and never an arbitrary download or a package from another fork.
$bundles = @(git -C $root ls-files 'Obs/*.zip' | ForEach-Object {
    if ($_ -match '^Obs/OBS (\d+\.\d+\.\d+)\.zip$') {
        [pscustomobject]@{ Path=$_; Version=[version]$Matches[1] }
    }
} | Sort-Object Version -Descending)
$bundle = $bundles | Where-Object { !$prefs.selectedOBSVersion -or "$($_.Version)" -eq $prefs.selectedOBSVersion } | Select-Object -First 1
if (!$bundle) { throw 'The requested OBS version is unavailable in this checkout.' }
$archive = Get-ChildPath $root $bundle.Path
$pointer = git -C $root show "HEAD:$($bundle.Path)"
if (!(($pointer -join [Environment]::NewLine) -match 'oid sha256:([a-f0-9]{64})') -or (Get-FileDigest $archive) -ne $Matches[1]) {
    throw 'Restore and verify the tracked OBS archive with Git LFS.'
}
$archiveHash = $Matches[1]
$object = git -C $root rev-parse --verify "HEAD:$($bundle.Path)"
$stage = Get-ChildPath $root ("artifacts\verify\runtime-" + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($stage)
$pack = [IO.Compression.ZipFile]::OpenRead($archive)
try {
    foreach ($entry in $pack.Entries) {
        if (!$entry.Name) { continue }
        $name = $entry.FullName.Replace('/','\')
        if ($name -match '^(Rembobine|Segra|Update|sq)[.\\]' -or $name -in $tested.files.Keys) { throw "Unexpected OBS file $name" }
        $target = Get-ChildPath $install $name
        $stream = $entry.Open()
        try { $expected = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)) }
        finally { $stream.Dispose() }
        if ((Get-FileDigest $target) -eq $expected) { continue }
        $source = Get-ChildPath $stage $name
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($source))
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,$source,$false)
        Add-Replacement 'runtime' $name $source $expected
    }
} finally { $pack.Dispose() }
$hashFile = Get-ChildPath $stage 'obs.hash'
[IO.File]::WriteAllText($hashFile,$object)
Add-Replacement 'cache' 'obs.zip' $archive $archiveHash
Add-Replacement 'cache' 'obs.hash' $hashFile (Get-FileDigest $hashFile)
Write-Host "Target $install"
Write-Host "Verified revision $head, OBS $($bundle.Version), $($changes.Count) changed files."
# A running copy must support a normal exit, including if this update needs
# to roll back after launching the new build. Preview enforces the same checks.
if ($changes.Count -and (Get-InstalledProcess)) {
    if (!(Test-RembobineQuit (Get-ChildPath $install 'Rembobine.dll'))) {
        throw 'Could not verify --quit in the running build. Use Quit Rembobine in the tray before installing.'
    }
    if (!(Test-RembobineQuit (Get-ChildPath $build 'Rembobine.dll'))) {
        throw 'Cannot confirm normal shutdown support in the new build. No files replaced.'
    }
    Write-Host 'Normal shutdown support verified for both builds.'
}
if ($Plan) { $changes | Select-Object Part,Name | Format-Table -AutoSize; return }
if (!$changes.Count) { Write-Host 'Already installed.'; return }

$backup = Get-ChildPath $env:LOCALAPPDATA ("Rembobine\LocalUpdates\" + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($backup)
Write-Host "Backup $backup"
$applied = [Collections.Generic.List[object]]::new()
$launched = $null
Assert-CleanCheckout
$wasRunning = $null -ne (Get-InstalledProcess)
Stop-InstalledApp
try {
    $closed = Get-Content -LiteralPath $settingsFile -Raw | ConvertFrom-Json
    if ($closed.contentFolder -ne $prefs.contentFolder -or $closed.cacheFolder -ne $prefs.cacheFolder -or
        $closed.pendingOBSUpdate -or $closed.selectedOBSVersion -ne $prefs.selectedOBSVersion) { throw 'Settings changed while preparing the update.' }
    Backup-Profile
    $log = Get-ChildPath $backup 'plan.json'
    $changes | Select-Object Part,Name,Before,After | ConvertTo-Json -AsArray | Set-Content -LiteralPath $log
    foreach ($change in $changes) {
        if ($null -ne $change.Before) {
            $saved = Get-ChildPath $backup "$($change.Part)\$($change.Name)"
            Copy-Checked $change.Target $saved $change.Before
        }
    }
    # Keep the new executable last. Unknown files, other applications and
    # user-created libraries are never considered for pruning.
    foreach ($change in $changes | Sort-Object { $_.Name -eq 'Rembobine.exe' }) {
        $base = if ($change.Part -eq 'runtime') { $install } else { $profileRoot }
        $target = Get-ChildPath $base $change.Name
        Set-CheckedFile $change.Source $target $change.After $change.Before
        $applied.Add($change)
        if ((Get-FileDigest $target) -ne $change.After) { throw "Post-install check failed for $target" }
    }
    if ($wasRunning) {
        $launched = Start-InstalledApp
        Wait-ForStartup $launched $head.Substring(0,10) "$($bundle.Version)"
    }
    Write-Host "Installed $($changes.Count) files. Settings and catalog backup in $backup"
} catch {
    $reason = $_.Exception.Message
    if ($null -ne $launched -and !$launched.HasExited) { Stop-InstalledApp }
    if (Get-InstalledProcess) { throw "A new instance is running. Rollback stopped. Backup $backup. $reason" }
    for ($i=$applied.Count-1; $i -ge 0; --$i) {
        $change = $applied[$i]
        $base = if ($change.Part -eq 'runtime') { $install } else { $profileRoot }
        $target = Get-ChildPath $base $change.Name
        if ((Get-FileDigest $target) -ne $change.After) { throw "Rollback stopped at a changed file $target. Backup $backup" }
        if ($null -eq $change.Before) {
            $aside = Get-ChildPath $backup "added\$($change.Part)\$($change.Name)"
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($aside))
            [IO.File]::Move($target,$aside)
        } else {
            $saved = Get-ChildPath $backup "$($change.Part)\$($change.Name)"
            Set-CheckedFile $saved $target $change.Before $change.After
        }
    }
    if ($wasRunning) { [void](Start-InstalledApp) }
    throw "Update aborted and program changes reverted. The profile was left in place. $reason"
}
