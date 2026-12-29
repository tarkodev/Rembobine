# Invoked in the synthetic media process. Keep quota candidates in a separate
# library, even from the other fixtures in this process.
Assert-PrivateRoots
$original = $settings.ContentFolder
$root = [IO.Directory]::CreateDirectory((Join-Path $fixture 'quota-only')).FullName
$game = [IO.Directory]::CreateDirectory((Join-Path $root 'Full Sessions' 'Example')).FullName
$quota = Get-BackendType 'Windows.Storage.StorageQuota'
$limit = $settings.StorageLimit
$previousMode = $settings.StorageLimitAction
$field = $settingsType.GetField('_contentFolder','Instance,NonPublic')
$oldExcluded = $settings.ExcludeReplayBufferFromStorageLimit
$recordingField = $stateType.GetField('_recording','Instance,NonPublic')
$previousRecording = $recordingField.GetValue($state)

function Set-Usage([long]$bytes) {
    $stream = [IO.File]::Open($filler,'OpenOrCreate','Write','Read')
    try { $stream.SetLength($bytes) } finally { $stream.Dispose() }
}
function Test-Allowed([bool]$buffer = $false) {
    return $quota.GetMethod('AllowsStart',$flags).Invoke($null,@($buffer,$false))
}
function Test-Deferred {
    return $quota.GetMethod('DeferAutoStart',$flags).Invoke($null,@($false))
}
try {
    $field.SetValue($settings,$root.Replace('\','/'))
    $settings.StorageLimit = 1
    $settings.UnlimitedStorage = $false
    $settings.ExcludeReplayBufferFromStorageLimit = $true
    $settings.AutoDeleteOldContent = $false
    Assert-PrivateRoots

    $video = New-TestVideo 'quota-candidate'
    $protected = New-TestVideo 'quota-import' $session $true
    $measure = $storage.GetMethod('CalculateLimitedSize',$flags)
    $preview = $storage.GetMethod('PreviewQuota',$flags)
    $initial = $measure.Invoke($null,@($root))
    foreach ($name in '.rembobine-export.partial','unknown.mp4','scratch.bin') {
        $filler = Join-Path $game $name
        Set-Usage (1GB+2048)
        if ($measure.Invoke($null,@($root)) -ne $initial -or $preview.Invoke($null,@(1,$true,$true)).required -ne 0) {
            throw "Unmanaged file counted against the recording limit: $name"
        }
        [void]$storage::EnsureStorageBelowLimit().GetAwaiter().GetResult()
        if (!(Test-Path -LiteralPath $video.Path)) {throw 'Temporary data evicted a recording'}
        Set-Usage 0
    }
    # A catalogued import counts toward the limit but cannot be deleted.
    $filler = $protected.Path
    $other = $initial - (Get-Item -LiteralPath $filler).Length
    Set-Usage (1GB-$other)
    if ($storage.GetMethod('CalculateLimitedSize',$flags).Invoke($null,@($root)) -ne 1GB) {throw 'Expected exact quota boundary'}

    $settings.StorageLimitAction = 'Stop'
    if ((Test-Allowed) -or !(Test-Deferred) -or !(Test-Allowed $true)) {throw 'Stop, retry hold or replay exclusion failed'}
    $settings.ExcludeReplayBufferFromStorageLimit = $false
    if (Test-Allowed $true) {throw 'Counted replay started at the limit'}
    $settings.ExcludeReplayBufferFromStorageLimit = $true
    Set-Usage (1GB-$other-1)
    if (!(Test-Allowed) -or (Test-Deferred)) {throw 'Recording stayed blocked below the quota'}
    # A growing OBS file can have stale directory metadata on NTFS.
    $path = Join-Path $game 'quota-active.mp4'
    $live = [Activator]::CreateInstance((Get-BackendType 'Core.Models.Recording'))
    $live.FilePath = $path
    $recordingField.SetValue($state,$live)
    $writer = [IO.File]::Open($path,'CreateNew','Write','Read')
    try {
        $writer.WriteByte(42)
        $writer.Flush($true)
        if (Test-Allowed) {throw 'Open file growth was missing from the limit check'}
    } finally { $writer.Dispose() }
    Set-Usage (1GB-$other+1)
    foreach ($action in 'Warn','Stop') {
        $settings.StorageLimitAction = $action
        if ((Test-Allowed) -ne ($action -eq 'Warn')) {throw "Wrong start behavior in $action"}
        [void]$storage::EnsureStorageBelowLimit().GetAwaiter().GetResult()
        $threshold = $storage::GetContentDriveFreeBytes() + 1
        if ($storage::TryFreeSpaceForRecording($threshold,$threshold,$live.FilePath).GetAwaiter().GetResult() -or
            !(Test-Path -LiteralPath $video.Path) -or !(Test-Path -LiteralPath $protected.Path)) {
            throw "$action permitted a quota or emergency deletion"
        }
    }

    # 16 MiB missing, then 128 MiB recovered elsewhere while queued. The
    # headroom target alone must not trigger a permanent deletion.
    $pressure = $storage.GetMethod('DriveShortfall',$flags)
    if ($pressure.Invoke($null,@([long]16MB,[long]256MB,0L,0L)) -ne 16MB -or
        $null -ne $pressure.Invoke($null,@([long]16MB,[long]256MB,[long]128MB,0L)) -or
        $null -ne $pressure.Invoke($null,@([long]16MB,[long]256MB,[long]128MB,[long]64MB)) -or
        $null -ne $pressure.Invoke($null,@([long]16MB,[long]256MB,$null,0L)) -or
        $null -ne $pressure.Invoke($null,@([long]16MB,[long]256MB,[long]256MB,[long]256MB)) -or
        $pressure.Invoke($null,@([long]16MB,[long]256MB,[long]128MB,[long]128MB)) -ne 0) {
        throw 'Emergency cleanup confused recovered space with its own progress'
    }

    # Switching policy while a cleanup waits must cancel the old request.
    $settings.StorageLimitAction = 'CleanUp'
    $gate = $storage.GetField('_autoDeleteLock',$flags).GetValue($null)
    if (!$gate.Wait(2000)) {throw 'Cannot acquire test gate'}
    try {
        $waiting = $storage::TryFreeSpaceForRecording($threshold,$threshold,$live.FilePath)
        if ($waiting.IsCompleted) {throw 'Expected queued cleanup'}
        $settings.StorageLimitAction = 'Stop'
    } finally { [void]$gate.Release() }
    if ($waiting.GetAwaiter().GetResult() -or !(Test-Path -LiteralPath $video.Path)) {throw 'Queued cleanup ignored policy change'}
    $recordingField.SetValue($state,$previousRecording)
    $settings.UnlimitedStorage = $true
    if (!(Test-Allowed) -or (Test-Deferred)) {throw 'Unlimited did not release a stop'}
    $settings.StorageLimitAction = 'CleanUp'
    [void]$storage::EnsureStorageBelowLimit().GetAwaiter().GetResult()
    if (!(Test-Path -LiteralPath $video.Path)) {throw 'Unlimited deleted a file'}
    $settings.UnlimitedStorage = $false
    Assert-PrivateRoots
    Set-Usage (1GB+2048)
    $plan = $preview.Invoke($null,@(1,$true,$true))
    if ($plan.freed -ge $plan.required -or $plan.affected.Count -ne 1) {throw 'Invalid infeasible preview'}
    [void]$storage::EnsureStorageBelowLimit().GetAwaiter().GetResult()
    if (!(Test-Path -LiteralPath $video.Path)) {throw 'Impossible quota deleted a video'}

    foreach ($newLength in (1GB-$other-1),(1GB+2048)) {
        Set-Usage (1GB-$other+1)
        if ($preview.Invoke($null,@(1,$true,$true)).required -ne 1) {throw 'Expected one byte over limit'}
        $metadataGate = $files.GetField('MetadataWriteLock',$flags).GetValue($null)
        if (!$metadataGate.Wait(2000)) {throw 'Cannot acquire metadata gate'}
        try {
            $queued = $storage::EnsureStorageBelowLimit()
            if ($queued.IsCompleted) {throw 'Expected pending quota removal'}
            Set-Usage $newLength
        } finally { [void]$metadataGate.Release() }
        [void]$queued.GetAwaiter().GetResult()
        if (!(Test-Path -LiteralPath $video.Path)) {throw 'Stale quota deleted a recording after the plan changed'}
    }
    Set-Usage (1GB-$other+1)
    [void]$storage::EnsureStorageBelowLimit().GetAwaiter().GetResult()
    if ((Test-Path -LiteralPath $video.Path) -or !(Test-Path -LiteralPath $protected.Path) -or
        !(Test-Path -LiteralPath $filler)) {throw 'Automatic cleanup did not respect eligibility'}
    'Exact GiB boundary, stale and impossible quotas, unmanaged files, automatic cleanup, warning, stop, replay exclusions, emergency policy and retry passed.'
} finally {
    $recordingField.SetValue($state,$previousRecording)
    $field.SetValue($settings,$original)
    $settings.StorageLimit = $limit
    $settings.StorageLimitAction = $previousMode
    $settings.ExcludeReplayBufferFromStorageLimit = $oldExcluded
}
