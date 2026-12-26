# Called with the isolated cache, library and synthetic input from test-media-safety.ps1.
Assert-PrivateRoots
$encoding = Get-BackendType 'Media.ClipboardVideo'
$prepare = $encoding.GetMethod('PrepareAsync',$flags)
function New-TestCopy([string]$Path, [Nullable[int]]$Audio, [bool]$Confirmed=$false) {
    $job = $prepare.Invoke($null,@($Path,1,$Audio,$Confirmed,$null,[Threading.CancellationToken]::None))
    $job.GetAwaiter().GetResult()
}
$low = $encoding.GetMethod('MinimumTargetMiB',$flags)
$day = [TimeSpan]::FromHours(24)
if ($low.Invoke($null,@($day,$true)) -ne 1779 -or $low.Invoke($null,@($day,$false)) -ne 1085) {
    throw 'Wrong long recording size estimate'
}
$untouched = New-TestCopy $sample $null
if ($untouched.Path -ne $sample -or $untouched.Bytes -ne (Get-Item -LiteralPath $sample).Length) {
    throw 'A file already under the cap should not be re-encoded by default'
}

$inputVideo = Join-Path $fixture 'shared name.mp4'
& $ffmpeg -nostdin -loglevel error -f lavfi -i 'testsrc2=s=512x288:r=24:d=12' -f lavfi -i 'sine=frequency=600:d=12' -f lavfi -i 'anullsrc=r=44100:cl=mono:d=12' -map '0:v' -map '1:a' -map '2:a' -c:v libx264 -threads:v 2 -preset ultrafast -crf 15 -c:a aac $inputVideo
if ($LASTEXITCODE -or (Get-Item -LiteralPath $inputVideo).Length -le 1MB) { throw 'Bad clipboard source' }
$hash = (Get-FileHash -LiteralPath $inputVideo).Hash
$first = New-TestCopy $inputVideo 0
$previous = (Get-FileHash -LiteralPath $first.Path).Hash
$clipboardDir = [IO.Path]::GetDirectoryName($first.Path)
if ([IO.Path]::GetFullPath($clipboardDir) -ne (Join-Path $cache 'clipboard')) { throw 'Clipboard folder escaped' }
$neighbor = Join-Path $clipboardDir 'rb-not-owned.mp4'
$expired = Join-Path $clipboardDir "rb-$([guid]::NewGuid().ToString('N'))-old.mp4"
foreach ($path in $neighbor,$expired) {
    [IO.File]::Copy($first.Path,$path)
    [IO.File]::SetLastWriteTimeUtc($path,[DateTime]::UtcNow.AddDays(-2))
}
if ($IsWindows) { [IO.File]::SetLastWriteTimeUtc($first.Path,[DateTime]::UtcNow.AddDays(-2)) }
$reading = [IO.File]::Open($first.Path,'Open','Read','Read, Delete')
try {
    $second = New-TestCopy $inputVideo 1
    $silent = New-TestCopy $inputVideo -1
    $failed = $false
    try { [void](New-TestCopy $inputVideo 2) } catch { $failed = $true }
    if (!$failed -or $first.Path -eq $second.Path -or $second.Path -eq $silent.Path -or
        (Get-FileHash -LiteralPath $first.Path).Hash -ne $previous -or
        (Get-FileHash -LiteralPath $neighbor).Hash -ne $previous -or [IO.File]::Exists($expired) -or
        (Get-FileHash -LiteralPath $inputVideo).Hash -ne $hash) { throw 'A new or failed copy changed a prior file' }
} finally { $reading.Dispose() }
[IO.File]::SetLastWriteTimeUtc($first.Path,[DateTime]::UtcNow)
foreach ($result in $first,$second,$silent) {
    if ($result.Bytes -gt 1MB -or $result.Bytes -le 0 -or $result.Bytes -ne (Get-Item -LiteralPath $result.Path).Length) {
        throw 'Incorrect byte count for compressed clipboard output'
    }
    & $ffmpeg -nostdin -loglevel error -xerror -threads 1 -i $result.Path -map '0:v:0' -map '0:a?' -f null -
    if ($LASTEXITCODE) {throw 'Bad clipboard stream'}
    if ($result.AudioTrack -ge 0) {
        $pcm = Join-Path $fixture "verify-$($result.AudioTrack).pcm"
        & $ffmpeg -nostdin -loglevel error -i $result.Path -map '0:a:0' -ac 1 -ar 8000 -f s16le $pcm
        if ($LASTEXITCODE -or (Get-Item -LiteralPath $pcm).Length -lt 180000) {throw 'Missing clipboard audio'}
        [byte[]]$bytes = [IO.File]::ReadAllBytes($pcm)
        $zero = [Linq.Enumerable]::SequenceEqual[byte]($bytes,[byte[]]::new($bytes.Length))
        if ($zero -ne ($result.AudioTrack -eq 1)) {throw 'Incorrect audio track in clipboard video'}
    }
}
$longCopy = Join-Path $fixture 'long-copy.mp4'
& $ffmpeg -nostdin -loglevel error -f lavfi -i 'color=c=red:s=64x64:r=1:d=600' -f lavfi -i 'sine=sample_rate=11025:d=600' -c:v libx264 -threads:v 1 -c:a aac -b:a 32k $longCopy
if ($LASTEXITCODE) {throw 'Invalid long clipboard example'}
$review = New-TestCopy $longCopy $null
if ($review.ReviewMiB -ne 13 -or $review.Path -ne $longCopy) {throw 'No early size review'}
$couldNotFit = $false
try { [void](New-TestCopy $longCopy $null $true) }
catch { $couldNotFit = $_.Exception.ToString().Contains('Could not fit the complete video') }
if (!$couldNotFit -or (Get-ChildItem -LiteralPath $clipboardDir -Force -File -Filter '*.partial') -or
    (Get-ChildItem -LiteralPath $clipboardDir -Force -File).Count -ne 4) {
    throw 'An oversized copy published a partial movie or left scratch data'
}

# Cancel on a real FFmpeg progress event. A PowerShell script block cannot run on the output thread.
Add-Type -TypeDefinition @'
using System;
using System.Threading;
public static class ClipboardCancellationCheck {
    public static readonly CancellationTokenSource Stop = new CancellationTokenSource();
    public static readonly Action<int,int> OnProgress = (progress,attempt) => {
        if (progress > 0) Stop.Cancel();
    };
}
'@
$cancelled = $false
try {
    $job = $prepare.Invoke($null,@([string]$inputVideo,1,1,$false,[ClipboardCancellationCheck]::OnProgress,[ClipboardCancellationCheck]::Stop.Token))
    [void]$job.GetAwaiter().GetResult()
} catch { $cancelled = $_.Exception.GetBaseException() -is [OperationCanceledException]; if (!$cancelled) { throw } }
finally { [ClipboardCancellationCheck]::Stop.Dispose() }
if (!$cancelled -or (Get-ChildItem -LiteralPath $clipboardDir -Force -File).Count -ne 4 -or
    (Get-FileHash -LiteralPath $first.Path).Hash -ne $previous) {throw "Cancelled=$cancelled. Contents $((Get-ChildItem -LiteralPath $clipboardDir -Force -File).Name -join ', ')"}

# Exercise ordering without accessing the system clipboard.
$request = Get-BackendType 'Media.ClipboardService+CopyRequest'
$instanceFlags = [Reflection.BindingFlags]'Instance,NonPublic'
$start = $request.GetConstructors($instanceFlags)[0]
$token = $request.GetProperty('Token',$instanceFlags)
$one = $start.Invoke(@('slow'))
$two = $start.Invoke(@('newer'))
try {
    $request.GetMethod('Cancel',$flags).Invoke($null,@('slow'))
    if (!$token.GetValue($one).IsCancellationRequested -or $token.GetValue($two).IsCancellationRequested) {
        throw 'A slower request could replace a new copy'
    }
    $request.GetMethod('Cancel',$flags).Invoke($null,@('newer'))
    if (!$token.GetValue($two).IsCancellationRequested) {throw 'Cancel missed the selected request'}
} finally { $one.Dispose(); $two.Dispose() }
Assert-PrivateRoots
Write-Output 'Compressed copies passed byte limits, track choice, silence, expiry, cancellation and ordering without using the system clipboard.'
