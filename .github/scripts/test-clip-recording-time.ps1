#Requires -Version 7.6
# Usage: pwsh -NoProfile -File .github/scripts/test-clip-recording-time.ps1 <published Windows app DLL>
param([Parameter(Mandatory)][string]$AssemblyPath)

$ErrorActionPreference = 'Stop'
$assembly = [Reflection.Assembly]::LoadFrom((Resolve-Path -LiteralPath $AssemblyPath).Path)
$settingsType = $assembly.GetType('Segra.Backend.Core.Models.Settings', $true)
$settings = $settingsType::Instance
$state = $assembly.GetType('Segra.Backend.Core.Models.AppState', $true)::Instance
$messageType = $assembly.GetType('Segra.Backend.App.MessageService', $true)
$createClip = $messageType.GetMethod('HandleCreateClip', [Reflection.BindingFlags]'Static,NonPublic')
$loader = $assembly.GetType('Segra.Backend.Core.SettingsService', $true)
$embeddedMetadata = $assembly.GetType('Segra.Backend.Media.EmbeddedMetadataService', $true)
$ffmpeg = (Get-Command ffmpeg -CommandType Application | Select-Object -First 1).Source
$originalDirectory = [Environment]::CurrentDirectory
$tempParent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([IO.Path]::DirectorySeparatorChar)
$fixture = [IO.Directory]::CreateTempSubdirectory('segrabi-clip-time-').FullName
$library = Join-Path $fixture 'library'
$cache = Join-Path $fixture 'cache'
$sample = Join-Path $fixture 'sample.mp4'

function New-Source($type, $name, [datetime]$created, $extra) {
    $folder = if ($type -eq 'Buffer') { 'Replay Buffers' } else { 'Full Sessions' }
    $videoDir = [IO.Directory]::CreateDirectory((Join-Path $library $folder)).FullName
    $metadataDir = [IO.Directory]::CreateDirectory((Join-Path $cache 'metadata' $folder)).FullName
    $filePath = Join-Path $videoDir "$name.mp4"
    [IO.File]::Copy($sample, $filePath)
    $id = [guid]::NewGuid().ToString('N')
    @{
        Id = $id; Type = $type; FileName = $name; FilePath = $filePath; Game = 'Fixture'
        CreatedAt = $created; Duration = '00:00:06'
    } + $extra | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $metadataDir "$id.json")
    return $id
}

function Invoke-Export($segments, $mode = 'combined', [int]$expected = 0, [bool]$precise = $false) {
    $previous = @($state.Content.Id)
    $document = [Text.Json.JsonDocument]::Parse((@{ Segments = @($segments); OutputMode = $mode; ForcePrecise = $precise } | ConvertTo-Json -Depth 4))
    try {
        [void]$createClip.Invoke($null, @($document.RootElement)).WaitAsync([timespan]::FromSeconds(90)).GetAwaiter().GetResult()
    } finally { $document.Dispose() }
    $clips = @($state.Content | Where-Object { $_.Type -eq 'Clip' -and $_.Id -notin $previous })
    $expectedCount = if ($expected) { $expected } elseif ($mode -eq 'separate') { @($segments).Count } else { 1 }
    if ($clips.Count -ne $expectedCount) { throw "Expected $expectedCount new clips, found $($clips.Count)" }
    return $clips
}

function Assert-FileDates($clip, [datetime]$expected) {
    $file = Get-Item -LiteralPath $clip.FilePath
    if ($file.CreationTimeUtc -ne $expected.ToUniversalTime() -or $file.LastWriteTimeUtc -ne $expected.ToUniversalTime()) {
        throw "Unexpected filesystem dates on $($file.Name): created $($file.CreationTimeUtc.ToString('o')), modified $($file.LastWriteTimeUtc.ToString('o')), expected $($expected.ToUniversalTime().ToString('o'))"
    }
}

function Assert-Events($clip, [string[]]$expected) {
    $metadata = $embeddedMetadata::ReadAsync($clip.FilePath).GetAwaiter().GetResult()
    foreach ($media in $clip, $metadata) {
        $events = @($media.Bookmarks | Where-Object { $_.Type -in 'Manual','Kill','Goal' } | Sort-Object Time |
            ForEach-Object { '{0}@{1}' -f $_.Type, $_.Time.TotalSeconds.ToString('0.#######', [cultureinfo]::InvariantCulture) })
        if (($events -join ',') -ne ($expected -join ',')) {
            throw "Unexpected events in $($clip.FileName): $events (expected $expected)"
        }
    }
}

function Assert-DatedClip($clip, [datetime]$expected, $suffix = '') {
    $fileName = $expected.ToString('yyyy-MM-dd_HH-mm-ss') + $suffix + '.mp4'
    if ($clip.CreatedAt -ne $expected -or $clip.ExportedAt -lt $testStart -or
        [IO.Path]::GetFileName($clip.FilePath) -ne $fileName -or !(Test-Path -LiteralPath $clip.FilePath)) {
        throw "Expected $fileName dated $expected with a fresh export date, got $($clip.FilePath) / $($clip.CreatedAt) / $($clip.ExportedAt)"
    }
    $embedded = $embeddedMetadata::ReadAsync($clip.FilePath).GetAwaiter().GetResult()
    if ($embedded.CreatedAt -ne $expected -or $embedded.ExportedAt -ne $clip.ExportedAt) {
        throw "MP4 metadata did not preserve both dates in $fileName"
    }
    Assert-FileDates $clip $expected
}

try {
    # Use private fixture roots before starting any service; the public ContentFolder setter saves the profile.
    $settings._isBulkUpdating = $true
    $settingsType.GetField('_contentFolder', 'Instance,NonPublic').SetValue($settings, $library.Replace('\', '/'))
    $settings.CacheFolder = $cache
    $settings.ClipEncoder = 'cpu'
    $settings.ClipPreset = 'ultrafast'
    [Environment]::CurrentDirectory = [IO.Path]::GetDirectoryName($ffmpeg)
    # This headless process has no UI to receive export progress.
    [void]$messageType.GetField('ResentOnConnect', 'Static,NonPublic').GetValue($null).Add('ClipProgress')
    # Eight vertical bars encode the source frame number so it survives re-encoding.
    $numberedFrames = "nullsrc=s=64x64:r=60,geq=lum='16+210*mod(floor(N/pow(2,floor(X/8))),2)':cb=128:cr=128"
    & $ffmpeg -nostdin -hide_banner -loglevel error -f lavfi -i $numberedFrames -f lavfi -i 'anullsrc=r=48000:cl=stereo' -t 6 -c:v libx264 -c:a aac $sample
    if ($LASTEXITCODE -ne 0) { throw 'Could not create sample MP4' }

    $sessionStart = [datetime]::new(2025, 4, 4, 23, 59, 57, [DateTimeKind]::Local)
    $replayEnd = [datetime]::new(2025, 4, 3, 18, 0, 6, [DateTimeKind]::Local)
    $sessionId = New-Source 'Session' 'Renamed session' $sessionStart.AddSeconds(7) @{
        RecordingStartedAt = $sessionStart.ToUniversalTime()
        Bookmarks = @(@{Type='Kill';Time='00:00:03.125'}, @{Type='Kill';Time='00:00:04.500'}, @{Type='Kill';Time='00:00:05'})
    }
    $bufferId = New-Source 'Buffer' '2025-04-03_18-00-06' $replayEnd.AddSeconds(1) @{
        Bookmarks = @(@{Type='Goal';Time='00:00:01.750'})
    }
    $importId = New-Source 'Session' 'Unknown capture time' $sessionStart @{ IsImported = $true }
    $changedId = New-Source 'Session' 'Changed recording' $sessionStart @{ IsImported = $true }
    $changedPath = Join-Path $library 'Full Sessions/Changed recording.mp4'
    & $ffmpeg -nostdin -loglevel error -y -f lavfi -i 'testsrc2=s=128x72:r=30:d=12' -f lavfi -i 'sine=d=12' -c:v libx264 -preset ultrafast -threads:v 1 -c:a aac $changedPath
    if ($LASTEXITCODE) {throw 'Failed to prepare a shortened video'}
    [void]$loader::LoadContentFromFolderIntoState($false, $false).GetAwaiter().GetResult()
    $short = $state.Content | Where-Object Id -eq $changedId
    $short.Duration = [TimeSpan]::FromHours(54) # Deliberately stale catalog, 12 s on disk.
    $digest = (Get-FileHash -LiteralPath $changedPath).Hash
    foreach ($stale in @(
        @{startTime=16.250;endTime=21.045},
        @{startTime=97975.82;endTime=98005.82},
        @{startTime=11;endTime=13},
        @{startTime=12;endTime=12.01},
        @{startTime=1;endTime=3;sourceDuration=47.945}
    )) {
        $stale += @{id=10;contentId=$changedId}
        $request = [Text.Json.JsonDocument]::Parse((@{Segments=@($stale);ForcePrecise=$true} | ConvertTo-Json -Depth 5))
        try {
            $ok = $createClip.Invoke($null,@($request.RootElement)).WaitAsync([TimeSpan]::FromSeconds(10)).GetAwaiter().GetResult()
            if ($ok -or (Get-ChildItem -LiteralPath $library -Filter '*.partial' -Recurse -File) -or
                @($state.Content | Where-Object Type -eq 'Clip').Count) { throw 'Accepted an obsolete segment' }
        } finally { $request.Dispose() }
    }
    $short.Duration = [TimeSpan]::FromSeconds(12)
    $valid = Invoke-Export @{id=11;contentId=$changedId;startTime=1;endTime=3;sourceDuration=12} -precise $true
    $support = $assembly.GetType('Segra.Backend.Media.PendingVideo',$true)
    $tracks = $support.GetMethod('AudioTracks',[Reflection.BindingFlags]'Static,NonPublic').Invoke($null,@([string]$valid.FilePath)).GetAwaiter().GetResult()
    if ($tracks -ne 1 -or (Get-FileHash -LiteralPath $changedPath).Hash -ne $digest) {throw 'Valid clip lost audio or changed its source'}
    Write-Output 'Refused obsolete 47.945 s and 54 h ranges against 12 s on disk. A valid range kept its audio.'
    # Hold a writable handle like OBS, then append beyond the player's view. The
    # viewer may release its large index before a queued clip begins exporting.
    $source = Join-Path $fixture 'growing.mp4'
    & $ffmpeg -nostdin -loglevel error -i $sample -c copy -movflags +empty_moov+frag_keyframe+default_base_moof -frag_duration 1000000 $source
    if ($LASTEXITCODE) {throw 'Cannot generate fragmented MP4'}
    $liveType = $assembly.GetType('Segra.Backend.Media.LiveMp4',$true)
    $snapshot = [Activator]::CreateInstance($assembly.GetType('Segra.Backend.Core.Models.Content',$true))
    $snapshot.Type = 'Session'
    $snapshot.Id = 'live-' + [guid]::NewGuid().ToString()
    $snapshot.FileName = 'growing'
    $snapshot.FilePath = $source
    $snapshot.Game = 'Fixture'
    $snapshot.CreatedAt = $sessionStart
    $snapshot.RecordingStartedAt = $sessionStart
    $instance = [Reflection.BindingFlags]'NonPublic,Instance'
    $handle = [IO.File]::Open($source,'Open','ReadWrite','ReadWrite,Delete')
    try {
        $index = $liveType::TryBuild($source)
        if (!$index -or $index.Duration.TotalSeconds -lt 4) {throw 'Missing complete fragments'}
        $snapshot.Duration = $index.Duration
        $info = $liveType.GetProperty('Export',$instance).GetValue($index)
        $snapshot.GetType().GetProperty('SnapshotSource',$instance).SetValue($snapshot,$info)
        $messageType.GetProperty('LiveContent').SetValue($null,$snapshot)
        $liveType::Current = $null
        $handle.Position = $handle.Length
        $handle.Write([byte[]]@(0,0,0,8,102,114,101,101),0,8)
        $handle.Flush()
        $part = @{id=12;contentId=$snapshot.Id;startTime=1;endTime=3;sourceDuration=$null}
        $fromLive = Invoke-Export $part -precise $true
        $trackCount = $support.GetMethod('AudioTracks',[Reflection.BindingFlags]'Static,NonPublic').Invoke($null,@([string]$fromLive.FilePath)).GetAwaiter().GetResult()
        if ($trackCount -ne 1 -or [math]::Abs($fromLive.Duration.TotalSeconds-2) -gt 0.1) {throw 'Incomplete live clip'}
        $count = @($state.Content | Where-Object Type -eq 'Clip').Count
        foreach ($change in 'outside','mutated','shortened') {
            if ($change -eq 'outside') {
                $part.endTime = $snapshot.Duration.TotalSeconds + 1
            } elseif ($change -eq 'mutated') {
                $part.endTime = 3
                $handle.Position = $index.DataStart + 24
                $value = $handle.ReadByte()
                $handle.Position--
                $handle.WriteByte($value -bxor 1)
                $handle.Flush()
            } else {
                $handle.SetLength($index.DataStart + $index.DataLength - 500)
            }
            $request = [Text.Json.JsonDocument]::Parse((@{Segments=@($part);ForcePrecise=$true} | ConvertTo-Json -Depth 5))
            try {
                if ($createClip.Invoke($null,@($request.RootElement)).WaitAsync([TimeSpan]::FromSeconds(10)).GetAwaiter().GetResult() -or
                    @($state.Content | Where-Object Type -eq 'Clip').Count -ne $count) {throw "Accepted an invalid live export ($change)"}
            } finally { $request.Dispose() }
        }
    } finally {
        $messageType.GetProperty('LiveContent').SetValue($null,$null)
        $handle.Dispose()
    }
    Write-Output 'Live clip retained audio while a writable Hybrid MP4 grew. Expired bounds, changed fragments and truncation were rejected.'
    $session = @{ id = 1; contentId = $sessionId; startTime = 3; endTime = 5 }
    $replay = @{ id = 2; contentId = $bufferId; startTime = 1; endTime = 3 }
    $testStart = [datetime]::Now.AddSeconds(-1)

    if ($settings.ClipUseRecordingEndTime) { throw 'Source dating must default to off' }
    $defaultClip = Invoke-Export $session
    if ($defaultClip.CreatedAt -lt $testStart -or $null -ne $defaultClip.ExportedAt) { throw 'Unexpected default clip date' }
    $file = Get-Item -LiteralPath $defaultClip.FilePath
    if ($file.CreationTime -lt $testStart -or $file.LastWriteTime -lt $testStart) { throw 'Default clip has an old file date' }

    $settings.ClipUseRecordingEndTime = $true
    $separate = @(Invoke-Export @($session, $replay) 'separate')
    Assert-DatedClip ($separate | Where-Object FileName -like '*_segment-001') $sessionStart.AddSeconds(5) '_segment-001'
    Assert-DatedClip ($separate | Where-Object FileName -like '*_segment-002') $replayEnd.AddSeconds(-3) '_segment-002'
    # The edit ends on the earlier recording. Its last segment determines the date.
    $combined = Invoke-Export @($session, $replay)
    Assert-DatedClip $combined $replayEnd.AddSeconds(-3)
    Assert-Events ($separate | Where-Object FileName -like '*_segment-001') @('Kill@0.125','Kill@1.5')
    Assert-Events ($separate | Where-Object FileName -like '*_segment-002') @('Goal@0.75')
    Assert-Events $combined @('Kill@0.125','Kill@1.5','Goal@2.75')
    $combined.Title = 'Edited after exporting'
    [void]$embeddedMetadata::EmbedAsync($combined).GetAwaiter().GetResult()
    if ($embeddedMetadata::ReadAsync($combined.FilePath).GetAwaiter().GetResult().Title -ne $combined.Title) {
        throw 'The test edit did not update the embedded title'
    }
    Assert-FileDates $combined $replayEnd.AddSeconds(-3)
    $unknown = Invoke-Export @{ id = 3; contentId = $importId; startTime = 1; endTime = 2 }
    if ($unknown.CreatedAt -lt $testStart -or $null -ne $unknown.ExportedAt) { throw 'Unknown source did not fall back to export time' }
    $reclip = Invoke-Export @{ id = 4; contentId = $combined.Id; startTime = 1.25; endTime = 3.2 }
    Assert-Events $reclip @('Kill@0.25','Goal@1.5')

    # Finish the scheduled edits before injecting a legacy profile or taking hashes.
    [void]$embeddedMetadata::FlushAsync().GetAwaiter().GetResult()
    # Simulate old exports: keep the parent-child provenance and a bookmark added by the player.
    $metadataFolder = $assembly.GetType('Segra.Backend.Shared.FolderNames', $true)
    foreach ($item in $state.Content) {
        $path = $metadataFolder::GetMetadataFilePath($item.Type, $item.Id)
        $record = Get-Content -Raw -LiteralPath $path | ConvertFrom-Json -AsHashtable
        if ($item.Id -eq $combined.Id -or $item.Id -eq $reclip.Id) {
            $record.Bookmarks = @($record.Bookmarks | Where-Object Type -eq 'ClipSaved')
        }
        if ($item.Id -ne $combined.Id) {
            $record.Bookmarks = @($record.Bookmarks | Where-Object { $_ -and $_.MediaId -ne $reclip.Id })
        }
        if ($item.Id -eq $reclip.Id) { $record.Bookmarks += @{Id=123;Type='Manual';Time='00:00:00.500'} }
        $record | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $path
    }
    $migration = $assembly.GetType('Segra.Backend.App.MigrationService', $true).GetMethod(
        'Apply_0025_RestoreClipEvents', [Reflection.BindingFlags]'Static,NonPublic')
    $legacyCreated = $sessionStart.ToUniversalTime()
    $legacyModified = $legacyCreated.AddDays(3)
    [IO.File]::SetCreationTimeUtc($reclip.FilePath, $legacyCreated)
    [IO.File]::SetLastWriteTimeUtc($reclip.FilePath, $legacyModified)
    foreach ($pass in 1..2) {
        $migration.Invoke($null,@())
        [void]$loader::LoadContentFromFolderIntoState($false, $false).GetAwaiter().GetResult()
        $restored = $state.Content | Where-Object Id -eq $reclip.Id
        Assert-Events $restored @('Kill@0.25','Manual@0.5','Goal@1.5')
        if (($restored.Bookmarks | Where-Object Type -eq 'Manual').Id -ne 123) { throw 'Lost custom bookmark identity' }
        if ([IO.File]::GetCreationTimeUtc($reclip.FilePath) -ne $legacyCreated -or
            [IO.File]::GetLastWriteTimeUtc($reclip.FilePath) -ne $legacyModified) { throw 'Legacy MP4 dates changed' }
    }
    Write-Output 'Clip bookmark projection passed for separate, combined, reclip, embedded MP4 and idempotent legacy recovery.'
    Write-Output 'Clip dates passed for default exports, separate and combined exports, midnight, a legacy replay and unknown capture time.'

    $highlightService = $assembly.GetType('Segra.Backend.Media.HighlightService', $true)
    $sourceBefore = ($state.Content | Where-Object Id -eq $sessionId).GetBookmarks() | ConvertTo-Json -Depth 8
    [void]$highlightService::CreateHighlightFromBookmarks($sessionId, $null).GetAwaiter().GetResult()
    $highlight = $state.Content | Where-Object Type -eq 'Highlight' | Select-Object -First 1
    $sourceAfter = ($state.Content | Where-Object Id -eq $sessionId).GetBookmarks() | ConvertTo-Json -Depth 8
    if (!$highlight -or $sourceAfter -ne $sourceBefore) { throw 'Creating a highlight changed source bookmarks or failed' }
    $range = $highlight.SourceExcerpts | Select-Object -First 1
    $embedded = $embeddedMetadata::ReadAsync($highlight.FilePath).GetAwaiter().GetResult()
    if ($range.SourceId -ne $sessionId -or $embedded.SourceExcerpts[0] -ne $range) { throw 'Lost highlight source range' }
    $fromHighlight = Invoke-Export @{ id = 5; contentId = $highlight.Id; startTime = $range.Offset + 0.25; endTime = $range.Offset + 0.75 }
    $link = ($state.Content | Where-Object Id -eq $sessionId).GetBookmarks() | Where-Object MediaId -eq $fromHighlight.Id
    if (@($link).Count -ne 1 -or $link.ClipStart.TotalSeconds -ne $range.Start + 0.25 -or $link.Time.TotalSeconds -ne $range.Start + 0.75) {
        throw 'Clip made from a highlight did not project its range to the source session'
    }
    Write-Output 'Highlight export, embedded source range and clipping a highlight passed without a highlight bookmark.'

    $raw = Join-Path $fixture 'numbered-frames.gray'
    foreach ($fps in 0, 30, 60) {
        $settings.ClipFps = $fps
        $cuts = @(
            @{ id = 6; contentId = $sessionId; startTime = 1.605; endTime = 2.805 },
            @{ id = 7; contentId = $sessionId; startTime = 0.25; endTime = 1.45 },
            # At this microsecond the WebView presents frame 64 (PTS 1.066667).
            @{ id = 8; contentId = $sessionId; startTime = 1.066666; endTime = 2.266666; firstFrameTime = 1.066667; lastFrameTime = 2.25 }
        )
        $settings.ClipStreamCopy = $true
        $montage = Invoke-Export $cuts -precise $true
        if (!$settings.ClipStreamCopy) { throw 'A one-off precise clip changed the Quick Cut setting' }
        & $ffmpeg -v error -y -i $montage.FilePath -an -vf 'scale=8:1:flags=area,format=gray' -enc_time_base:v demux -fps_mode passthrough -f rawvideo $raw
        if ($LASTEXITCODE -ne 0) { throw 'Could not decode the exported frame numbers' }
        $pixels = [IO.File]::ReadAllBytes($raw)
        $numbers = for ($offset = 0; $offset -lt $pixels.Length; $offset += 8) {
            $number = 0
            for ($bit = 0; $bit -lt 8; $bit++) {
                if ($pixels[$offset + $bit] -gt 128) { $number += 1 -shl $bit }
            }
            $number
        }
        $join = [array]::IndexOf($numbers, 15)
        $alignedLength = if ($fps -eq 30) { 36 } else { 72 }
        $nextJoin = $join + $alignedLength
        if ($numbers[0] -ne 96 -or $join -lt 1 -or $numbers[$join - 1] -ne 168 -or
            $numbers[$nextJoin - 1] -ne 86 -or $numbers[$nextJoin] -ne 64 -or $numbers[-1] -ne 135) {
            throw "Wrong segment boundary frames at export FPS $fps. Found $numbers"
        }
    }
    # Complete the first segment, then fail publication of the second one because
    # a file already occupies its game folder. Keep the first clip and its link.
    $settings.GameSubfolders = $true
    $settings.ClipStreamCopy = $true
    $sourceA = ($state.Content | Where-Object Id -eq $sessionId)
    $sourceB = ($state.Content | Where-Object Id -eq $bufferId)
    $sourceB.Game = 'Blocked'
    $blocked = Join-Path $library 'Clips' 'Blocked'
    [IO.File]::WriteAllText($blocked, 'unrelated')
    [void]$embeddedMetadata::FlushAsync().GetAwaiter().GetResult()
    $savedBefore = (Get-FileHash -LiteralPath $sourceB.FilePath).Hash
    $neighbor = $metadataFolder::GetMetadataFilePath($sourceB.Type,$sourceB.Id)
    $neighborBefore = (Get-FileHash -LiteralPath $neighbor).Hash
    $earlier = Invoke-Export @($session, $replay) 'separate' 1
    [void]$embeddedMetadata::FlushAsync().GetAwaiter().GetResult()
    $links = @($state.Content | Where-Object Id -eq $sessionId | ForEach-Object {$_.GetBookmarks()} | Where-Object MediaId -eq $earlier.Id)
    if (![IO.File]::Exists($earlier.FilePath) -or $links.Count -ne 1 -or [IO.File]::ReadAllText($blocked) -ne 'unrelated' -or
        (Get-ChildItem -LiteralPath $library -Filter '*.partial' -Recurse -Force)) { throw 'Partial export lost its completed clip or link' }
    # The source MP4 can legitimately acquire a linked chapter during export.
    if (!(Test-Path -LiteralPath $sourceA.FilePath) -or (Get-FileHash -LiteralPath $neighbor).Hash -ne $neighborBefore -or
        (Get-FileHash -LiteralPath $sourceB.FilePath).Hash -ne $savedBefore) {
        throw 'A failed segment changed the unrelated source'
    }
    Write-Output 'A later publication failure kept the completed clip, its bookmark and neighboring files.'
    Write-Output 'Both visible edge frames survived aligned and sub-frame cuts, including the montage join, at original, 30 and 60 fps.'
} finally {
    $work = $assembly.GetType('Segra.Backend.Shared.BackgroundWork', $true)
    $until = [datetime]::UtcNow.AddSeconds(12)
    while ($work::IsBusy -and [datetime]::UtcNow -lt $until) { [Threading.Thread]::Sleep(50) }
    if ($work::IsBusy) { throw 'Clip caches did not drain' }
    [Environment]::CurrentDirectory = $originalDirectory
    $resolved = (Resolve-Path -LiteralPath $fixture).Path
    if ([IO.Path]::GetDirectoryName($resolved) -eq $tempParent -and [IO.Path]::GetFileName($resolved).StartsWith('segrabi-clip-time-')) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
