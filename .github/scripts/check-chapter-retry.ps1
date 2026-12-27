# Called with the isolated profile from test-media-safety. No clipboard access
# or upload is needed to exercise the exact gate used by those actions.
Assert-PrivateRoots
$embed = Get-BackendType 'Media.EmbeddedMetadataService'
$prepare = $embed.GetMethod('PrepareShareAsync',$flags)
$ack = $embed.GetMethod('AcknowledgeAsync',$flags)
$item = New-TestVideo 'retry-chapters'
$source = $state.Content | Where-Object Id -eq $item.Id
function Read-Details {
    [Text.Json.JsonSerializer]::Deserialize([string][IO.File]::ReadAllText($item.Metadata),$source.GetType())
}
function Add-Marker([int]$Number) {
    $msg = ConvertTo-Message @{ContentId=$item.Id;Id=$Number;TimeUs=($Number*100000);Type='Manual'}
    [void]$files::HandleAddBookmark($msg).GetAwaiter().GetResult()
}
function Confirm-Embedded([int]$Count) {
    $inFile = $embed::ReadAsync($item.Path).GetAwaiter().GetResult()
    if (!$inFile -or $inFile.Bookmarks.Count -ne $Count -or (Read-Details).PendingChapterRevision) {
        throw 'MP4 and the saved revision differ'
    }
}
Confirm-Embedded 0
$locked = [IO.File]::Open($item.Path,'Open','Read','Read')
try {
    Add-Marker 1
    $first = Read-Details
    $rev = $first.PendingChapterRevision
    if (!$rev) { throw 'Edit not recorded durably' }
    Add-Marker 2
    [void]$ack.Invoke($null,@($first.PSObject.BaseObject,$rev)).GetAwaiter().GetResult()
    $pending = Read-Details
    if (!$pending.PendingChapterRevision -or $pending.PendingChapterRevision -eq $rev) { throw 'A stale completion lost the next edit' }
    $success = $true
    try { [void]$prepare.Invoke($null,@($source.PSObject.BaseObject)).GetAwaiter().GetResult() }
    catch { $success = $false }
    # PrepareShareAsync drains this video's writes only. Other videos can still be editing their chapters.
    if ($success -or !(Read-Details).PendingChapterRevision -or $embed.GetField('_pending',$flags).GetValue($null).ContainsKey($item.Id)) {
        throw 'A stale copy was allowed or the pending revision was lost'
    }
} finally { $locked.Dispose() }

# Reconstruct the job using only the on-disk revision, as at startup.
[void]$loader::LoadContentFromFolderIntoState($false,$false).GetAwaiter().GetResult()
[void]$embed::FlushAsync($item.Id).GetAwaiter().GetResult()
Confirm-Embedded 2
Add-Marker 3
[void]$prepare.Invoke($null,@($source.PSObject.BaseObject)).GetAwaiter().GetResult()
Confirm-Embedded 3
[IO.File]::Move($item.Path,"$($item.Path).saved")
& $ffmpeg -nostdin -loglevel error -f lavfi -i 'color=c=red:r=2:s=48x48:d=1' -c:v libx264 $item.Path
if ($LASTEXITCODE) {throw 'Cannot create replacement'}
$before = (Get-FileHash -LiteralPath $item.Path).Hash
$success = $true
try { [void]$prepare.Invoke($null,@($source.PSObject.BaseObject)).GetAwaiter().GetResult() }
catch { $success = $false }
if ($success -or $before -ne (Get-FileHash -LiteralPath $item.Path).Hash) { throw 'A replacement was modified or shared' }
Write-Output 'Latest edit persisted across a lost worker, stale completions, blocked sharing and immediate retry passed.'
