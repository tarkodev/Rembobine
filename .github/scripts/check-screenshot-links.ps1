# Invoked by test-media-safety. The test owns both dummy library roots.
Assert-PrivateRoots
$shots = Get-BackendType 'Media.ScreenshotService'
$read = $shots.GetMethod('RefreshLibrary',$flags,$null,[type[]]@([bool]),$null)
$maps = $shots.GetMethod('MetadataDirectory',$flags)
$settings.GameSubfolders = $true
$settings.CopyScreenshotsToClipboard = $false
$settings.SoundEffectsVolume = 0

$movie = New-TestVideo 'image-source'
$png = Join-Path $fixture 'frame.png'
& $ffmpeg -nostdin -loglevel error -i $sample -frames:v 1 -c:v png $png
if ($LASTEXITCODE) { throw 'Cannot create PNG' }
$frame = [IO.File]::OpenRead($png)
try {
    $mark = $shots.GetMethod('SavePlayerFrameAsync',$flags).Invoke($null,@($frame,$frame.Length,'Example',
        [Threading.CancellationToken]::None,[string]$movie.Id,1.5,$null)).GetAwaiter().GetResult()
} finally { $frame.Dispose() }
function Read-Gallery { [void]$read.Invoke($null,@($false)) }
function Find-Frame {
    Read-Gallery
    $linked = @($state.Screenshots | Where-Object MediaId -eq $mark.MediaId)
    if ($linked.Count -ne 1 -or $linked[0].SourceVideoId -ne $movie.Id -or
        (Get-FileHash -LiteralPath $linked[0].FilePath).Hash -ne (Get-FileHash -LiteralPath $png).Hash) { throw 'Wrong screenshot link' }
    return $linked[0]
}
$first = Find-Frame
[void]$shots.GetMethod('RenameSelection',$flags).Invoke($null,@([string]$first.FilePath,'Winner',$first.SelectionId))
$second = Find-Frame
if ($second.SelectionId -ne $first.SelectionId -or !$second.HasCustomTitle) { throw 'Renaming dropped the selection' }
$dir = [IO.Path]::GetDirectoryName($second.FilePath)
$moved = Join-Path $dir 'External edit.png'
$duplicate = Join-Path $dir 'Duplicate.png'
[IO.File]::Move($second.FilePath,$moved)
& $ffmpeg -nostdin -loglevel error -ss 1 -i $sample -frames:v 1 -c:v png $second.FilePath
if ($LASTEXITCODE) { throw 'Cannot create other PNG' }
$changed = [IO.File]::OpenRead($second.FilePath)
try {
    if ($shots.GetMethod('IsCurrentAsync',$flags).Invoke($null,@($changed,[string]$second.FilePath,$second.SelectionId)).GetAwaiter().GetResult()) {
        throw 'Stale viewer served a replacement image'
    }
} finally { $changed.Dispose() }
$stale = $false
try { [void]$shots.GetMethod('DeleteAsync',$flags).Invoke($null,@([string]$second.FilePath,$second.SelectionId)).GetAwaiter().GetResult() }
catch { $stale = $_.Exception.GetBaseException() -is [IO.IOException] }
if (!$stale -or ![IO.File]::Exists($second.FilePath)) { throw 'Stale delete failed to protect a new occupant' }
[IO.File]::Copy($moved,$duplicate)
Read-Gallery
if ($state.Screenshots.Count -ne 3 -or $state.Screenshots.MediaId -contains $mark.MediaId -or
    @($state.Screenshots | Where-Object AmbiguousLink).Count -ne 2) { throw 'Ambiguous screenshot was assigned automatically' }
[IO.File]::Delete($duplicate)
$third = Find-Frame
if ($third.FilePath -ne $moved -or $third.Title -ne 'External edit') { throw 'External rename lost or overwritten' }
$replacement = $state.Screenshots | Where-Object { $_.FilePath -eq $second.FilePath }
if (!$replacement -or $replacement.SelectionId -eq $second.SelectionId) { throw 'Replacement screenshot reused the old selection' }
$failures = $shots.GetMethod('DeleteSelectedAsync',$flags).Invoke($null,(,[string[]]@($second.SelectionId.ToString(),$replacement.SelectionId.ToString()))).GetAwaiter().GetResult()
if ([IO.File]::Exists($replacement.FilePath)) {throw 'Other member of the batch was not removed'}
if ($failures.Count -ne 1 -or $failures[0] -ne $second.SelectionId.ToString() -or ![IO.File]::Exists($moved)) { throw 'No failure reported for stale multiselect' }

# A former default root and the active one have distinct maps. Only a
# non-conflicting timestamped item belongs to the second index.
$settings.GameSubfolders = $false
$activeRoot = [IO.Directory]::CreateDirectory((Join-Path $fixture 'Rembobine')).FullName
$gallery = [IO.Directory]::CreateDirectory((Join-Path $activeRoot 'Screenshots')).FullName
$oldGallery = Join-Path $fixture 'Segra' 'Screenshots'
$oldDir = $maps.Invoke($null,@([string]$oldGallery,[string]$cache))
$newDir = $maps.Invoke($null,@([string]$gallery,[string]$cache))
foreach ($path in $oldDir,$newDir) {
    if (!$path.StartsWith("$cache\")) { throw 'Test metadata path escaped' }
    [void][IO.Directory]::CreateDirectory($path)
}
$before = Join-Path $oldDir '.captures.json'
$after = Join-Path $newDir '.captures.json'
$oldEntries = @{}
$newEntries = @{}
foreach ($n in 0..5) {
    $key = "2024-01-02_03-04-0$n.png"
    $dest = Join-Path $gallery $key
    [IO.File]::Copy($png,$dest)
    if ($n -ne 3) { [IO.File]::SetLastWriteTime($dest,[datetime]::new(2024,1,2,3,4,$n)) }
    $oldEntries[$key] = @{ MediaId = "old$n"; Game = 'Example'; SourceVideoId = 'previous' }
    if ($n -eq 1) { $newEntries[$key] = @{ MediaId='active'; Game='Example'; SourceVideoId='current' } }
    if ($n -eq 2) { $oldEntries[$key].MediaId = 'active' }
    if ($n -ge 4) { $oldEntries[$key].MediaId = 'ambiguous' }
}
[IO.File]::WriteAllText($before,($oldEntries | ConvertTo-Json))
[IO.File]::WriteAllText($after,($newEntries | ConvertTo-Json))
$original = (Get-FileHash -LiteralPath $before).Hash
try {
    $settingsType.GetField('_contentFolder','Instance,NonPublic').SetValue($settings,$activeRoot.Replace('\','/'))
    [void][IO.Directory]::CreateDirectory((Join-Path $fixture 'Segra'))
    Read-Gallery
    if ($state.Screenshots.MediaId -contains 'old0') { throw 'Used a separate active installation' }
    $backup = (Get-FileHash -LiteralPath $after).Hash
    [IO.Directory]::Delete((Join-Path $fixture 'Segra'))
    Read-Gallery
    $initial = (Get-FileHash -LiteralPath $after).Hash
    Read-Gallery
    if ($state.Screenshots.Count -ne 6 -or (($state.Screenshots.MediaId.Where({$_}) | Sort-Object) -join ',') -ne 'active,old0' -or
        $original -ne (Get-FileHash -LiteralPath $before).Hash -or $initial -ne (Get-FileHash -LiteralPath $after).Hash -or
        (Get-FileHash -LiteralPath (Join-Path $newDir '.captures.before-merge.json')).Hash -ne $backup) {
        throw "Screenshot map merge lost the active identity, ignored conflicts or changed the previous index. Linked ids $($state.Screenshots.MediaId -join ', ')"
    }
} finally {
    $settingsType.GetField('_contentFolder','Instance,NonPublic').SetValue($settings,$root.Replace('\','/'))
}
Assert-PrivateRoots
Write-Output 'Screenshot moves, replacement, stale deletion, duplicate handling, and safe map reconciliation passed.'
