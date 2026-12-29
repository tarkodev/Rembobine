# Invoked by test-media-safety.ps1 after it has isolated both storage roots.
Assert-PrivateRoots
$compression = Get-BackendType 'Media.CompressionService'
$recovery = Get-BackendType 'Recorder.RecoveryService'
$embedded = Get-BackendType 'Media.EmbeddedMetadataService'
$clips = [IO.Directory]::CreateDirectory((Join-Path $root 'Clips')).FullName
$fragment = Join-Path $fixture 'fragments.mp4'
& $ffmpeg -nostdin -loglevel error -i $sample -map 0 -c copy -movflags '+empty_moov+frag_keyframe+default_base_moof' $fragment
if ($LASTEXITCODE) { throw 'Failed to create a fragmented video' }

# Reproduce the 16-byte reserved OBS header and a short last mdat.
$bytes = [IO.File]::ReadAllBytes($fragment)
$off = [Net.IPAddress]::NetworkToHostOrder([BitConverter]::ToInt32($bytes,0))
$hybrid = [byte[]]::new($bytes.Length+16)
[Array]::Copy($bytes,$hybrid,$off)
[Array]::Copy([byte[]](0,0,0,16,102,114,101,101,0,0,0,0,0,0,0,0),0,$hybrid,$off,16)
[Array]::Copy($bytes,$off,$hybrid,$off+16,$bytes.Length-$off)
$raw = Join-Path $game 'interrupted.mp4'
$writer = [IO.File]::Open($raw,'CreateNew')
try { $writer.Write($hybrid,0,[int]($hybrid.Length * 0.88)) } finally { $writer.Dispose() }
$hash = (Get-FileHash -LiteralPath $raw).Hash
$neighbor = Join-Path $game 'interrupted (Recovered).mp4'
[IO.File]::Copy($sample,$neighbor)
$other = (Get-FileHash -LiteralPath $neighbor).Hash
$pending = $recovery.GetField('_pendingRecoveries',$flags).GetValue($null)
$find = $recovery.GetMethod('FindOrphanedVideoFiles',$flags)
$item = $find.Invoke($null,@()) | Where-Object { [IO.Path]::GetFullPath($_.FilePath) -eq $raw }
if (!$item) { throw 'Interrupted file not detected' }
# A reminder choice must survive a fresh scan without affecting recovery or
# hiding a replacement with the same name, timestamps and sampled contents.
$visible = $recovery.GetMethod('VisibleRecoveries',$flags)
function Confirm-FixtureReminder([string]$token,[string]$decision) {
    [void]$recovery::HandleRecoveryConfirm((ConvertTo-Message @{recoveryId=$token;action=$decision})).GetAwaiter().GetResult()
}
function Read-FixtureRecovery([string]$path) {
    $find.Invoke($null,@()) | Where-Object { [IO.Path]::GetFullPath($_.FilePath) -eq $path }
}
$pending.Add('later',$item)
Confirm-FixtureReminder later skip
if ($pending.Count -or (Read-FixtureRecovery $raw).Ignored) { throw 'Not now hid a recording permanently' }
$pending.Add('quiet',$item)
Confirm-FixtureReminder quiet ignore
$muted = Read-FixtureRecovery $raw
if ($pending.Count -or !$muted.Ignored -or (Get-FileHash -LiteralPath $raw).Hash -ne $hash) {
    throw 'The reminder did not persist for the unchanged recording'
}
$pending.Add('review',$muted)
if (@($visible.Invoke($null,@($false))).Count -ne 0 -or @($visible.Invoke($null,@($true))).Count -ne 1) {
    throw 'A hidden recording appeared on reconnect or was missing from manual review'
}
$twin = Join-Path $game 'other interrupted.mp4'
[IO.File]::Copy($raw,$twin)
if (!(Read-FixtureRecovery $twin) -or (Read-FixtureRecovery $twin).Ignored) { throw 'Another recording was hidden' }
Assert-PrivateRoots
$fixtureRoot = [IO.Path]::GetFullPath($root) + [IO.Path]::DirectorySeparatorChar
$preserved = Join-Path $game 'original-interrupted.bak'
foreach ($testPath in @($raw,$twin,$preserved)) {
    if (![IO.Path]::GetFullPath($testPath).StartsWith($fixtureRoot,[StringComparison]::OrdinalIgnoreCase)) {throw 'Expected test fixture'}
}
if ($IsWindows) {
    [IO.File]::Move($raw,$preserved)
    [IO.File]::Move($twin,$raw)
    $fresh = Read-FixtureRecovery $raw
    if (!$fresh -or $fresh.Ignored -or $fresh.Stamp -ne $muted.Stamp) {throw 'A replacement Windows file inherited the old reminder'}
    Confirm-FixtureReminder review remind
    if (!$pending.ContainsKey('review')) {throw 'A stale reminder action succeeded on another file'}
    [IO.File]::Move($raw,$twin)
    [IO.File]::Move($preserved,$raw)
}
[IO.File]::Delete($twin)
Confirm-FixtureReminder review remind
if ($pending.Count -or (Read-FixtureRecovery $raw).Ignored) {throw 'Restored reminders were not persisted'}
Write-Output 'Interrupted recording reminders survived a fresh scan, manual review, reconnect, twin and file replacement.'
$pending.Add('test-copy',$item)
$action = ConvertTo-Message @{ recoveryId='test-copy'; action='recover'; gameOverride='Example' }
[void]$recovery::HandleRecoveryConfirm($action).GetAwaiter().GetResult()
$copy = Join-Path $game 'interrupted (Recovered 2).mp4'
$record = $state.Content | Where-Object { [IO.Path]::GetFullPath($_.FilePath) -eq $copy }
if ($pending.Count -or !$record.ProtectFromCleanup -or !$record.RecoveryFingerprint -or !$record.Id -or
    $record.Duration.TotalSeconds -lt 1.9 -or $record.Duration.TotalSeconds -gt 2.2 -or
    (Get-FileHash -LiteralPath $raw).Hash -ne $hash -or (Get-FileHash -LiteralPath $neighbor).Hash -ne $other -or
    ($find.Invoke($null,@()) | Where-Object { [IO.Path]::GetFullPath($_.FilePath) -eq $raw })) {
    throw 'Recovery did not preserve the source, publish a protected copy, or suppress the duplicate prompt'
}
& $ffmpeg -nostdin -loglevel error -threads 1 -xerror -i $copy -map '0:v:0' -map '0:a:0' -f null -
if ($LASTEXITCODE) { throw 'Recovered fragments do not decode' }

$pending.Add('test-stale',$item)
[IO.File]::Copy($sample,$raw,$true)
$action = ConvertTo-Message @{ recoveryId='test-stale'; action='delete' }
[void]$recovery::HandleRecoveryConfirm($action).GetAwaiter().GetResult()
if (!$pending.ContainsKey('test-stale') -or (Get-FileHash -LiteralPath $raw).Hash -ne $other) {
    throw 'A stale recovery decision removed the replacement or lost the retry'
}
[void]$recovery::HandleRecoveryConfirm((ConvertTo-Message @{ recoveryId='test-stale'; action='skip' })).GetAwaiter().GetResult()
Write-Output 'Truncated recovery, collision, stale delete and retry passed.'

$path = Join-Path $clips 'video.mp4'
$oldTemp = Join-Path $clips 'video_temp_compressed.mp4'
$oldEmbedTemp = "$path.rembobine-tmp"
foreach ($dest in $path,$oldTemp,$oldEmbedTemp) { [IO.File]::Copy($sample,$dest) }
$id = $files::CreateMetadataFile($path,$kind::Clip,'Example').GetAwaiter().GetResult()
if (!$id) { throw 'Clip creation failed' }
$sidecar = $folders::GetMetadataFilePath($kind::Clip,$id)
$info = Get-Content -LiteralPath $sidecar -Raw | ConvertFrom-Json
$info.ProtectFromCleanup = $true
$info | Add-Member -Force NoteProperty SourceExcerpts @(@{SourceId='source';Start=20;End=23;Offset=0})
[IO.File]::WriteAllText($sidecar,($info | ConvertTo-Json -Depth 10))
[void]$loader::LoadContentFromFolderIntoState($false,$false).GetAwaiter().GetResult()
$clip = $state.Content | Where-Object Id -eq $id
$settings.RemoveOriginalAfterCompression = $true
$pre = (Get-FileHash -LiteralPath $path).Hash
if ($IsWindows) {
    # Force the metadata replacement to fail after encoding.
    $lock = [IO.File]::Open($sidecar,'Open','Read','Read')
    try { [void]$compression::CompressVideo($clip).GetAwaiter().GetResult() } finally { $lock.Dispose() }
    if ($pre -ne (Get-FileHash -LiteralPath $path).Hash -or (Get-Content -LiteralPath $sidecar -Raw | ConvertFrom-Json).Compressed) {
        throw 'A failed metadata replacement did not restore the original'
    }
}
[void]$compression::CompressVideo($clip).GetAwaiter().GetResult()
$info = Get-Content -LiteralPath $sidecar -Raw | ConvertFrom-Json
if (!$info.Compressed -or $info.Id -ne $id -or !$info.ProtectFromCleanup -or $info.SourceExcerpts[0].SourceId -ne 'source' -or
    $pre -eq (Get-FileHash -LiteralPath $path).Hash -or (Get-FileHash -LiteralPath $oldTemp).Hash -ne $other -or
    (Get-FileHash -LiteralPath $oldEmbedTemp).Hash -ne $other -or (Get-ChildItem -LiteralPath $clips -Force -Filter '*.partial*')) {
    throw 'Compression lost the original id, links, protection or a neighboring file'
}
Write-Output 'Compression rollback, successful replacement, identity and neighboring files passed.'

$matchType = Get-BackendType 'Core.Models.GameMatch'
$recordingType = Get-BackendType 'Core.Models.Recording'
$baseline = Join-Path $fixture 'matches.mp4'
& $ffmpeg -nostdin -loglevel error -stream_loop 21 -i $sample -t 64 -c copy -movflags '+faststart' $baseline
if ($LASTEXITCODE) { throw 'Could not create a match fixture' }
foreach ($broken in $true,$false) {
    $directory = [IO.Directory]::CreateDirectory((Join-Path $game "split-$broken")).FullName
    $file = Join-Path $directory 'source.mp4'
    $foreign = Join-Path $directory 'external.mp4.partial'
    [IO.File]::Copy($baseline,$file)
    [IO.File]::Copy($sample,$foreign)
    if ($broken) {
        $stream = [IO.File]::OpenWrite($file)
        try { $stream.SetLength([long]($stream.Length * 0.78)) } finally { $stream.Dispose() }
    }
    $original = (Get-FileHash -LiteralPath $file).Hash
    $recording = [Activator]::CreateInstance($recordingType)
    $recording.Game = 'Example'
    $recording.FileName = 'source.mp4'
    $recording.FilePath = $file.Replace('\','/')
    $recording.StartTime = [datetime]::Today.AddDays(-2)
    $recording.EndTime = $recording.StartTime.AddSeconds(64)
    foreach ($span in @(@(11.4,15.25),@(42.45,47.79))) {
        $match = [Activator]::CreateInstance($matchType)
        $match.StartTime = [timespan]::FromSeconds($span[0])
        $match.EndTime = [timespan]::FromSeconds($span[1])
        $recording.AddMatch($match)
    }
    $items = $split::SplitAsync($recording,$recording.FilePath,$null,$null,$false).GetAwaiter().GetResult()
    if ((Get-FileHash -LiteralPath $foreign).Hash -ne $other) { throw 'Unrelated partial file lost' }
    if ($broken -and ($items -or (Get-FileHash -LiteralPath $file).Hash -ne $original)) { throw 'Truncated match source was not preserved' }
    if (!$broken -and ($items.Count -ne 2 -or [IO.File]::Exists($file))) { throw 'Complete match fixture should produce two verified cuts' }
}
$importer = Get-BackendType 'Media.ImportService'
$fake = Join-Path $fixture 'fake.mp4'
[IO.File]::WriteAllText($fake,'This is not video.')
$original = (Get-FileHash -LiteralPath $sample).Hash
$beforeCount = @(Get-ChildItem -LiteralPath $root -File -Recurse -Filter *.mp4).Count
try {
    # Make the configured cache unwritable without changing OS permissions.
    $settings.CacheFolder = $fake
    [void]$importer::ExecuteImport([string[]]@($sample),$session).GetAwaiter().GetResult()
} finally { $settings.CacheFolder = $cache }
[void]$importer::ExecuteImport([string[]]@($fake,$sample),$session).GetAwaiter().GetResult()
$afterCount = @(Get-ChildItem -LiteralPath $root -File -Recurse -Filter *.mp4).Count
$imported = @($state.Content | Where-Object { $_.IsImported -and $_.FileName -like '*_base' })
if ($afterCount -ne $beforeCount+1 -or $imported.Count -ne 1 -or !$imported[0].LibraryFileIdentity -or
    $imported[0].Duration.TotalSeconds -le 0 -or (Get-FileHash -LiteralPath $sample).Hash -ne $original -or
    $importer.GetField('active',$flags).GetValue($null).Count) { throw 'Incorrect import, lost source or stale progress' }
Write-Output 'Mixed batch import, invalid video, missing cache and source preservation passed.'
$work = Get-BackendType 'Shared.BackgroundWork'
$until = [datetime]::UtcNow.AddSeconds(12)
while ($work::IsBusy -and [datetime]::UtcNow -lt $until) { [Threading.Thread]::Sleep(50) }
if ($work::IsBusy) { throw 'Split caches did not drain' }
Write-Output 'Truncated and valid match splitting passed.'
Assert-PrivateRoots
