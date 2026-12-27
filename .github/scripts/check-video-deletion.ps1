# Isolated video fixtures from test-media-safety. No action targets the live profile.
$access = Get-BackendType 'Media.VideoAccess'
$trash = Get-BackendType 'Media.MediaTrash'
$respond = $retryType.GetMethod('Respond',$flags)
function Get-RemovalOffer($video) {
    $entries = @($offers.Values | ForEach-Object { $infoProperty.GetValue($_) } | Where-Object Id -eq $video.Id)
    if ($entries.Count -ne 1 -or !$entries[0].CanRetry) { throw 'Expected a single, verifiable removal offer' }
    return $entries[0]
}
function Reserve-Video($video, [string]$reason) {
    $lease = $access.GetMethod('TryRead',$flags).Invoke($null,@($reason,[string[]]@($video.Path)))
    if (!$lease) { throw 'Could not reserve synthetic input' }
    return $lease
}
function Request-Removal($video) {
    [void]$messages::HandleDeleteContent((ConvertTo-Message @{Id=$video.Id;DeleteMode='Rembobine';TrashDays=7})).GetAwaiter().GetResult()
    if (![IO.File]::Exists($video.Path)) { throw 'A busy source was removed without permission' }
    return Get-RemovalOffer $video
}
function Wait-Removal($work) {
    [void]$work.WaitAsync([TimeSpan]::FromSeconds(15)).GetAwaiter().GetResult()
}

$mode = $settings.ManualDeleteMode
$days = $settings.TrashRetentionDays
$encoder = $settings.ClipEncoder
$preset = $settings.ClipPreset
try {
    $settings.ManualDeleteMode = 'Rembobine'
    $settings.TrashRetentionDays = 7
    $video = New-TestVideo 'retry'
    $before = (Get-FileHash -LiteralPath $video.Path).Hash
    $first = Reserve-Video $video 'FFmpeg · exporting a clip'
    $second = Reserve-Video $video 'FFmpeg · merging videos'
    try {
        $offer = Request-Removal $video
        if ($offer.Tasks.Count -ne 2 -or $offer.Tasks -notcontains 'FFmpeg · exporting a clip' -or
            $offer.Tasks -notcontains 'FFmpeg · merging videos' -or $offer.Mode -ne 'Rembobine' -or $offer.Days -ne 7) {
            throw 'Lost a blocking task or the deletion policy'
        }
        $work = $respond.Invoke($null,@($offer.Token,$false))
        $first.Dispose()
        [Threading.Thread]::Sleep(150)
        if ($work.IsCompleted -or ![IO.File]::Exists($video.Path)) { throw 'Did not wait for all readers' }
    } finally { $first.Dispose(); $second.Dispose() }
    Wait-Removal $work
    $entries = $trash.GetMethod('List',$flags).Invoke($null,@()).Items
    if ([IO.File]::Exists($video.Path) -or $entries.Count -ne 1 -or ($entries[0].ExpiresUtc-$entries[0].DeletedUtc).TotalDays -ne 7) {
        throw 'Retry did not move exactly one video to the requested Trash'
    }
    [void]$trash.GetMethod('RestoreAsync',$flags).Invoke($null,@($entries[0].Id)).GetAwaiter().GetResult()
    Wait-Removal ($respond.Invoke($null,@($offer.Token,$false)))
    if ((Get-FileHash -LiteralPath $video.Path).Hash -ne $before) { throw 'Restore or single-use retry failed' }

    foreach ($case in 'declined','cancelled','disconnect','new-policy','protected','replacement','identical-copy','external') {
        $test = New-TestVideo "retry-$case"
        $lease = if ($case -eq 'external') { [IO.File]::Open($test.Path,'Open','Read','Read') }
            else { Reserve-Video $test 'FFmpeg · compressing video' }
        $work = $null
        try {
            $offer = Request-Removal $test
            if ($case -eq 'external' -and $offer.Tasks -notcontains 'File locked by another process') {
                throw 'An external handle was incorrectly attributed to FFmpeg'
            }
            if ($case -ne 'declined') { $work = $respond.Invoke($null,@($offer.Token,$false)) }
            switch ($case) {
                'declined' { Wait-Removal ($respond.Invoke($null,@($offer.Token,$true))) }
                'cancelled' { Wait-Removal ($respond.Invoke($null,@($offer.Token,$true))) }
                'disconnect' { [void]$retryType.GetMethod('Clear',$flags).Invoke($null,@()) }
                'new-policy' { $settings.ManualDeleteMode = 'Permanent' }
                'protected' {
                    $sidecar = Get-Content -LiteralPath $test.Metadata -Raw | ConvertFrom-Json -AsHashtable -DateKind String
                    $sidecar.ProtectFromCleanup = $true
                    [IO.File]::WriteAllText($test.Metadata,($sidecar | ConvertTo-Json -Depth 20 -Compress))
                }
                'replacement' {
                    # Same encoded samples, new container. Media identity alone cannot distinguish this edit.
                    [IO.File]::Copy($sample,$test.Path,$true)
                }
                'identical-copy' {
                    $copy = Join-Path $fixture 'new-file.mp4'
                    $oldWrite = [IO.File]::GetLastWriteTimeUtc($test.Path)
                    [IO.File]::Copy($test.Path,$copy)
                    [IO.File]::SetLastWriteTimeUtc($copy,$oldWrite)
                    [IO.File]::Move($copy,$test.Path,$true)
                }
                'external' {
                    [Threading.Thread]::Sleep(200)
                    if ($work.IsCompleted) { throw 'Removal did not wait for the other process' }
                }
            }
            $hash = (Get-FileHash -LiteralPath $test.Path).Hash
        } finally { $lease.Dispose() }
        if ($work) { Wait-Removal $work }
        $settings.ManualDeleteMode = 'Rembobine'
        if ($case -eq 'external') {
            $entries = $trash.GetMethod('List',$flags).Invoke($null,@()).Items
            if ([IO.File]::Exists($test.Path) -or $entries.Count -ne 1) { throw 'External lock release did not resume removal' }
            [void]$trash.GetMethod('RestoreAsync',$flags).Invoke($null,@($entries[0].Id)).GetAwaiter().GetResult()
        }
        if (![IO.File]::Exists($test.Path) -or (Get-FileHash -LiteralPath $test.Path).Hash -ne $hash -or
            ![IO.File]::Exists($test.Metadata) -or $offers.Count) {
            throw "Unexpected removal or stale ticket after $case"
        }
    }
    Write-Output 'Named readers, opt-in, cancellation, disconnect, replacement, protection, policy, OS lock and seven-day Trash restore passed.'

    # Hold the metadata lock just long enough to make the real FFmpeg
    # export race deterministic, then verify both the new clip and its source.
    $source = New-TestVideo 'queued-export'
    $sourceHash = (Get-FileHash -LiteralPath $source.Path).Hash
    [void]$skip.Add('ClipProgress')
    $settings.ClipEncoder = 'cpu'
    $settings.ClipPreset = 'ultrafast'
    $existing = @($state.Content.Id)
    $export = @{ Method='CreateClip'; Parameters=@{ Segments=@(@{
        id=37; contentId=$source.Id; startTime=0.25; endTime=2.25
    }); OutputMode='combined'; ForcePrecise=$true } } | ConvertTo-Json -Depth 6 -Compress
    $gate.Wait()
    try {
        [void]$messages::HandleMessage($export).GetAwaiter().GetResult()
        $offer = Request-Removal $source
        if ($offer.Tasks -notcontains 'FFmpeg · exporting a clip') { throw 'Real clip reservation was not attributed' }
        $work = $respond.Invoke($null,@($offer.Token,$false))
        if ($work.IsCompleted -or ![IO.File]::Exists($source.Path)) { throw 'Removal raced ahead of clip publication' }
    } finally { [void]$gate.Release() }
    [void]$work.WaitAsync([TimeSpan]::FromSeconds(60)).GetAwaiter().GetResult()
    $clips = @($state.Content | Where-Object { $_.Id -notin $existing -and $_.Type -eq 'Clip' })
    $snapshot = $trash.GetMethod('List',$flags).Invoke($null,@())
    $trashEntries = $snapshot.Items
    if ($clips.Count -ne 1 -or $trashEntries.Count -ne 1 -or [IO.File]::Exists($source.Path) -or
        ![IO.File]::Exists($clips[0].FilePath) -or [math]::Abs($clips[0].Duration.TotalSeconds-2) -gt 0.1) {
        throw "Expected one intact clip and only the source in Trash. Found $($clips.Count) clip, $($trashEntries.Count) in Trash."
    }
    # Undo can immediately resume the pending chapter write. Check the original bytes before it runs.
    $stored = Join-Path $snapshot.Folder $trashEntries[0].Id.ToString('N') 'media.bin'
    if ((Get-FileHash -LiteralPath $stored).Hash -ne $sourceHash) { throw 'Trash received different source data' }
    & $ffmpeg -nostdin -loglevel error -xerror -i $clips[0].FilePath -f null -
    if ($LASTEXITCODE) { throw 'The exported clip is not decodable after source removal' }
    $undo = ConvertTo-Message @{RequestId='fixture';Action='undo';Folder=$settings.ContentFolder;Ids=@($trashEntries[0].Id)}
    [void]$trash.GetMethod('HandleAsync',$flags).Invoke($null,@($undo)).GetAwaiter().GetResult()
    $restored = $state.Content | Where-Object Id -eq $source.Id
    if (!$restored -or $restored.GetBookmarks().MediaId -notcontains $clips[0].Id) { throw 'Restored source lost its clip link' }
    $embed = Get-BackendType 'Media.EmbeddedMetadataService'
    [void]$embed::FlushAsync($source.Id).GetAwaiter().GetResult()
    $saved = $embed::ReadAsync($source.Path).GetAwaiter().GetResult()
    if (!$saved -or $saved.Bookmarks.MediaId -notcontains $clips[0].Id) { throw 'Missing embedded clip link after Undo' }
    Write-Output 'Real FFmpeg export during deletion, independent clip decode and restored source link passed.'
} finally {
    [void]$retryType.GetMethod('Clear',$flags).Invoke($null,@())
    $settings.ManualDeleteMode = $mode
    $settings.TrashRetentionDays = $days
    $settings.ClipEncoder = $encoder
    $settings.ClipPreset = $preset
}
