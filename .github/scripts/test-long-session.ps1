#Requires -Version 7.6
# Pass the published Windows DLL and put ffmpeg on PATH.
param([Parameter(Mandatory)][string]$AssemblyPath)

$ErrorActionPreference = 'Stop'
$assembly = [Reflection.Assembly]::LoadFrom((Resolve-Path -LiteralPath $AssemblyPath).Path)
$service = $assembly.GetType('Segra.Backend.Media.FFmpegService', $true)
$cases = @{
    '00:01:02.30' = '00:01:02.3000000'
    '23:59:59.99' = '23:59:59.9900000'
    '24:00:00' = '1.00:00:00'
    '27:12:55.82' = '1.03:12:55.8200000'
    '100:00:01.1234567' = '4.04:00:01.1234567'
    '12:60:00.00' = '00:00:00'
    '300000000:00:00.00' = '00:00:00'
    'N/A' = '00:00:00'
}
foreach ($case in $cases.GetEnumerator()) {
    $duration = $service::ExtractDuration("  Duration: $($case.Key), start: 0.000000, bitrate: N/A")
    if ($duration.ToString('c') -ne $case.Value) {
        throw "Unexpected duration for $($case.Key): $duration (expected $($case.Value))"
    }
}

$ffmpeg = (Get-Command ffmpeg -CommandType Application | Select-Object -First 1).Source
$previous = [Environment]::CurrentDirectory
$fixture = [IO.Directory]::CreateTempSubdirectory('rembobine-long-session-').FullName
try {
    [Environment]::CurrentDirectory = [IO.Path]::GetDirectoryName($ffmpeg)
    $video = Join-Path $fixture 'long.mp4'
    $thumbnail = Join-Path $fixture 'thumbnail.jpeg'
    $pixel = Join-Path $fixture 'luma.raw'
    # One frame per hour. A seek that wraps at midnight always lands on black.
    $source = "color=black:s=64x36:r=1/3600:d=194400,drawbox=w=iw:h=ih:color=white:t=fill:enable='gte(t,86400)'"
    & $ffmpeg -nostdin -loglevel error -f lavfi -i $source -c:v libx264 -bf 0 -g 1 -video_track_timescale 1000 $video
    if ($LASTEXITCODE) { throw 'Failed to create a 54-hour test video' }
    $duration = $service::GetVideoDuration($video, 1, 0).GetAwaiter().GetResult()
    if ($duration.TotalHours -ne 54) { throw "Expected 54 hours, got $duration" }
    [void]$service::CreateThumbnailFile($video, $thumbnail, 64, 6).GetAwaiter().GetResult()
    & $ffmpeg -nostdin -loglevel error -i $thumbnail -vf 'scale=1:1,format=gray' -frames:v 1 -f rawvideo $pixel
    if ($LASTEXITCODE -or [IO.File]::ReadAllBytes($pixel)[0] -lt 200) { throw 'Expected a white thumbnail after hour 24' }
    Write-Host 'Long-session durations and thumbnail seek passed.'
    $flags = [Reflection.BindingFlags]'Static,NonPublic'
    $progress = $service.GetMethod('TryReadProgress',$flags)
    foreach ($us in [long]86400010000,97975820000,360001120000) {
        $parameters = [object[]]@("out_time_us=$us",[double]0)
        if (!$progress.Invoke($null,$parameters) -or [math]::Abs($parameters[1] - $us / 1000000.0) -gt 0.000001) {
            throw "Wrong FFmpeg progress at $us"
        }
    }

    $files = $assembly.GetType('Segra.Backend.Media.ContentService',$true)
    $state = $assembly.GetType('Segra.Backend.Core.Models.AppState',$true)::Instance
    $messages = $assembly.GetType('Segra.Backend.App.MessageService',$true)
    $settingsType = $assembly.GetType('Segra.Backend.Core.Models.Settings',$true)
    $settings = $settingsType::Instance
    $settings.BeginBulkUpdate()
    $root = Join-Path $fixture 'library'
    $cache = Join-Path $fixture 'cache'
    $settingsType.GetField('_contentFolder','Instance,NonPublic').SetValue($settings,$root.Replace('\','/'))
    $settings.CacheFolder = $cache
    if ([IO.Path]::GetFullPath($settings.ContentFolder) -ne $root -or [IO.Path]::GetFullPath($settings.CacheFolder) -ne $cache) { throw 'Fixture escaped' }
    $folder = [IO.Directory]::CreateDirectory((Join-Path $root 'Full Sessions')).FullName
    $path = Join-Path $folder 'example.mp4'
    [IO.File]::Copy($video,$path)
    $session = $assembly.GetType('Segra.Backend.Core.Models.Content+ContentType',$true)::Session
    $id = $files::CreateMetadataFile($path,$session,'Example').GetAwaiter().GetResult()
    if (!$id) { throw 'Long video not indexed' }
    $loader = $assembly.GetType('Segra.Backend.Core.SettingsService',$true)
    $embed = $assembly.GetType('Segra.Backend.Media.EmbeddedMetadataService',$true)
    [void]$loader::LoadContentFromFolderIntoState($false,$false).GetAwaiter().GetResult()
    function Invoke-Bookmark($Parameters, [switch]$Delete) {
        $message = [Text.Json.JsonDocument]::Parse([string]($Parameters | ConvertTo-Json -Compress)).RootElement.Clone()
        if ($Delete) { [void]$files::HandleDeleteBookmark($message).GetAwaiter().GetResult() }
        else { [void]$files::HandleAddBookmark($message).GetAwaiter().GetResult() }
    }
    $index = 0
    foreach ($stamp in '23:59:59.999','24:00:00.000','27:12:55.820','1.03:12:55.820','53:59:59.500') {
        Invoke-Bookmark @{ContentId=$id;Type='Manual';Time=$stamp;Id=(++$index)}
    }
    Invoke-Bookmark @{ContentId=$id;Type='Manual';TimeUs=[long]97975820123;Id=6}
    Invoke-Bookmark @{ContentId=$id;Type='Manual';Time='24:65:00';Id=7}
    [void]$embed::FlushAsync().GetAwaiter().GetResult()
    [void]$loader::LoadContentFromFolderIntoState($false,$false).GetAwaiter().GetResult()
    foreach ($item in $state.Content[0],$embed::ReadAsync($path).GetAwaiter().GetResult()) {
        $marks = @($item.Bookmarks | Sort-Object Id)
        if ($marks.Count -ne 6 -or $marks[1].Time.TotalHours -ne 24 -or $marks[2].Time -ne $marks[3].Time -or
            $marks[4].Time.TotalSeconds -ne 194399.5 -or $marks[5].Time.Ticks -ne 979758201230) {
            throw 'Long bookmark was lost, rounded or wrapped'
        }
    }
    Write-Host 'FFmpeg progress up to 100h and confirmed bookmarks through 53:59:59.500 passed.'

    # Test the player snapshot on the second file of an active session.
    $rec = [Activator]::CreateInstance($assembly.GetType('Segra.Backend.Core.Models.Recording',$true))
    $rec.StartTime = [datetime]::UtcNow.AddHours(-28)
    $rec.FilePath = $path
    $rec.FileName = 'example.mp4'
    $rec.Game = 'Example'
    $next = Join-Path $folder 'split.mp4'
    $rec.AddSplitFile($next,[timespan]::FromHours(27))
    $snap = [Activator]::CreateInstance($assembly.GetType('Segra.Backend.Core.Models.Content',$true))
    $snap.Id = 'live-example'
    $snap.FilePath = $next
    $snap.Duration = [timespan]::FromMinutes(55)
    $snap.RecordingStartedAt = $rec.StartTime.AddHours(27)
    $state.GetType().GetField('_recording','Instance,NonPublic').SetValue($state,$rec)
    $messages.GetProperty('LiveContent').SetValue($null,$snap)
    Invoke-Bookmark @{ContentId=$snap.Id;Type='Manual';TimeUs=2500000;Id=17}
    if ($rec.GetBookmarks().Count -ne 1 -or $rec.GetBookmarks()[0].Time.TotalSeconds -ne 97202.5 -or
        $snap.Bookmarks[0].Time.TotalSeconds -ne 2.5 -or $rec.GetBookmarks()[0].Id -ne 17) { throw 'Wrong live session clock' }
    Invoke-Bookmark @{ContentId=$snap.Id;Id=17} -Delete
    if ($rec.GetBookmarks().Count -or $snap.Bookmarks.Count) { throw 'Live bookmark removal failed' }
    . (Join-Path $PSScriptRoot 'check-live-links.ps1')
    $beforeStale = $rec.GetBookmarks().Count
    Invoke-Bookmark @{ContentId=$snap.Id;Type='Manual';TimeUs=3000000;Id=18}
    if ($rec.GetBookmarks().Count -ne $beforeStale) { throw 'Stale snapshot affected a new part' }
    Write-Host 'Live bookmark creation, split offsets, removal and stale-snapshot rejection passed.'

    $live = $assembly.GetType('Segra.Backend.Media.LiveMp4',$true)
    $patch = $live.GetMethod('PatchDuration',$flags)
    foreach ($offset in 16,20) {
        $header = [byte[]]::new(100)
        $header[3]=3; $header[7]=7; $header[11]=9; $header[15]=11; $header[$offset+4]=13
        $wide = $patch.Invoke($null,@($header,[int]$offset,[uint64]5079040000))
        if ($wide.Length -ne 112 -or $wide[0] -ne 1 -or $wide[3] -ne 3 -or $wide[11] -ne 7 -or
            $wide[19] -ne 9 -or $wide[23] -ne 11 -or $wide[$offset+16] -ne 13 -or
            [Net.IPAddress]::NetworkToHostOrder([BitConverter]::ToInt64($wide,$offset+8)) -ne 5079040000) { throw '64-bit MP4 header conversion failed' }
    }
    # 32 hours of 44.1 kHz AAC with the low 32 bits of the sample count in mdhd.
    function Set-U32([byte[]]$Buffer,[int]$Offset,[long]$Value) {
        [Array]::Copy([BitConverter]::GetBytes([Net.IPAddress]::HostToNetworkOrder([int]$Value)),0,$Buffer,$Offset,4)
    }
    $audio = [byte[]]::new(36)
    $audio[0]=1
    Set-U32 $audio 20 44100
    Set-U32 $audio 28 (115200L * 44100 - 4294967296)
    $stts = [byte[]]::new(16)
    Set-U32 $stts 4 1
    Set-U32 $stts 8 4961250
    Set-U32 $stts 12 1024
    $fix = $embed.GetMethod('ReconcileAudioDuration',$flags)
    $updated = $fix.Invoke($null,@($audio,$stts,[uint32]4961250,[double]115200))
    if ([Net.IPAddress]::NetworkToHostOrder([BitConverter]::ToInt64($updated,24)) -ne 115200L * 44100 -or
        $null -ne $fix.Invoke($null,@($audio,$stts,[uint32]4961249,[double]115200)) -or
        $null -ne $fix.Invoke($null,@($audio,$stts,[uint32]4961250,[double]115203))) { throw 'Audio duration reconciliation failed' }
    Write-Host '64-bit MP4 clocks and exact OBS duration wrap passed.'
    . (Join-Path $PSScriptRoot 'check-playback-clocks.ps1')
    & (Join-Path $PSScriptRoot 'check-large-index.ps1')

    # Peaks cross multiple JSON read buffers, the 65,536-column page boundary
    # and a short final group. The browser only needs the maximum and its bars.
    $waveform = $assembly.GetType('Segra.Backend.Media.WaveformView',$true)
    $render = $waveform.GetMethod('RenderAsync',[Reflection.BindingFlags]'Static,NonPublic')
    $wavePath = [IO.Path]::Combine($fixture,'test.peaks.json')
    $values = '{"version":2,"data":[' + ('-1,2,' * 65535) + '-128,127,-33,1,-1,88,-12,7]}'
    [IO.File]::WriteAllText($wavePath,$values,[Text.UTF8Encoding]::new($true))
    $full = $render.Invoke($null,@($wavePath,[double]1,[int]0,[int]1)).GetAwaiter().GetResult()
    $tail = $render.Invoke($null,@($wavePath,[double]65539,[int]65534,[int]5)).GetAwaiter().GetResult()
    if (($full -join ',') -ne '128,128' -or ($tail -join ',') -ne '128,2,128,33,88,12') {
        throw 'Waveform levels or the last zoomed window changed.'
    }
    [IO.File]::WriteAllText($wavePath,'{"data":[-7,1,-3,19]}')
    $fresh = $render.Invoke($null,@($wavePath,[double]2,[int]0,[int]2)).GetAwaiter().GetResult()
    if (($fresh -join ',') -ne '19,7,19') { throw 'Stale waveform cache after replacement.' }
    Write-Output 'Scoped waveform data, page boundaries, zoom and replacement passed.'
} finally {
    [Environment]::CurrentDirectory = $previous
    if ([IO.Path]::GetDirectoryName($fixture) -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -and
        [IO.Path]::GetFileName($fixture).StartsWith('rembobine-long-session-')) {
        Remove-Item -LiteralPath $fixture -Recurse -Force
    }
}
