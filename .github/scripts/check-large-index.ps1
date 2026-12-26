# Called with the temporary profile and generated media of test-long-session.ps1.
# Extend a real movie index with a free box. The media offsets stay unchanged
# because the generated file has moov at the end.
$reader = $assembly.GetType('Segra.Backend.Media.Mp4BoxReader',$true)
$shortMovie = Join-Path $fixture 'small-index.mp4'
$largeMovie = Join-Path $fixture 'large-index.mp4'
& $ffmpeg -nostdin -loglevel error -f lavfi -i 'testsrc2=s=64x36:r=60:d=6' -f lavfi -i 'sine=d=6:r=44100' -map 0:v:0 -map 1:a -map 1:a -c:v libx264 -threads:v 1 -g 60 -bf 3 -c:a aac $shortMovie
if ($LASTEXITCODE) { throw 'Cannot create sample tables' }
$compact = [IO.File]::ReadAllBytes($shortMovie)
$ascii = [Text.Encoding]::ASCII.GetString($compact)
$moovStart = $ascii.LastIndexOf('moov') - 4
$stssStart = $ascii.LastIndexOf('stss') - 4
if ($moovStart -lt $ascii.IndexOf('mdat') -or $stssStart -lt $moovStart) { throw 'Expected a movie index with keyframes at EOF' }
$extra = New-ClockBox 'free' ([byte[]]::new(8MB))
$large = [byte[]]::new($compact.Length + $extra.Length)
$compact.CopyTo($large,0)
$extra.CopyTo($large,$compact.Length)
Set-U32 $large $moovStart ($large.Length - $moovStart)
[IO.File]::WriteAllBytes($largeMovie,$large)

function Read-TestIndex([string]$File) {
    $info = $reader::ReadVideoInfoAsync($File).GetAwaiter().GetResult()
    $audio = $reader::ReadAudioTrackNamesAsync($File,$true).GetAwaiter().GetResult()
    $fmt = $reader::ReadStreamFormatsAsync($File).GetAwaiter().GetResult()
    $keys = $reader::ReadKeyframeTimesAsync($File).GetAwaiter().GetResult()
    if (!$fmt -or $info.Duration.TotalSeconds -ne 6 -or $info.Width -ne 64 -or $info.Height -ne 36 -or
        $info.Codec -ne 'h264' -or $keys.Length -lt 6 -or $audio.Count -ne 2) { throw "Incomplete probe of $File" }
    return (@($info.Duration,$info.Codec,$info.Width,$info.Height,($keys -join ','),($audio -join ','),
        [Convert]::ToHexString($fmt.Video),[Convert]::ToHexString($fmt.Audio)) -join '|')
}
if ((Read-TestIndex $shortMovie) -ne (Read-TestIndex $largeMovie)) { throw 'The compact and large index disagree' }
$baseline = [GC]::GetTotalAllocatedBytes($true)
[void]$reader::ReadVideoInfoAsync($largeMovie).GetAwaiter().GetResult()
[void]$reader::ReadKeyframeTimesAsync($largeMovie).GetAwaiter().GetResult()
if (([GC]::GetTotalAllocatedBytes($true) - $baseline) -ge 5MB) { throw 'Probe allocated a whole MP4 index' }
foreach ($pair in @(@($shortMovie,$compact),@($largeMovie,$large))) {
    Set-U32 $pair[1] ($stssStart + 12) 100001
    [IO.File]::WriteAllBytes($pair[0],$pair[1])
    if ($null -ne $reader::ReadKeyframeTimesAsync($pair[0]).GetAwaiter().GetResult()) { throw 'Invalid keyframe count accepted' }
}
Write-Output 'Bounded movie index probes, dual audio, decoder configuration, keyframe parity and malformed tables passed.'
