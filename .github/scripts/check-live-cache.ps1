# Run inside test-media-safety.ps1, with a private cache and generated MP4s.
$objects = [Reflection.BindingFlags]'Public,NonPublic,Instance'
$live = Get-BackendType 'Media.LiveMp4'
$job = Get-BackendType 'Media.ContentService+LiveWaveform'
$worker = $job.GetField('_work',$objects)
$field = $messages.GetField('_snapshotWaveform',$flags)
$release = $messages.GetMethod('ReleaseClosedSnapshot',$flags)
$view = $messages.GetMethod('HandleVideoViewState',$flags)
$start = $job.GetConstructors($objects)[0]
$snap = [Activator]::CreateInstance((Get-BackendType 'Core.Models.Content'))
$snap.Id = 'live-' + [guid]::NewGuid().ToString()
$snap.FilePath = $sample
$snap.Type = $session
$index = [Activator]::CreateInstance($live)
$index.SourcePath = $sample
$index.Header = [byte[]]::new(1MB)
$live::Current = $index
$messages.GetProperty('LiveContent').SetValue($null,$snap)
[void]$view.Invoke($null,@([string]$sample,$true))
$fixtureWave = $folders::GetWaveformFilePath($session,$snap.Id)
$neighbor = $folders::GetWaveformFilePath($session,'live-other-player')
$waveJob = $start.Invoke(@($snap))
$field.SetValue($null,$waveJob)
[void]$worker.GetValue($waveJob).GetAwaiter().GetResult()
if (![IO.File]::Exists($fixtureWave)) { throw 'No live waveform published' }
[IO.File]::WriteAllText($neighbor,'keep')
[void]$release.Invoke($null,@())
if (!$live::Current -or ![IO.File]::Exists($fixtureWave)) { throw 'Index reclaimed while playing' }
[void]$view.Invoke($null,@([string]$sample,$false))
[void]$release.Invoke($null,@())
$limit = [datetime]::UtcNow.AddSeconds(3)
while ([IO.File]::Exists($fixtureWave) -and [datetime]::UtcNow -lt $limit) { [Threading.Thread]::Sleep(10) }
if ($live::Current -or $field.GetValue($null) -or [IO.File]::Exists($fixtureWave) -or
    [IO.File]::ReadAllText($neighbor) -ne 'keep' -or $messages::LiveContent.Id -ne $snap.Id) {
    throw 'The preview index or its waveform outlived the player, or an unrelated cache was affected'
}
# Close while a job is queued. A different file taking the old cache name must survive too.
$slots = $files.GetField('WaveformSlots',$flags).GetValue($null)
if (!$slots.Wait(5000)) { throw 'No first waveform slot' }
try {
    if (!$slots.Wait(5000)) { throw 'No second waveform slot' }
    try {
        $waveJob = $start.Invoke(@($snap))
        $progress = $files.GetField('WaveformProgress',$flags).GetValue($null)
        $limit = [datetime]::UtcNow.AddSeconds(5)
        while (!$progress.Count -and [datetime]::UtcNow -lt $limit) { [Threading.Thread]::Sleep(10) }
        if (!$progress.Count) { throw 'Expected a queued waveform' }
        $stop = $job.GetMethod('ReleaseAsync',$objects).Invoke($waveJob,@())
        if (!$stop.Wait(2000) -or [IO.File]::Exists($fixtureWave)) { throw 'Queue ignored preview close' }
    } finally { [void]$slots.Release() }
} finally { [void]$slots.Release() }
$waveJob = $start.Invoke(@($snap))
[void]$worker.GetValue($waveJob).GetAwaiter().GetResult()
if (![IO.File]::Exists($fixtureWave)) { throw 'No replacement test cache' }
[IO.File]::WriteAllText($fixtureWave,'different')
[void]$job.GetMethod('ReleaseAsync',$objects).Invoke($waveJob,@()).GetAwaiter().GetResult()
if ([IO.File]::ReadAllText($fixtureWave) -ne 'different') { throw 'A replaced waveform was deleted' }

$messages.GetProperty('LiveContent').SetValue($null,$null)
Write-Output 'Live index retention, targeted release, cancellation and replacement guards passed.'
