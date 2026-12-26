# Invoked by test-media-safety.ps1 within its isolated profile.
Assert-PrivateRoots
$recorder = Get-BackendType 'Recorder.OBSService'
$receipt = Get-BackendType 'Media.InterruptedRecording'
$recovery = Get-BackendType 'Recorder.RecoveryService'
foreach ($name in '_bufferOutput','_output','_obsContext') {
    if ($recorder.GetField($name,$flags).GetValue($null)) { throw 'Real recorder in test process' }
}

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

# Saturate the diagnostic queue, verify immediate scoped failure and confirm a
# stop still waits for the webcam even after the main replay has signalled.
$queue = $recorder.GetField('_logChannel',$flags).GetValue($null)
$log = $recorder.GetMethod('ReceiveObsLog',$flags)
$armed = $recorder.GetField('_activeReplaySave',$flags)
$request = [Activator]::CreateInstance($armed.FieldType)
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
