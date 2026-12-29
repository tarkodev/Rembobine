#Requires -Version 7.6
# Run in a new PowerShell process. Uses only synthetic media and a private in-memory profile.
param([Parameter(Mandatory)][string]$AssemblyPath)

$ErrorActionPreference = 'Stop'
$assembly = [Reflection.Assembly]::LoadFrom((Resolve-Path -LiteralPath $AssemblyPath).Path)
function Get-BackendType([string]$Name) { $assembly.GetType("Segra.Backend.$Name", $true) }
function ConvertTo-Message($Value) {
    [System.Text.Json.JsonDocument]::Parse([string]($Value | ConvertTo-Json -Compress -Depth 10)).RootElement.Clone()
}
$settingsType = Get-BackendType 'Core.Models.Settings'
$settings = $settingsType::Instance
$stateType = Get-BackendType 'Core.Models.AppState'
$state = $stateType::Instance
$files = Get-BackendType 'Media.ContentService'
$folders = Get-BackendType 'Shared.FolderNames'
$messages = Get-BackendType 'App.MessageService'
$storage = Get-BackendType 'Windows.Storage.StorageService'
$split = Get-BackendType 'Media.MatchSplitService'
$loader = Get-BackendType 'Core.SettingsService'
$kind = Get-BackendType 'Core.Models.Content+ContentType'
$session = $kind::Session
$flags = [Reflection.BindingFlags]'Static,NonPublic'
$ffmpeg = (Get-Command ffmpeg -CommandType Application | Select-Object -First 1).Source
$cwd = [Environment]::CurrentDirectory
$parent = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath())
$fixture = [IO.Directory]::CreateTempSubdirectory('rembobine-safety-').FullName
$root = Join-Path $fixture 'library'
$cache = Join-Path $fixture 'cache'
$game = [IO.Directory]::CreateDirectory((Join-Path $root 'Full Sessions' 'Example')).FullName
$replays = [IO.Directory]::CreateDirectory((Join-Path $root 'Replay Buffers')).FullName
$sample = Join-Path $fixture 'base.mp4'
function New-TestVideo([string]$Name, $Type = $session, [bool]$Imported = $false) {
    $directory = if ($Type -eq $session) { $game } else { $replays }
    $path = Join-Path $directory "$Name.mp4"
    [IO.File]::Copy($sample, $path)
    $id = $files::CreateMetadataFile($path, $Type, 'Example', $null, $null, [datetime]::Now.AddDays(-7), $null, $Imported).GetAwaiter().GetResult()
    if (!$id) { throw "Failed to make metadata for $Name" }
    [IO.File]::SetLastWriteTimeUtc($path, [datetime]::UtcNow.AddDays(-2))
    [void]$loader::LoadContentFromFolderIntoState($false, $false).GetAwaiter().GetResult()
    return [pscustomobject]@{ Path = $path; Id = $id; Metadata = $folders::GetMetadataFilePath($Type, $id) }
}
function Assert-PrivateRoots {
    if ([IO.Path]::GetFullPath($settings.ContentFolder) -ne $root -or [IO.Path]::GetFullPath($settings.CacheFolder) -ne $cache -or
        (Get-ChildItem -LiteralPath $fixture -Recurse -Force -Attributes ReparsePoint)) { throw 'Fixture escaped' }
}
try {
    [Environment]::CurrentDirectory = [IO.Path]::GetDirectoryName($ffmpeg)
    $settings.BeginBulkUpdate()
    $settingsType.GetField('_contentFolder','Instance,NonPublic').SetValue($settings, $root.Replace('\','/'))
    $settings.CacheFolder = $cache
    $settings.UnlimitedStorage = $false
    $settings.ExcludeReplayBufferFromStorageLimit = $true
    $settings.AutoDeleteOldContent = $false
    Assert-PrivateRoots
    $skip = $messages.GetField('ResentOnConnect',$flags).GetValue($null)
    foreach ($method in 'VideoFileRewritten','DeleteMultipleContentResult','DeleteContentFailed','ThumbnailCreated','CompressionProgress','ImportProgress') {
        [void]$skip.Add($method)
    }
    & $ffmpeg -nostdin -loglevel error -f lavfi -i 'testsrc2=s=160x90:r=15:d=3' -f lavfi -i 'sine=d=3' -c:v libx264 -preset ultrafast -threads:v 1 -g 15 -bf 0 -c:a aac $sample
    if ($LASTEXITCODE) { throw 'Sample creation failed' }

    $retryType = Get-BackendType 'Media.VideoDeletionRetry'
    $offers = $retryType.GetField('Offers',$flags).GetValue($null)
    $infoProperty = $retryType.GetProperty('Info',[Reflection.BindingFlags]'Instance,NonPublic')
    $keep = New-TestVideo 'locked'
    $remove = New-TestVideo 'free'
    $handle = [IO.File]::Open($keep.Path, 'Open', 'Read', 'Read')
    try {
        $message = ConvertTo-Message @{Ids = @($keep.Id,$remove.Id)}
        [void]$messages::HandleDeleteMultipleContent($message).GetAwaiter().GetResult()
        $blocked = @($offers.Values | ForEach-Object { $infoProperty.GetValue($_) })
        if (![IO.File]::Exists($keep.Path) -or [IO.File]::Exists($remove.Path) -or $blocked.Count -ne 1 -or
            $blocked[0].Id -ne $keep.Id -or $blocked[0].Tasks -notcontains 'File locked by another process') {
            throw 'The batch did not report the precise, retryable partial failure'
        }
        [void]$retryType.GetMethod('Respond',$flags).Invoke($null,@($blocked[0].Token,$true)).GetAwaiter().GetResult()
        $currentQuota = (Get-BackendType 'Windows.Storage.StorageQuota').GetProperty('Current',$flags).GetValue($null)
        $planRemovals = $storage.GetMethod('PlanRemovals',$flags)
        $guarded = $planRemovals.Invoke($null,@($currentQuota,1L,1L,$null))
        if ($guarded.Freed -ne 0 -or $guarded.Items.Count) { throw 'A locked recording was counted as free space' }
    } finally { $handle.Dispose() }
    $released = $planRemovals.Invoke($null,@($currentQuota,1L,1L,$null))
    if ($released.Freed -ne (Get-Item -LiteralPath $keep.Path).Length -or $released.Items.Count -ne 1) {
        throw 'A released recording did not become eligible for cleanup'
    }

    $lock = [IO.File]::Open($keep.Metadata, 'Open', 'Read', 'Read')
    try {
        [void]$files::HandleRenameContent((ConvertTo-Message @{Id=$keep.Id;Title='new name'})).GetAwaiter().GetResult()
        if (![IO.File]::Exists($keep.Path) -or [IO.File]::Exists((Join-Path $game 'new name.mp4'))) { throw 'Rename split the video from its sidecar' }
    } finally { $lock.Dispose() }

    $changed = New-TestVideo 'changed'
    [IO.File]::Move($changed.Path, (Join-Path $game 'moved.mp4'))
    & $ffmpeg -nostdin -loglevel error -f lavfi -i 'color=c=red:s=64x64:r=5:d=4' -c:v libx264 $changed.Path
    if ($LASTEXITCODE) { throw 'Failed to build replacement' }
    $digest = (Get-FileHash -LiteralPath $changed.Path).Hash
    if ($files::DeleteContent($changed.Path,$session,$changed.Id,$false,$false).GetAwaiter().GetResult() -or
        (Get-FileHash -LiteralPath $changed.Path).Hash -ne $digest) { throw 'A stale card deleted a replacement video' }

    $thumb = $folders::GetThumbnailFilePath($session,$changed.Id)
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($thumb)) | Out-Null
    [IO.File]::WriteAllText($thumb,'original')
    [void]$files::CreateThumbnail($changed.Path,$session,$changed.Id).GetAwaiter().GetResult()
    if ([IO.File]::ReadAllText($thumb) -ne 'original') { throw 'Wrong thumbnail after source replacement' }

    $unknown = Join-Path $game 'untracked.mp4'
    $note = Join-Path $game 'notes.txt'
    [IO.File]::Copy($sample,$unknown)
    [IO.File]::WriteAllText($note,'preserve')
    foreach ($path in $unknown,$note) { [IO.File]::SetLastWriteTimeUtc($path,[datetime]::UtcNow.AddDays(-2)) }
    $import = New-TestVideo 'import' $session $true
    $protected = New-TestVideo 'protected'
    $replay = New-TestVideo 'excluded' $kind::Buffer
    [void]$messages::HandleMessage((@{Method='SetCleanupProtection';Parameters=@{Id=$protected.Id;Protect=$true}}|ConvertTo-Json -Compress)).GetAwaiter().GetResult()
    $candidates = $storage.GetMethod('GetDeletionCandidates',$flags).Invoke($null,@($settings.ContentFolder,$null,$false))
    if ($keep.Path -notin $candidates.FullName) { throw 'Expected an eligible old recording' }
    foreach ($path in $unknown,$note,$import.Path,$protected.Path,$replay.Path) {
        if ($path -in $candidates.FullName) { throw "Unexpected cleanup candidate $path" }
    }
    $settings.AutoDeleteAfterDays = 1
    $settings.AutoDeleteOldContent = $true
    $gate = $files.GetField('MetadataWriteLock',$flags).GetValue($null)
    $gate.Wait()
    try {
        $batch = $storage::DeleteExpiredContent()
        if ($batch.IsCompleted) { throw 'Expected a pending age-based removal' }
        $settings.AutoDeleteOldContent = $false
    } finally { [void]$gate.Release() }
    [void]$batch.GetAwaiter().GetResult()
    if (![IO.File]::Exists($keep.Path)) { throw 'The age policy changed while waiting' }

    $a = Join-Path $game 'first.mp4'
    $b = Join-Path $game 'second.mp4'
    foreach ($path in $a,$b) { [IO.File]::Copy($sample,$path) }
    $apply = $messages.GetMethod('ApplyViewSnapshot',$flags)
    foreach ($revision in 1,3) {
        [void]$apply.Invoke($null,@((ConvertTo-Message @{Views=@($a,$b);ViewRevision=$revision})))
        if ($revision -eq 1) { foreach ($path in $a,$b) { $split::DeleteOriginal($path,$null) } }
    }
    [void]$apply.Invoke($null,@((ConvertTo-Message @{Views=@();ViewRevision=2})))
    $split::DeletePendingOriginal()
    if (![IO.File]::Exists($a) -or ![IO.File]::Exists($b)) { throw 'A reconnect lost the open views' }
    [void]$apply.Invoke($null,@((ConvertTo-Message @{Views=@();ViewRevision=4})))
    $split::DeletePendingOriginal()
    if ([IO.File]::Exists($a) -or [IO.File]::Exists($b)) { throw 'A deferred source was forgotten' }

    $reservedPath = Join-Path $game 'reserved.mp4'
    [IO.File]::Copy($sample,$reservedPath)
    $signal = [Threading.Tasks.TaskCompletionSource]::new([Threading.Tasks.TaskCreationOptions]::RunContinuationsAsynchronously)
    $read = $signal.GetType().GetMethod('get_Task').CreateDelegate([Func[Threading.Tasks.Task]],$signal)
    if (!$messages.GetMethod('QueueSourceRead',$flags).Invoke($null,@([string]$reservedPath,$read))) { throw 'Cannot reserve test source' }
    $split::DeleteOriginal($reservedPath.Replace('\','/'),$null)
    if (![IO.File]::Exists($reservedPath)) { throw 'Automatic removal interrupted a reserved export' }
    $signal.SetResult()
    $timeout = [datetime]::UtcNow.AddSeconds(5)
    while ([IO.File]::Exists($reservedPath) -and [datetime]::UtcNow -lt $timeout) { [Threading.Thread]::Sleep(20) }
    if ([IO.File]::Exists($reservedPath)) { throw 'Source not released after export' }
    Write-Output 'Partial deletion, stale identity, rename rollback, retention, view reconnect and export guards passed.'

    & (Join-Path $PSScriptRoot 'check-video-deletion.ps1')

    # A very small video track and looped AAC exercise a real, long-running FFmpeg child.
    $loop = Join-Path $fixture 'tone.m4a'
    $long = Join-Path $game 'wave.mp4'
    & $ffmpeg -nostdin -loglevel error -f lavfi -i 'sine=sample_rate=11025:d=16' -c:a aac -b:a 24k $loop
    if ($LASTEXITCODE) { throw 'Cannot generate test audio' }
    & $ffmpeg -nostdin -loglevel error -stream_loop -1 -i $loop -f lavfi -i 'color=s=64x36:r=1/60:d=10800' -map 1:v -map 0:a -c:a copy -c:v libx264 -threads:v 1 -g 1 -bf 0 -video_track_timescale 1000 -t 10800 $long
    if ($LASTEXITCODE) { throw 'Cannot generate waveform source' }
    $id = $files::CreateMetadataFile($long,$session,'Example').GetAwaiter().GetResult()
    $digest = (Get-FileHash -LiteralPath $long).Hash
    $trash = Get-BackendType 'Media.MediaTrash'
    $decoding = $files.GetField('WaveformProgress',$flags).GetValue($null)
    foreach ($action in 'Rembobine','Permanent') {
        $settings.ManualDeleteMode = $action
        $wave = $files::CreateWaveformFile($long,$session,$id)
        # Wait for actual decoded samples. An exclusive open in the test
        # itself can prevent FFmpeg from opening its input on Windows.
        $timeout = [datetime]::UtcNow.AddSeconds(10)
        $running = $false
        while (!$wave.IsCompleted -and [datetime]::UtcNow -lt $timeout) {
            foreach ($job in $decoding.GetEnumerator()) {
                if ($job.Key.Item2 -eq $id -and $job.Value -gt 0 -and $job.Value -lt 99) { $running = $true; break }
            }
            if ($running) { break }
            [Threading.Thread]::Sleep(5)
        }
        if (!$running -or $wave.IsCompleted) { throw "Waveform not decoding during $action deletion test" }
        if (!$files::DeleteContent($long,$session,$id,$false,$false).GetAwaiter().GetResult()) { throw 'Waveform blocked deletion' }
        [void]$wave.GetAwaiter().GetResult()
        if ([IO.File]::Exists($long) -or (Get-ChildItem -LiteralPath $cache -File -Recurse -Filter "$id*")) { throw 'Orphan cache left after waveform' }
        if ($action -eq 'Rembobine') {
            $entries = $trash.GetMethod('List',$flags).Invoke($null,@()).Items
            if ($entries.Count -ne 1 -or !$entries[0].CanPurge) { throw 'Waveform deletion did not create an intact trash entry' }
            [void]$trash.GetMethod('RestoreAsync',$flags).Invoke($null,@($entries[0].Id)).GetAwaiter().GetResult()
            if ((Get-FileHash -LiteralPath $long).Hash -ne $digest) { throw 'Restore changed the waveform source' }
        }
    }
    Write-Output 'Concurrent waveform cancellation, trash, exact restore and permanent deletion passed.'
    & (Join-Path $PSScriptRoot 'check-chapter-retry.ps1')
    & (Join-Path $PSScriptRoot 'check-live-cache.ps1')
    & (Join-Path $PSScriptRoot 'check-output-integrity.ps1')
    & (Join-Path $PSScriptRoot 'check-clipboard-video.ps1')
    & (Join-Path $PSScriptRoot 'check-recorder.ps1')
    & (Join-Path $PSScriptRoot 'check-screenshot-links.ps1')
    & (Join-Path $PSScriptRoot 'check-media-trash.ps1')
    & (Join-Path $PSScriptRoot 'check-cut-review.ps1')
    & (Join-Path $PSScriptRoot 'check-library-moves.ps1')
    & (Join-Path $PSScriptRoot 'check-storage-limits.ps1')
} finally {
    [Environment]::CurrentDirectory = $cwd
    $resolved = (Resolve-Path -LiteralPath $fixture).Path
    if ([IO.Path]::GetDirectoryName($resolved) -eq $parent -and [IO.Path]::GetFileName($resolved).StartsWith('rembobine-safety-')) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
