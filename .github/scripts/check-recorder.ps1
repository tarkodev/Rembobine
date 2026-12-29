# Invoked by test-media-safety.ps1 within its isolated profile.
Assert-PrivateRoots
$recorder = Get-BackendType 'Recorder.OBSService'
$receipt = Get-BackendType 'Media.InterruptedRecording'
$recovery = Get-BackendType 'Recorder.RecoveryService'
foreach ($name in '_bufferOutput','_output','_obsContext') {
    if ($recorder.GetField($name,$flags).GetValue($null)) { throw 'Real recorder in test process' }
}

$presetService = Get-BackendType 'Core.PresetsService'
foreach ($amd in $false,$true) {
    $limits = $presetService.GetMethod('PresetMaxBitrates', $flags).Invoke($null, @($amd))
    $expectedLimits = if ($amd) { @(20, 50, 90) } else { @(15, 40, 70) }
    if ($limits['low'] -ne $expectedLimits[0] -or $limits['standard'] -ne $expectedLimits[1] -or
        $limits['high'] -ne $expectedLimits[2]) { throw 'Incorrect replay bitrate ceilings' }
    foreach ($preset in 'low','standard') {
        $resolved = $presetService::GetVideoPresetValues($preset, $amd)
        if ($limits[$preset] -ne $resolved.MaxBitrate -or $resolved.RateControl -ne 'VBR') {
            throw 'Preset memory estimate differs from encoder settings'
        }
    }
}
if ($state.PresetMaxBitrates['standard'] -ne $presetService::GetVideoPresetValues('standard',
    $presetService::IsAmdEncoder($settings.Codec)).MaxBitrate) { throw 'Wrong preset rates in app state' }
Write-Output 'Replay estimates and encoder preset limits agree for AMD and other codecs.'

$route = $recorder.GetMethod('UseDesktopAudio',$flags)
$mode = Get-BackendType 'Core.Models.AudioOutputMode'
foreach ($choice in [Enum]::GetValues($mode)) {
    foreach ($connected in $false,$true) {
        foreach ($allow in $false,$true) {
            $when = !$connected -and ($choice -eq $mode::All -or $allow)
            if ($route.Invoke($null,@($choice,$connected,$allow)) -ne $when) { throw 'Incorrect desktop fallback policy' }
        }
    }
}
if ($IsWindows) {
    $preview = Get-BackendType 'Recorder.RecordingPreviewService'
    $show = $preview.GetMethod('SetVisible',$flags)
    $subscription = $preview.GetField('_subscription',$flags)
    # No OBS context in this process. A hidden preview must never try to create one.
    $show.Invoke($null,@($false,20L))
    $preview::OnRecordingStarted(60)
    try {
        $preview::Toggle()
        $show.Invoke($null,@($true,19L))
        if (!$preview::IsEnabled -or $subscription.GetValue($null) -or $preview.GetField('_visible',$flags).GetValue($null)) {
            throw 'A stale visibility update restarted an invisible preview'
        }
        $preview::Toggle()
        if ($preview::IsEnabled) { throw 'Preview could not be disabled while hidden' }
    } finally { $preview::OnRecordingStopped() }
    Write-Output 'Preview toggle, stale visibility guards and subscription-free hidden state passed.'
}
$metrics = Get-BackendType 'Recorder.RecordingPerformance'
if ($metrics::Delta(13,17) -ne 4 -or $metrics::Delta(13,2) -ne 2 -or $metrics::Delta(13,13) -ne 0) {
    throw 'Frame counters leaked previous sessions or wrapped on reset'
}
if ($IsWindows -and ($metrics::Utilization(550,150,50,100) -ne 10 -or
    $null -ne $metrics::Utilization(550,150,550,100) -or $null -ne $metrics::Utilization(550,5,50,100) -or
    $null -ne $metrics::Utilization(550,610,50,100))) {throw 'GPU usage mixed counter resets with real samples'}
$activity = [Activator]::CreateInstance((Get-BackendType 'Games.DetectionActivity'),@(0L))
for ($i=0; $i -lt 10000; $i++) {
    $activity.ProcessStarted()
    $activity.ForegroundChanged()
    $activity.ExcludedDescription()
}
$activity.ExcludedPath()
$activity.ManualOnly()
if ($activity.TakeSummary(299999L)) {throw 'Detection emitted a summary before five minutes'}
$summary = $activity.TakeSummary(300000L)
if ($summary -notmatch 'starts=10000 focus=10000 excludedByPath=1 excludedByDescription=10000 disabledBySetting=1' -or
    $activity.TakeSummary(600000L)) {throw 'Detection lost counts or kept logging empty intervals'}
$activity.ProcessStarted()
if ($activity.TakeSummary(900000L) -notmatch 'starts=1 focus=0 excludedByPath=0 excludedByDescription=0 disabledBySetting=0') {
    throw 'Previous detection counts leaked into the next summary'
}
'Repeated focus, process and filter events were aggregated without empty or duplicate reports.'
if ($IsWindows) {
    $watch = Get-BackendType 'Games.GameDetectionService'
    $pending = $watch.GetField('_waitingForWindow',$flags).GetValue($null)
    $offer = $watch.GetMethod('WaitForGameWindow',$flags)
    $take = $watch.GetMethod('TakeReadyGame',$flags)
    $live = [Collections.Generic.HashSet[int]]::new()
    foreach ($fake in 2147483601,2147483603,2147483605) {
        [void]$live.Add($fake)
        $offer.Invoke($null,@($fake,'X:/fixture/helper.exe'))
    }
    $request = $pending[2147483601]
    $offer.Invoke($null,@(2147483601,'X:/Fixture/Helper.exe'))
    if (!$request -or !$request.Equals($pending[2147483601])) {throw 'Duplicate offer reset the window wait'}
    $offer.Invoke($null,@(2147483601,'X:/fixture/other.exe'))
    if ($pending[2147483601].Path -ne 'X:/fixture/other.exe') {throw 'Reused process retained the old executable'}
    $started = [Diagnostics.Stopwatch]::StartNew()
    if ($take.Invoke($null,@(,$live)) -or $pending.Count -ne 3 -or $state.PreRecording -or $started.Elapsed.TotalSeconds -ge 5) {
        throw 'Windowless helpers reserved the recorder or blocked the poll'
    }
    $live.Clear()
    if ($take.Invoke($null,@(,$live)) -or $pending.Count) {throw 'Exited helpers left stale window requests'}
    'Windowless helper PIDs stayed independent and released without holding OBS.'
}

$signal = [Activator]::CreateInstance((Get-BackendType 'Recorder.BlackFrameMonitor'))
foreach ($ms in 0,5000,10000) {
    if ($signal.Observe($true,$ms)) {throw 'Loading screen triggered an alert'}
}
if ($signal.Observe($null,15000) -or $signal.Observe($true,20000) -or $signal.Observe($true,40000)) {
    throw 'Missing or sparse samples counted as continuous black'
}
foreach ($ms in 45000,50000) {
    if ($signal.Observe($true,$ms)) {throw 'Early black warning'}
}
if (!$signal.Observe($true,55000) -or !$signal.Active -or $signal.Observe($true,60000)) {
    throw 'Sustained black was missed or retried twice'
}
[void]$signal.Observe($false,65000)
if (!$signal.Active) {throw 'A single flash cleared the warning'}
[void]$signal.Observe($false,70000)
if ($signal.Active) {throw 'Black warning did not clear'}
foreach ($ms in 75000,80000,85000,90000) {
    if ($signal.Observe($true,$ms)) {throw 'Rapidly repeating black triggered a second warning'}
}
if (!$signal.RefreshDue) {throw 'Alert cooldown also disabled source recovery'}
[void]$signal.Observe($false,95000)
[void]$signal.Observe($false,100000)
foreach ($ms in 180000,185000,190000) { [void]$signal.Observe($true,$ms) }
if (!$signal.Observe($true,195000)) {throw 'A later blackout was ignored'}
if (!$signal.RefreshDue -or $signal.Attempts) {throw 'Initial recovery did not become eligible'}
foreach ($ms in 200000,205000,210000) {
    if ($signal.Observe($true,$ms) -or !$signal.RefreshDue -or $signal.Attempts) {
        throw 'A missing window consumed an attempt or showed a duplicate warning'
    }
}
$signal.Refreshed(210000)
$now=210000
foreach ($delay in 20000,60000,120000,300000,300000) {
    $deadline=$now+$delay
    do {
        $now+=5000
        if ($signal.Observe($true,$now) -or $signal.RefreshDue -ne ($now -eq $deadline)) {
            throw "Repeated black did not respect retry backoff at $now"
        }
    } while ($now -lt $deadline)
    if ($delay -ne 300000 -or $signal.Attempts -lt 5) { $signal.Refreshed($now) }
}
foreach ($gap in $null,$false) {
    $now+=5000
    [void]$signal.Observe($gap,$now)
    if ($signal.RefreshDue) {throw 'A missing frame or flash caused a stale retry'}
    foreach ($n in 1..4) {
        $now+=5000
        if ($signal.Observe($true,$now) -or $signal.RefreshDue -ne ($n -eq 4)) {
            throw 'Retry did not require a fresh 15 seconds of black'
        }
    }
}
[void]$signal.Observe($false,($now+5000))
[void]$signal.Observe($false,($now+10000))
if ($signal.Active -or $signal.RefreshDue -or $signal.Attempts) {throw 'Recovered picture retained retry state'}
'Black picture checks passed for brief gaps, warning cooldown, late window, persistent loss, capped retries and recovery.'

$history = [Activator]::CreateInstance((Get-BackendType 'Media.LiveThumbnailService+History'))
$frame = [byte[]]@(1,2,3)
foreach ($now in 0,15000,30000,45000) { $history.Observe($frame,[NullString]::Value,$now) }
if ($history.Issue -ne 'unchanged' -or $history.Seconds -ne 45) { throw 'Identical preview warning missing' }
$history.Observe([byte[]]@(1,2,4),[NullString]::Value,60000)
if ($history.Issue -or $history.Seconds) { throw 'A moving preview still raised an alert' }
$history.Observe($null,'black',75000)
$history.Observe($null,'black',90000)
if ($history.Issue -ne 'black' -or $history.Seconds -ne 15 -or $history.Image) { throw 'Stale image or dark preview time' }
$history.Observe($null,'unavailable',105000)
if ($history.Seconds -or $history.Issue -ne 'unavailable') { throw 'Missing source mistaken for dark preview' }
$history.Observe($frame,[NullString]::Value,120000)
$history.Observe($frame,[NullString]::Value,240000)
if ($history.Issue -or $history.Seconds) { throw 'Hidden card time counted as a frozen preview' }
$history.ObserveFrame($frame, [NullString]::Value, 300000, [byte[]]@(10,20,30))
foreach ($n in 1,2,3) {
    $history.ObserveFrame([byte[]]@($n,1,7), [NullString]::Value, 300000+15000*$n, [byte[]]@((10+$n),20,30))
}
if ($history.Issue -ne 'unchanged' -or $history.Seconds -ne 45) { throw 'Rounding noise hid a frozen image' }
$history.ObserveFrame($frame, [NullString]::Value, 360000, [byte[]]@(14,20,30))
if ($history.Issue -or $history.Seconds) { throw 'A slow fade was mistaken for a frozen image' }
Write-Output 'Capture preview state, sampled durations, rounding noise and the desktop audio fallback matrix passed.'

# A stopped output may have a normal-looking index. Leave its source out of the
# catalog and copy its own markers only to a fully validated recovery.
$unverified = Join-Path $game 'force-stopped.mp4'
[IO.File]::Copy($sample,$unverified)
$before = (Get-FileHash -LiteralPath $unverified).Hash
$recording = [Activator]::CreateInstance((Get-BackendType 'Core.Models.Recording'))
$recording.StartTime = [datetime]::UtcNow.AddMinutes(-3)
$recording.Game = 'Example'
$recording.FilePath = $unverified
$recording.FileName = 'force-stopped.mp4'
$marker = [Activator]::CreateInstance((Get-BackendType 'Core.Models.Bookmark'))
$marker.Time = [timespan]::FromSeconds(1)
$recording.Bookmarks.Add($marker)
$receipt.GetMethod('Keep',$flags).Invoke($null,@($recording,'Unconfirmed output'))
if (!$receipt.GetMethod('IsPending',$flags).Invoke($null,@([string]$unverified))) { throw 'Failed to flag interrupted recording' }
$list = $recovery.GetMethod('FindOrphanedVideoFiles',$flags)
$item = $list.Invoke($null,@()) | Where-Object { [IO.Path]::GetFullPath($_.FilePath) -eq $unverified }
if (!$item -or $item.Embedded.Bookmarks.Count -ne 1) { throw 'Interrupted file or marker not detected' }
$pending = $recovery.GetField('_pendingRecoveries',$flags).GetValue($null)
$pending.Add('forced',$item)
[void]$recovery::HandleRecoveryConfirm((ConvertTo-Message @{recoveryId='forced';action='recover'})).GetAwaiter().GetResult()
$copy = $state.Content | Where-Object { $_.FileName -eq 'force-stopped (Recovered)' }
if ($pending.ContainsKey('forced') -or !$copy.ProtectFromCleanup -or $copy.Bookmarks.Count -ne 1 -or
    $copy.Bookmarks[0].Time.TotalSeconds -ne 1 -or (Get-FileHash -LiteralPath $unverified).Hash -ne $before) {
    throw 'The verified copy lost a marker or altered the unverified original'
}
[IO.File]::SetLastWriteTimeUtc($unverified,[datetime]::UtcNow.AddDays(-1))
if ($receipt.GetMethod('IsPending',$flags).Invoke($null,@([string]$unverified))) { throw 'Stale receipt trusted for changed file' }

# A blocked session sidecar must not lose either half of a recording.
Assert-PrivateRoots
$camFolder = [IO.Directory]::CreateDirectory((Join-Path $root 'Webcam')).FullName
$cameraPath = Join-Path $camFolder 'paired.mp4'
$sessionPath = Join-Path $game 'paired.mp4'
$cameraCollision = Join-Path $camFolder 'paired (Recovered).mp4'
[IO.File]::WriteAllText($cameraCollision,'other file')
[IO.File]::Copy($sample,$sessionPath)
[IO.File]::Copy($sample,$cameraPath)
$original = (Get-FileHash -LiteralPath $sample).Hash
$paired = [Activator]::CreateInstance((Get-BackendType 'Core.Models.Recording'))
$paired.StartTime = [datetime]::UtcNow.AddSeconds(-3)
$paired.EndTime = $paired.StartTime.AddSeconds(3)
$paired.Game = 'Example'
$paired.FileName = 'paired.mp4'
$paired.FilePath = $sessionPath
$paired.Bookmarks.Add($marker)
$paired.Webcam = [Activator]::CreateInstance((Get-BackendType 'Core.Models.WebcamLayer'))
$paired.Webcam.FilePath = $cameraPath
$paired.Webcam.Size = 27.5
$paired.Webcam.X = 14.5
$blockedCache = [IO.Directory]::CreateDirectory((Join-Path $fixture 'blocked-pair')).FullName
try {
    $settings.CacheFolder = $blockedCache
    $blocked = $folders::GetMetadataFolderPath($session)
    if (![IO.Path]::GetFullPath($blocked).StartsWith("$blockedCache\")) {throw 'Blocked directory escaped'}
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($blocked))
    [IO.File]::WriteAllText($blocked,'force a metadata error')
    [void]$recorder.GetMethod('FinishStoppedRecording',$flags).Invoke($null,@($paired,$false,$true)).GetAwaiter().GetResult()
    if ((Get-FileHash -LiteralPath $sessionPath).Hash -ne $original -or
        (Get-FileHash -LiteralPath $cameraPath).Hash -ne $original) {throw 'Original pair was altered after a catalog error'}
    $file = $list.Invoke($null,@()) | Where-Object FileName -eq 'paired.mp4'
    if (!$file -or !$file.Webcam.Synchronized -or $file.Webcam.Layer.Size -ne 27.5) {throw 'Camera information missing from recovery'}
    $journal = $receipt.GetMethod('ReceiptPath',$flags).Invoke($null,@([string]$sessionPath))
} finally { $settings.CacheFolder = $cache }
Assert-PrivateRoots
# Simulate a fresh launch with the receipt in a writable cache.
$destination = $receipt.GetMethod('ReceiptPath',$flags).Invoke($null,@([string]$sessionPath))
if (![IO.Path]::GetFullPath($destination).StartsWith("$cache\")) {throw 'Unexpected receipt path'}
[IO.File]::Copy($journal,$destination)
$file = $list.Invoke($null,@()) | Where-Object FileName -eq 'paired.mp4'
if (!$file) { throw 'Another recovery hid a different recording having identical bytes and timestamps' }
$pending.Add('paired',$file)
[void]$recovery::HandleRecoveryConfirm((ConvertTo-Message @{recoveryId='paired';action='recover'})).GetAwaiter().GetResult()
$restored = $state.Content | Where-Object FileName -eq 'paired (Recovered)'
if (!$restored -or $restored.Webcam.Size -ne 27.5 -or $restored.Webcam.X -ne 14.5 -or
    $restored.Bookmarks.Count -ne 1 -or $restored.Webcam.Offset -ne 0 -or
    [IO.Path]::GetFullPath($restored.Webcam.FilePath) -eq $cameraPath -or
    (Get-FileHash -LiteralPath $restored.Webcam.FilePath).Hash -ne $original -or
    (Get-FileHash -LiteralPath $cameraPath).Hash -ne $original -or
    [IO.File]::ReadAllText($cameraCollision) -ne 'other file') {throw "Recovery did not preserve the paired files. Found=$($null -ne $restored) camera=$($restored.Webcam | ConvertTo-Json -Compress) pending=$($pending.ContainsKey('paired'))"}

$lostBuffer = Join-Path $replays 'unconfirmed.mp4'
[IO.File]::Copy($sample,$lostBuffer)
$replayEnd = [datetime]::UtcNow.AddMinutes(-5)
$receipt.GetMethod('KeepReplay',$flags).Invoke($null,@($paired,[string]$lostBuffer,$replayEnd,$paired.Webcam,[string]$cameraPath))
$lost = $list.Invoke($null,@()) | Where-Object FileName -eq 'unconfirmed.mp4'
if (!$lost.Webcam.Synchronized -or $lost.Embedded.Bookmarks.Count -or $lost.ReplayEndedAt -ne $replayEnd) {throw 'Replay picked up unrelated session details'}
$pending.Add('camera-changed',$lost)
[IO.File]::SetLastWriteTimeUtc($cameraPath,[datetime]::UtcNow.AddDays(-1))
[void]$recovery::HandleRecoveryConfirm((ConvertTo-Message @{recoveryId='camera-changed';action='recover'})).GetAwaiter().GetResult()
$restoredReplay = $state.Content | Where-Object FileName -eq 'unconfirmed (Recovered)'
if (!$restoredReplay -or $restoredReplay.Webcam -or $restoredReplay.RecordingStartedAt + $restoredReplay.Duration -ne $replayEnd -or
    (Get-FileHash -LiteralPath $lostBuffer).Hash -ne $original -or (Get-FileHash -LiteralPath $cameraPath).Hash -ne $original) {
    throw 'Recovery adopted a stale camera, lost the replay clock or changed the originals'
}
if (!$restored.Webcam.LibraryFileIdentity) {throw 'No identity for the recovered camera'}
[IO.File]::WriteAllText($restored.Webcam.FilePath,'different recording')
if (!$files::DeleteContent($restored.FilePath,$session,$restored.Id,$false).GetAwaiter().GetResult() -or
    [IO.File]::ReadAllText($restored.Webcam.FilePath) -ne 'different recording' -or
    (Get-FileHash -LiteralPath $cameraPath).Hash -ne $original) {throw 'Video deletion removed another camera file'}
$exiting = $recorder.GetField('_isExiting',$flags)
$exiting.SetValue($null,$true)
try {
    if ($recorder::StartRecording('Test','Unknown',$true,$null,$true)) {throw 'New recording started during shutdown'}
} finally { $exiting.SetValue($null,$false) }
Write-Output 'Failed session metadata, independent camera copy, replay clock and stale camera rejection passed.'

# Saturate the diagnostic queue, verify immediate scoped failure and confirm a
# stop still waits for the webcam even after the main replay has signalled.
$queue = $recorder.GetField('_logChannel',$flags).GetValue($null)
$log = $recorder.GetMethod('ReceiveObsLog',$flags)
$armed = $recorder.GetField('_activeReplaySave',$flags)
$request = [Activator]::CreateInstance($armed.FieldType)
# Two real OBS saves in the same second used to target the exact same path.
# Keep the conventional public names without overwriting even a pre-existing file.
$replayCase = Join-Path $fixture 'rapid-replays'
[void][IO.Directory]::CreateDirectory($replayCase)
$second = '2026-02-02_15-59-43'
$existing = Join-Path $replayCase "$second.mp4"
[IO.File]::WriteAllText($existing,'pre-existing')
$another = [Activator]::CreateInstance($armed.FieldType)
$names = foreach ($save in $request,$another) {
    foreach ($isCamera in $false,$true) {
        $raw = Join-Path $replayCase ($save.Format($isCamera).Replace('%CCYY-%MM-%DD_%hh-%mm-%ss',$second) + '.mp4')
        if ([IO.File]::Exists($raw) -or $save.Owns($raw,!$isCamera) -or
            ($save -eq $another -and $request.Owns($raw,$isCamera))) { throw 'Save or camera collision' }
        [IO.File]::Copy($sample,$raw)
        $save.Publish($raw,$isCamera)
    }
}
if ($names.Count -ne 4 -or (Get-ChildItem -LiteralPath $replayCase -File).Count -ne 5 -or
    [IO.File]::ReadAllText($existing) -ne 'pre-existing' -or
    ![IO.File]::Exists((Join-Path $replayCase "$($second)_2.mp4")) -or
    ![IO.File]::Exists((Join-Path $replayCase "$($second)_replay_1.mp4"))) { throw 'Same-second saves lost a file' }
Write-Output 'Two same-second replays and their cameras retained all four files and a prior occupant.'
# A second shortcut during a clear must not queue a one-frame save.
$slot = $recorder.GetField('_replaySaveSemaphore',$flags).GetValue($null)
$reserve = $recorder.GetMethod('QueueReplaySave',$flags)
if (!$reserve.Invoke($null,@($true)).IsCompleted -or $null -ne $reserve.Invoke($null,@($true))) { throw 'Duplicate save admitted while clearing' }
$nextTurn = $reserve.Invoke($null,@($false))
if ($nextTurn.IsCompleted) { throw 'Overlapping replay bypassed the mux lock' }
[void]$slot.Release()
if (!$nextTurn.Wait(1000)) { throw 'Overlapping replay dropped' }
[void]$slot.Release()
if (!$reserve.Invoke($null,@($true)).IsCompleted) { throw 'New replay blocked after clear' }
[void]$slot.Release()
Write-Output 'Clearing prevents duplicate saves while overlapping replays still queue.'
$armed.SetValue($null,$request)
try {
    for ($i=0; $i -lt 4096; $i++) { $log.Invoke($null,@(300,'capture window no longer exists, terminating capture')) }
    $log.Invoke($null,@(300,'existing hook found'))
    $log.Invoke($null,@(300,"[ffmpeg muxer: 'simple_output'] Could not write packet for file"))
    if ($queue.Reader.Count -gt 2048 -or $request.Signal.Task.IsCompleted) { throw 'Diagnostic overflow or wrong muxer' }
    $log.Invoke($null,@(300,"[ffmpeg muxer: 'replay_buffer_output'] Could not write packet for file"))
    if (!$request.Signal.Task.IsCompleted -or !$request.FailureReason) { throw 'Mux failure blocked behind diagnostics' }
    $waiting = $recorder.GetMethod('WaitForInFlightReplaySaveAsync',$flags).Invoke($null,@())
    if ($waiting.IsCompleted) { throw 'Stop ignored the webcam muxer' }
    [void]$request.Muxed.TrySetResult()
    if (!$waiting.Wait(1000) -or !$waiting.Result) { throw 'Stop ignored mux confirmation' }
} finally { $armed.SetValue($null,$null) }

$commandLimit = $recorder.GetField('CommandTimeout',$flags).GetValue($null)
$exitLimit = $recorder.GetField('ExitTimeout',$flags).GetValue($null)
if ($commandLimit -le $exitLimit -or $exitLimit -le $recorder.GetField('ReplaySaveBackstop',$flags).GetValue($null)) { throw 'Shutdown deadlines out of order' }
$jobs = $recorder.GetField('_replayJobs',$flags)
$jobs.SetValue($null,1)
try {
    if ($recorder::TryStopRecording([timespan]::FromMilliseconds(100))) { throw 'Timed out replay catalog writer reported success' }
} finally { $jobs.SetValue($null,0) }
if (!$recorder::TryStopRecording([timespan]::FromSeconds(2))) { throw 'Idle shutdown failed' }

# The test peer owns a unique mutex. Never use the desktop app pipe or focus a window.
if ($IsWindows) {
    $quit = Get-BackendType 'Platform.Windows.WindowsQuitCommand'
    foreach ($code in 0,7) {
        $mutexName = 'RembobineFixture' + [guid]::NewGuid().ToString('N')
        $test = @"
            `$mutex = [Threading.Mutex]::new(`$true,'$mutexName')
            `$pipe = [IO.Pipes.NamedPipeServerStream]::new('$mutexName.Quit.' + [Diagnostics.Process]::GetCurrentProcess().SessionId)
            try {
                if (!`$pipe.WaitForConnectionAsync().Wait(12000)) { exit 3 }
                `$pipe.Write([BitConverter]::GetBytes([int]`$PID))
                if (`$pipe.ReadByte() -ne 1) { exit 4 }
                [Threading.Thread]::Sleep(160)
                exit $code
            } finally { `$pipe.Dispose(); `$mutex.Dispose() }
"@
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($test))
        $peer = Start-Process -FilePath (Join-Path $PSHOME 'pwsh.exe') -ArgumentList "-NoProfile -NoLogo -EncodedCommand $encoded" -WindowStyle Hidden -PassThru
        try {
            $deadline = [datetime]::UtcNow.AddSeconds(6)
            $mutex = $null
            while (![Threading.Mutex]::TryOpenExisting($mutexName,[ref]$mutex)) {
                if ($peer.HasExited -or [datetime]::UtcNow -gt $deadline) { throw 'Fixture did not start' }
                [Threading.Thread]::Sleep(20)
            }
            $mutex.Dispose()
            $status = $quit::RequestAsync($mutexName).GetAwaiter().GetResult()
            if (!$peer.HasExited -or $peer.ExitCode -ne $code -or (($status -eq 0) -ne ($code -eq 0))) { throw "Incorrect quit result $status for exit $code" }
        } finally { [void]$peer.WaitForExit(15000); $peer.Dispose() }
    }
}
Assert-PrivateRoots
Write-Output 'Interrupted sessions, critical logs, replay muxing deadlines and quit results passed.'
