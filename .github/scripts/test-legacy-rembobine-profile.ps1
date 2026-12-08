#Requires -Version 7.6
param([Parameter(Mandatory)][string]$AssemblyPath)

$ErrorActionPreference = 'Stop'
$app = [Reflection.Assembly]::LoadFrom((Resolve-Path -LiteralPath $AssemblyPath).Path)
$legacy = $app.GetType('Segra.Backend.Core.LegacyRembobineProfile', $true)
$recover = $legacy.GetMethod('Recover', [Reflection.BindingFlags]'Static,NonPublic').CreateDelegate(
    [Func[string,string,string,string,System.Text.Json.Nodes.JsonObject]])
$fixture = [IO.Directory]::CreateTempSubdirectory('rembobine-profile-test-').FullName
$library = Join-Path $fixture 'Videos/Rembobine'
$external = Join-Path $fixture 'Videos/Segra'
$old = Join-Path $fixture 'Roaming/Segra'
$new = Join-Path $fixture 'Roaming/Rembobine'
$manifest = Join-Path $fixture 'Local/Segra/current/sq.version'
$metadata = Join-Path $old 'metadata/Clips'
$recording = Join-Path $library 'Clips/Fixture Game/Keep.mp4'
$other = Join-Path $external 'Clips/Other.mp4'

function Get-SourceSnapshot {
    foreach ($root in @($library, $external, $old, (Split-Path $manifest))) {
        Get-ChildItem -LiteralPath $root -Force -Recurse | Sort-Object FullName | ForEach-Object {
            $value = if ($_.PSIsContainer) { 'Directory' } else { (Get-FileHash -LiteralPath $_.FullName).Hash }
            "$($_.FullName) $value"
        }
    }
}

try {
    foreach ($path in @((Split-Path $manifest), (Split-Path $recording), (Split-Path $other), $metadata)) {
        [void][IO.Directory]::CreateDirectory($path)
    }
    foreach ($path in $recording, $other) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'fixtures/segra-sample.mp4') -Destination $path
    }
    $id = 'e75cee8835f34ba9a4f3d9bd220b8d23'
    $sidecar = @{
        Id = $id; FilePath = $recording; Title = 'My saved clip'; Type = 'Clip'
        Bookmarks = @(@{ Id = 17; Type = 'Manual'; Time = '00:00:00.500' })
    }
    $sidecar | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $metadata "$id.json")
    @{ Id = 'foreign'; FilePath = $other; Title = 'Other clip' } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $metadata 'foreign.json')
    @{ contentFolder = $library; cacheFolder = $old; bitrate = 83; autoDeleteOldContent = $true } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $old 'settings.json')

    $package = '<package><metadata><id>Segra</id><title>{0}</title><mainExe>{0}.exe</mainExe></metadata></package>'
    $package -f 'Segra' | Set-Content -LiteralPath $manifest
    $before = @(Get-SourceSnapshot)
    if ($null -ne $recover.Invoke($manifest, $old, $new, $library) -or (Test-Path -LiteralPath $new) -or
        (Compare-Object $before @(Get-SourceSnapshot))) { throw 'An upstream Segra installation was adopted or changed.' }

    $package -f 'Rembobine' | Set-Content -LiteralPath $manifest
    $before = @(Get-SourceSnapshot)
    $settings = $recover.Invoke($manifest, $old, $new, $library)
    if ($null -eq $settings) { throw 'The Rembobine profile was not recovered.' }
    $saved = $settings.ToJsonString() | ConvertFrom-Json
    if ([IO.Path]::GetFullPath($saved.cacheFolder) -ne $new -or
        [IO.Path]::GetFullPath($saved.contentFolder) -ne $library -or
        $saved.bitrate -ne 83 -or !$saved.unlimitedStorage -or $saved.autoDeleteOldContent) {
        throw 'Recovered settings lost a preference or retained the old cache or cleanup policy.'
    }
    $copied = Get-Content -LiteralPath (Join-Path $new "metadata/Clips/$id.json") -Raw | ConvertFrom-Json
    if ($copied.Title -cne $sidecar.Title -or $copied.Bookmarks.Count -ne 1 -or
        $copied.Bookmarks[0].Id -ne 17 -or $copied.Bookmarks[0].Time -ne '00:00:00.500' -or
        (Test-Path -LiteralPath (Join-Path $new 'metadata/Clips/foreign.json')) -or
        (Compare-Object $before @(Get-SourceSnapshot))) {
        throw 'Recovery changed the source, lost a bookmark, or copied unrelated Segra metadata.'
    }
    Write-Host 'Legacy Rembobine profile recovered with its preferences and bookmark. Segra files preserved.'
} finally {
    $resolved = (Resolve-Path -LiteralPath $fixture).Path
    if ([IO.Path]::GetDirectoryName($resolved) -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -and
        [IO.Path]::GetFileName($resolved).StartsWith('rembobine-profile-test-')) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
