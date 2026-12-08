param(
    [Parameter(Mandatory)]
    [ValidateSet('Standard', 'Custom')]
    [string]$SourceLayout
)

$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or $env:REMBOBINE_RUNNER_ENVIRONMENT -cne 'github-hosted') {
    throw 'This first-launch test requires a fresh GitHub-hosted Windows runner.'
}

$videos = [Environment]::GetFolderPath('MyVideos', 'Create')
$appData = [Environment]::GetFolderPath('ApplicationData')
$segraProfile = Join-Path $appData 'Segra'
$rembobineProfile = Join-Path $appData 'Rembobine'
$preferredLibrary = Join-Path $videos 'Rembobine'
$source = if ($SourceLayout -eq 'Custom') { $preferredLibrary } else { Join-Path $videos 'Segra' }
$expectedLibrary = if ($SourceLayout -eq 'Custom') { "$preferredLibrary (2)" } else { $preferredLibrary }

foreach ($path in @($source, $expectedLibrary, $segraProfile, $rembobineProfile)) {
    if (Test-Path -LiteralPath $path) { throw "Expected a clean runner, found $path before setup" }
}

$clips = New-Item -ItemType Directory -Path (Join-Path $source 'Clips' 'Fixture Game')
$metadata = New-Item -ItemType Directory -Path (Join-Path $segraProfile 'metadata' 'Clips')
$recording = Join-Path $clips.FullName 'original.mp4'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'fixtures/segra-sample.mp4') -Destination $recording
@{ contentFolder = $source; cacheFolder = $segraProfile } |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $segraProfile 'settings.json')
$id = '55dc8a0d4d584d7b91cef1c9a5553c4b'
@{
    Id = $id; Type = 'Clip'; FilePath = $recording; FileName = 'original'
    Title = 'Fixture clip'; Game = 'Fixture Game'; Duration = '00:00:01'
    Bookmarks = @(@{ Id = 7; Type = 'Manual'; Time = '00:00:00.500' })
} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $metadata.FullName "$id.json")

function Get-SegraSnapshot {
    foreach ($root in @($source, $segraProfile)) {
        Get-ChildItem -LiteralPath $root -Recurse -Force | Sort-Object FullName | ForEach-Object {
            $hash = if ($_.PSIsContainer) { 'Directory' } else { (Get-FileHash -LiteralPath $_.FullName).Hash }
            "$hash $($_.FullName)"
        }
    }
}

$before = @(Get-SegraSnapshot)
node "$PSScriptRoot/smoke-test-ui.mjs" ./publish/Rembobine.exe ./smoke-test.png
$smokeExit = $LASTEXITCODE
$changes = Compare-Object -CaseSensitive $before @(Get-SegraSnapshot)
if ($changes) { throw "First launch changed Segra's files or directories: $($changes | Out-String)" }
if ($smokeExit -ne 0) { throw "UI smoke test failed with exit code $smokeExit" }

$settings = Get-Content -LiteralPath (Join-Path $rembobineProfile 'settings.json') -Raw | ConvertFrom-Json
if ([IO.Path]::GetFullPath($settings.contentFolder) -ne $expectedLibrary -or
    [IO.Path]::GetFullPath($settings.cacheFolder) -ne $rembobineProfile -or
    !(Test-Path -LiteralPath $expectedLibrary -PathType Container) -or
    !(Test-Path -LiteralPath (Join-Path $rembobineProfile 'logs.log') -PathType Leaf)) {
    throw 'Rembobine did not start with the expected independent profile, log and video library.'
}
Write-Host "First launch preserved the $SourceLayout Segra library, bookmarks and settings."
