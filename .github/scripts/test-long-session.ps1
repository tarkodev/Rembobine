#Requires -Version 7.6
# Pass the published Windows DLL and put ffmpeg on PATH.
param([Parameter(Mandatory)][string]$AssemblyPath)

$ErrorActionPreference = 'Stop'
$assembly = [Reflection.Assembly]::LoadFrom((Resolve-Path -LiteralPath $AssemblyPath).Path)
$service = $assembly.GetType('Segra.Backend.Media.FFmpegService', $true)
$cases = @{
    '00:01:02.30' = '00:01:02.3000000'
    '23:59:59.99' = '23:59:59.9900000'
    '24:00:00' = '1.00:00:00'
    '27:12:55.82' = '1.03:12:55.8200000'
    '100:00:01.1234567' = '4.04:00:01.1234567'
    '12:60:00.00' = '00:00:00'
    '300000000:00:00.00' = '00:00:00'
    'N/A' = '00:00:00'
}
foreach ($case in $cases.GetEnumerator()) {
    $duration = $service::ExtractDuration("  Duration: $($case.Key), start: 0.000000, bitrate: N/A")
    if ($duration.ToString('c') -ne $case.Value) {
        throw "Unexpected duration for $($case.Key): $duration (expected $($case.Value))"
    }
}

$ffmpeg = (Get-Command ffmpeg -CommandType Application | Select-Object -First 1).Source
$previous = [Environment]::CurrentDirectory
$fixture = [IO.Directory]::CreateTempSubdirectory('rembobine-long-session-').FullName
try {
    [Environment]::CurrentDirectory = [IO.Path]::GetDirectoryName($ffmpeg)
    $video = Join-Path $fixture 'long.mp4'
    $thumbnail = Join-Path $fixture 'thumbnail.jpeg'
    $pixel = Join-Path $fixture 'luma.raw'
    # One frame per hour. A seek that wraps at midnight always lands on black.
    $source = "color=black:s=64x36:r=1/3600:d=194400,drawbox=w=iw:h=ih:color=white:t=fill:enable='gte(t,86400)'"
    & $ffmpeg -nostdin -loglevel error -f lavfi -i $source -c:v libx264 -bf 0 -g 1 -video_track_timescale 1000 $video
    if ($LASTEXITCODE) { throw 'Failed to create a 54-hour test video' }
    $duration = $service::GetVideoDuration($video, 1, 0).GetAwaiter().GetResult()
    if ($duration.TotalHours -ne 54) { throw "Expected 54 hours, got $duration" }
    [void]$service::CreateThumbnailFile($video, $thumbnail, 64, 6).GetAwaiter().GetResult()
    & $ffmpeg -nostdin -loglevel error -i $thumbnail -vf 'scale=1:1,format=gray' -frames:v 1 -f rawvideo $pixel
    if ($LASTEXITCODE -or [IO.File]::ReadAllBytes($pixel)[0] -lt 200) { throw 'Expected a white thumbnail after hour 24' }
    Write-Host 'Long-session durations and thumbnail seek passed.'
} finally {
    [Environment]::CurrentDirectory = $previous
    if ([IO.Path]::GetDirectoryName($fixture) -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -and
        [IO.Path]::GetFileName($fixture).StartsWith('rembobine-long-session-')) {
        Remove-Item -LiteralPath $fixture -Recurse -Force
    }
}
