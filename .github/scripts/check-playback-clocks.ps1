# Called with the isolated profile and the synthetic 32-hour audio timing table
# from test-long-session.ps1. The media listener lives in that child process.
function New-ClockBox([string]$Kind,[byte[]]$Payload) {
    $box = [byte[]]::new(8 + $Payload.Length)
    Set-U32 $box 0 $box.Length
    [Text.Encoding]::ASCII.GetBytes($Kind).CopyTo($box,4)
    $Payload.CopyTo($box,8)
    return ,$box
}

$clockFile = Join-Path $folder 'legacy.mp4'
$handler = [byte[]]::new(12)
[Text.Encoding]::ASCII.GetBytes('soun').CopyTo($handler,8)
$sz = [byte[]]::new(12)
Set-U32 $sz 8 4961250
$mv = [byte[]]::new(100)
Set-U32 $mv 12 1000
Set-U32 $mv 16 115200000
$stbl = New-ClockBox 'stbl' ((New-ClockBox 'stsz' $sz) + (New-ClockBox 'stts' $stts))
$mdia = New-ClockBox 'mdia' ((New-ClockBox 'hdlr' $handler) + (New-ClockBox 'mdhd' $audio) + (New-ClockBox 'minf' $stbl))
$movie = New-ClockBox 'moov' ((New-ClockBox 'mvhd' $mv) + (New-ClockBox 'trak' $mdia))
$raw = [byte[]]((New-ClockBox 'mdat' ([byte[]]@(1,2,3,4))) + $movie)
[IO.File]::WriteAllBytes($clockFile,$raw)
$expected = [byte[]]$raw.Clone()
$pos = [Text.Encoding]::ASCII.GetString($raw).IndexOf('mdhd') + 4 + 24
[Array]::Copy($updated,24,$expected,$pos,8)

$entry = [Activator]::CreateInstance($assembly.GetType('Segra.Backend.Core.Models.Content',$true))
$entry.FilePath = $clockFile
$entry.Duration = [TimeSpan]::FromHours(32)
$state.Content.Add($entry)
$server = $assembly.GetType('Segra.Backend.Api.ContentServer',$true)
$server::StartServer()
$port = $server.GetProperty('Port',$flags).GetValue($null)
$endpoint = "http://localhost:$port/api/content?input=" + [Uri]::EscapeDataString($clockFile)
$client = [Net.Http.HttpClient]::new()
$client.Timeout = [TimeSpan]::FromSeconds(10)

function Assert-PlaybackRange([string]$Header,[int]$Status,[byte[]]$ExpectedBytes,[switch]$Original) {
    $uri = if ($Original) { $endpoint } else { "$endpoint&playback=1" }
    $request = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Get,$uri)
    try {
        if ($Header) { [void]$request.Headers.TryAddWithoutValidation('Range',$Header) }
        $reply = $client.Send($request)
        try {
            if ([int]$reply.StatusCode -ne $Status) { throw "Unexpected HTTP status $($reply.StatusCode) for $Header" }
            if ($Status -lt 400) {
                $actual = $reply.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
                if ([Convert]::ToHexString($actual) -ne [Convert]::ToHexString($ExpectedBytes)) { throw "Wrong bytes for $Header" }
            }
        } finally { $reply.Dispose() }
    } finally { $request.Dispose() }
}

try {
    Assert-PlaybackRange '' 200 $raw -Original
    Assert-PlaybackRange '' 200 $expected
    Assert-PlaybackRange "bytes=$($pos+3)-$($pos+3)" 206 $expected[($pos+3)..($pos+3)]
    Assert-PlaybackRange "bytes=0-$($pos+2)" 206 $expected[0..($pos+2)]
    Assert-PlaybackRange "bytes=-$($expected.Length - $pos)" 206 $expected[$pos..($expected.Length-1)]
    Assert-PlaybackRange "bytes=$($pos+3)-999999" 206 $expected[($pos+3)..($expected.Length-1)]
    Assert-PlaybackRange 'bytes=1000-' 416
    Assert-PlaybackRange 'bytes=-0' 416
    Assert-PlaybackRange 'bytes=3-2' 416
    # HTTP.sys may reject malformed syntax before it reaches the listener.
    if ($server.GetMethod('TryVideoRange',$flags).Invoke($null,@('bytes=a-b',[long]$raw.Length,0L,0L))) {
        throw 'Malformed range was accepted'
    }
    Assert-PlaybackRange 'bytes=1-2,3-4' 416
    Assert-PlaybackRange '' 200 $raw -Original
    if ([Convert]::ToHexString([IO.File]::ReadAllBytes($clockFile)) -ne [Convert]::ToHexString($raw)) { throw 'Player touched a source' }
    $entry.IsImported = $true
    Assert-PlaybackRange '' 200 $raw
    $entry.IsImported = $false
    $raw[-1] = 1 # different stts delta, no exact wrap
    [IO.File]::WriteAllBytes($clockFile,$raw)
    [IO.File]::SetLastWriteTimeUtc($clockFile,[DateTime]::UtcNow.AddMinutes(-1))
    Assert-PlaybackRange '' 200 $raw
    [IO.File]::WriteAllBytes($clockFile,$raw[0..($pos+3)])
    Assert-PlaybackRange '' 200 $raw[0..($pos+3)]
    Write-Output 'Legacy audio clock, raw stream, partial and suffix requests, changed and truncated files passed.'

    # Reopening a growing file changes offsets. A late byte range from the old player
    # must not be answered with the new index, or leak into a copy of the raw file.
    $growing = $rec.CurrentFile.Item1
    [IO.File]::WriteAllBytes($growing,[byte[]]@(1,2,3,4))
    $index = [Activator]::CreateInstance($live)
    $index.SourcePath = $growing
    $index.Header = [byte[]]@(55,56,57)
    $index.DataLength = 4
    $live::Current = $index
    $snap.FilePath = $growing
    $endpoint = "http://localhost:$port/api/content?input=" + [Uri]::EscapeDataString($growing)
    $rawSource = $endpoint
    Assert-PlaybackRange '' 200 ([byte[]]@(1,2,3,4)) -Original
    $endpoint = "$rawSource&live=$($snap.Id)"
    Assert-PlaybackRange 'bytes=1-4' 206 ([byte[]]@(56,57,1,2)) -Original
    $endpoint = "$rawSource&live=live-obsolete"
    Assert-PlaybackRange 'bytes=1-4' 410 @() -Original
    $live::Current = $null
    Write-Output 'Live ranges, raw download and stale snapshot rejection passed.'
} finally {
    $client.Dispose()
    [void]$state.Content.Remove($entry)
}
