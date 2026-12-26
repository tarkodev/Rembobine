# Run in the isolated 28-hour session, with file two starting at hour 27.
$instanceFlags = [Reflection.BindingFlags]'Instance,NonPublic'
if ([IO.Path]::GetFullPath($settings.ContentFolder) -ne $root -or [IO.Path]::GetFullPath($settings.CacheFolder) -ne $cache) { throw 'Fixture escaped' }
$settings.CopyScreenshotsToClipboard = $false
$settings.SoundEffectsVolume = 0
$settings.ClipUseRecordingEndTime = $true
$shots = $assembly.GetType('Segra.Backend.Media.ScreenshotService',$true)
$png = Join-Path $fixture 'player-frame.png'
& $ffmpeg -nostdin -loglevel error -i $thumbnail -frames:v 1 -c:v png $png
if ($LASTEXITCODE) { throw 'Could not create synthetic frame' }
$frame = [IO.File]::OpenRead($png)
try {
    $mark = $shots.GetMethod('SavePlayerFrameAsync',$flags).Invoke($null,@($frame,$frame.Length,'Example',
        [Threading.CancellationToken]::None,[string]$snap.Id,4.0,[string]$snap.FilePath)).GetAwaiter().GetResult()
} finally { $frame.Dispose() }
$photo = $rec.GetBookmarks() | Where-Object MediaId -eq $mark.MediaId
if (!$mark.MediaId -or $mark.Time.TotalSeconds -ne 4 -or $photo.Time.TotalSeconds -ne 97204 -or
    $photo.Id -ne $mark.Id -or $snap.Bookmarks.Count -ne 1) { throw 'Player screenshot used the wrong file clock' }

# The replay starts on file one and ends on file two, one second after the request.
$pointType = $assembly.GetType('Segra.Backend.Core.Models.BookmarkType',$true)
$begin = $rec.GetType().GetMethod('BeginLinkedBookmark',$instanceFlags,$null,[type[]]@($pointType,[DateTime]),$null)
$replay = $begin.Invoke($rec,@($pointType::ReplaySaved,$rec.StartTime.AddSeconds(97204)))
$replay.GetType().GetMethod('CompleteReplay',$instanceFlags).Invoke($replay,@('buffer',$rec.StartTime.AddSeconds(97205),[TimeSpan]::FromSeconds(60)))
$span = $rec.GetBookmarks() | Where-Object MediaId -eq 'buffer'
$mapPoint = $span.GetType().GetMethod('ForFile',$instanceFlags)
$boundary = [TimeSpan]::FromHours(27)
$left = $mapPoint.Invoke($span,@([TimeSpan]::Zero,$boundary))
$right = $mapPoint.Invoke($span,@($boundary,$null))
if ($left.ClipStart.TotalSeconds -ne 97145 -or $left.Time.TotalSeconds -ne 97200 -or $left.ClipOffset -ne 0 -or
    $right.ClipStart.TotalSeconds -ne 0 -or $right.Time.TotalSeconds -ne 5 -or $right.ClipOffset -ne 55) {
    throw 'Replay range was lost or shifted at the file boundary'
}

if ($rec.ActiveFile.StartSeconds -ne 97200 -or $rec.ActiveFile.FilePath -ne $snap.FilePath -or
    $rec.ActiveFile.Bookmarks[0].Time.TotalSeconds -ne 4 -or $rec.ActiveFile.Bookmarks[1].ClipOffset -ne 55) {
    throw 'Wrong live links sent to the player'
}

$links = [Activator]::CreateInstance($assembly.GetType('Segra.Backend.Media.ClipBookmarks',$true))
try {
    $part = [Activator]::CreateInstance($assembly.GetType('Segra.Backend.Core.Models.Segment',$true))
    $part.ContentId = $snap.Id
    $part.FilePath = $snap.FilePath
    $part.StartTime = 3
    $part.EndTime = 8
    $links.Track($part)
    $segments = [Activator]::CreateInstance($links.GetType().GetMethod('InOutput').GetParameters()[0].ParameterType)
    $segments.Add($part)
    $carried = $links.InOutput($segments) | Where-Object MediaId -eq $mark.MediaId
    if ($carried.Time.TotalSeconds -ne 1) { throw 'Screenshot missing from clip made on the second file' }
    $rec.AddSplitFile((Join-Path $folder 'later.mp4'),[TimeSpan]::FromHours(28))
    $waiting = $rec.GetType().GetMethod('PendingLinksAsync',$instanceFlags).Invoke($rec,@())
    if ($waiting.IsCompleted) { throw 'Split ignored a pending clip link' }
    $batch = [Activator]::CreateInstance($links.GetType().GetMethod('SaveAsync').GetParameters()[0].ParameterType)
    $batch.Add([Activator]::CreateInstance($batch.GetType().GenericTypeArguments[0],@('example-clip',$segments)))
    [void]$links.SaveAsync($batch).GetAwaiter().GetResult()
    if (!$waiting.Wait(1000)) { throw 'Split waited after link publication' }
    $link = $rec.GetBookmarks() | Where-Object MediaId -eq 'example-clip'
    $mapped = $mapPoint.Invoke($link,@($boundary,[TimeSpan]::FromHours(28)))
    if ($link.Time.TotalSeconds -ne 97208 -or $link.ClipStart.TotalSeconds -ne 97203 -or
        $mapped.Time.TotalSeconds -ne 8 -or $mapped.ClipStart.TotalSeconds -ne 3) { throw 'Wrong full-session clip range' }
} finally { $links.Dispose() }
Write-Host 'Live clip, screenshot and replay ranges across file changes passed.'
