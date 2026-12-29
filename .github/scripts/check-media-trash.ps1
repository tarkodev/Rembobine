# Invoked by test-media-safety. Never use the system Recycle Bin from CI.
Assert-PrivateRoots
$trash = Get-BackendType 'Media.MediaTrash'
$shots = Get-BackendType 'Media.ScreenshotService'
$read = $shots.GetMethod('RefreshLibrary',$flags,$null,[type[]]@([bool]),$null)
$settings.GameSubfolders = $true
$settings.SoundEffectsVolume = 0
$settings.CopyScreenshotsToClipboard = $false
$settings.ManualDeleteMode = 'Rembobine'
$settings.TrashRetentionDays = 7
function Get-TestTrash { $trash.GetMethod('List',$flags).Invoke($null,@()) }
function Get-TestTrashPreview([guid]$id) { $trash.GetMethod('ReadPreview',$flags).Invoke($null,@($id)) }
function Restore-TestItem([guid]$id) {
    [void]$trash.GetMethod('RestoreAsync',$flags).Invoke($null,@($id)).GetAwaiter().GetResult()
    [void]$loader::LoadContentFromFolderIntoState($false,$false).GetAwaiter().GetResult()
}
function Invoke-TestExpiry([datetime]$now) {
    [void]$trash.GetMethod('ExpireDue',$flags).Invoke($null,@($now,[Threading.CancellationToken]::None)).GetAwaiter().GetResult()
}
function Send-TestVideo($video) {
    if (!$files::DeleteContent($video.Path,$session,$video.Id,$false).GetAwaiter().GetResult()) { throw "Could not move $($video.Id)" }
}
function Assert-TestFailure([scriptblock]$action) {
    $caught = $false
    try { & $action } catch { $caught = $true }
    if (!$caught) { throw 'Expected a safe failure' }
}
function Get-TestUsage { $storage.GetMethod('CalculateLimitedSize',$flags).Invoke($null,@([string]$root)) }
try {
    $untouched = New-TestVideo 'trash-protected'
    $movie = New-TestVideo 'trash-pair'
    $camera = Join-Path $root 'Webcam' 'trash-pair.mp4'
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $camera))
    [IO.File]::Copy($movie.Path,$camera)
    $hash = (Get-FileHash -LiteralPath $movie.Path).Hash
    $info = Get-Content -LiteralPath $movie.Metadata -Raw | ConvertFrom-Json -AsHashtable
    $info.Title = 'Original title'
    $info.Webcam = @{FilePath=$camera;LibraryFileIdentity=$info.LibraryFileIdentity;Offset=3.25;Size=27.5}
    $info.Bookmarks = @(@{Id=81571;Type='ScreenshotSaved';MediaId='test-key';Time='00:00:01'})
    [IO.File]::WriteAllText($movie.Metadata, ($info | ConvertTo-Json -Depth 20))
    [void]$loader::LoadContentFromFolderIntoState($false,$false).GetAwaiter().GetResult()
    $before = Get-TestUsage
    $length = ([IO.FileInfo]$camera).Length
    $blocked = [IO.File]::Open($movie.Path, 'Open', 'Read', 'Read')
    try {
        if ($files::DeleteContent($movie.Path,$session,$movie.Id,$false).GetAwaiter().GetResult() -or
            !(Test-Path -LiteralPath $camera) -or (Get-TestTrash).Items.Count) { throw 'A lock stranded the webcam' }
    } finally { $blocked.Dispose() }
    $poster = $folders::GetThumbnailFilePath($session,$movie.Id)
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $poster))
    & $ffmpeg -nostdin -loglevel error -y -i $sample -frames:v 1 -c:v mjpeg $poster
    if ($LASTEXITCODE) {throw 'Cannot create test poster'}
    $posterHash = (Get-FileHash -LiteralPath $poster).Hash
    Send-TestVideo $movie
    $list = Get-TestTrash
    $pair = $list.Items[0]
    if ($list.Unreadable -or $list.Items.Count -ne 1 -or $pair.Title -ne 'Original title' -or
        ($pair.ExpiresUtc-$pair.DeletedUtc).TotalDays -ne 7 -or !$pair.HasWebcam -or !$pair.CanPurge -or
        $pair.Bytes -ne 2*$length -or (Get-TestUsage) -ne $before-2*$length -or
        (Test-Path -LiteralPath $movie.Path) -or (Test-Path -LiteralPath $camera) -or (Test-Path -LiteralPath $movie.Metadata)) {
        throw 'Incorrect pair, deadline, quota or byte count'
    }
    $pairDir = Join-Path $list.Folder $pair.Id.ToString('N')
    $preview = Get-TestTrashPreview $pair.Id
    if (!$pair.HasPreview -or $pair.DurationSeconds -le 0 -or $preview.ContentType -ne 'image/jpeg' -or
        [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([byte[]]$preview.Bytes)) -ne $posterHash) {
        throw 'Missing or incorrect cached preview'
    }
    $primaryLock = [IO.File]::Open((Join-Path $pairDir 'media.bin'), 'Open', 'Read', 'Read')
    try {
        Assert-TestFailure { $trash.GetMethod('Purge',$flags).Invoke($null,@($pair.Id,$null)) }
        if (!(Get-TestTrash).Items[0].CanPurge) { throw 'Locked original lost its webcam' }
    } finally { $primaryLock.Dispose() }
    # Both files remain restorable if the name is taken or a new file arrives at that path.
    [IO.File]::WriteAllText($camera, 'do not overwrite')
    Assert-TestFailure { Restore-TestItem $pair.Id }
    if ([IO.File]::ReadAllText($camera) -ne 'do not overwrite' -or (Test-Path -LiteralPath $movie.Path) -or
        !(Get-TestTrash).Items[0].CanPurge) { throw 'Restore clobbered an unrelated file' }
    [IO.File]::Delete($camera)
    Restore-TestItem $pair.Id
    $restored = $state.Content | Where-Object Id -eq $movie.Id
    if ((Get-FileHash -LiteralPath $movie.Path).Hash -ne $hash -or (Get-FileHash -LiteralPath $camera).Hash -ne $hash -or
        $restored.Webcam.Offset -ne 3.25 -or $restored.Bookmarks[0].Id -ne 81571 -or $restored.Title -ne 'Original title' -or
        (Get-TestTrash).Items.Count) { throw 'Restoring the original lost media or metadata' }
    Assert-TestFailure { Restore-TestItem $pair.Id }

    if (Get-TestTrashPreview $pair.Id) {throw 'Preview was still available after restoring the session'}
    $png = Join-Path $fixture 'trash-player-frame.png'
    & $ffmpeg -nostdin -loglevel error -ss 1.5 -i $sample -frames:v 1 -c:v png $png
    if ($LASTEXITCODE) { throw 'Cannot create PNG' }
    $frame = [IO.File]::OpenRead($png)
    try {
        $mark = $shots.GetMethod('SavePlayerFrameAsync',$flags).Invoke($null,@($frame,$frame.Length,'Example',
            [Threading.CancellationToken]::None,[string]$movie.Id,1.5,$null)).GetAwaiter().GetResult()
    } finally { $frame.Dispose() }
    [void]$read.Invoke($null,@($false))
    $shot = $state.Screenshots | Where-Object MediaId -eq $mark.MediaId
    [void]$shots.GetMethod('RenameSelection',$flags).Invoke($null,@([string]$shot.FilePath,'A saved frame',$shot.SelectionId))
    [void]$read.Invoke($null,@($false))
    $shot = $state.Screenshots | Where-Object MediaId -eq $mark.MediaId
    [void]$shots.GetMethod('DeleteAsync',$flags).Invoke($null,@([string]$shot.FilePath,$shot.SelectionId)).GetAwaiter().GetResult()
    $item = (Get-TestTrash).Items[0]
    if ($item.Kind -ne 'Screenshot' -or $item.Title -ne 'A saved frame' -or (Test-Path -LiteralPath $shot.FilePath)) {throw 'Bad screenshot receipt'}
    $preview = Get-TestTrashPreview $item.Id
    if (!$item.HasPreview -or $preview.ContentType -ne 'image/png' -or
        [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([byte[]]$preview.Bytes)) -ne (Get-FileHash -LiteralPath $png).Hash) {
        throw 'Screenshot preview did not match its saved frame'
    }
    Restore-TestItem $item.Id
    $again = $state.Screenshots | Where-Object MediaId -eq $mark.MediaId
    if (!$again.HasCustomTitle -or $again.Title -ne $shot.Title -or $again.SourceVideoId -ne $movie.Id -or
        (Get-FileHash -LiteralPath $again.FilePath).Hash -ne (Get-FileHash -LiteralPath $png).Hash -or
        !($state.Content | Where-Object Id -eq $movie.Id).Bookmarks.Where({$_.MediaId -eq $mark.MediaId})) {
        throw 'Screenshot lost its title, digest or link to the recording'
    }

    # A stale UI and an explicitly permanent request cannot bypass the saved policy.
    $stale = ConvertTo-Message @{Ids=@($untouched.Id);DeleteMode='Permanent';TrashDays=7}
    [void]$messages::HandleDeleteMultipleContent($stale).GetAwaiter().GetResult()
    if (!(Test-Path -LiteralPath $untouched.Path)) {throw 'Stale delete mode was used'}

    # Read the actual command receipt over an in-memory WebSocket. A later
    # deletion, a duplicate id and a failed selection must never enter Undo.
    $left = New-TestVideo 'undo-first'
    $right = New-TestVideo 'undo-second'
    $socketField = $messages.GetField('activeWebSocket',$flags)
    if ($socketField.GetValue($null)) { throw 'Expected an isolated messaging service' }
    $wire = [IO.MemoryStream]::new()
    $tx = [Net.WebSockets.WebSocket]::CreateFromStream($wire,$true,'rembobine',[Threading.Timeout]::InfiniteTimeSpan)
    try {
        $socketField.SetValue($null,$tx)
        $batch = ConvertTo-Message @{Ids=@($left.Id,$left.Id,'missing-selection',$right.Id);DeleteMode='Rembobine';TrashDays=7}
        [void]$messages::HandleDeleteMultipleContent($batch).GetAwaiter().GetResult()
    } finally {
        $socketField.SetValue($null,$null)
        $tx.Dispose()
    }
    $copy = [IO.MemoryStream]::new($wire.ToArray())
    $rx = [Net.WebSockets.WebSocket]::CreateFromStream($copy,$false,'rembobine',[Threading.Timeout]::InfiniteTimeSpan)
    $receipt = $null
    try {
        $chunk = [byte[]]::new(65536)
        do {
            $data = [IO.MemoryStream]::new()
            do {
                $part = $rx.ReceiveAsync([ArraySegment[byte]]::new($chunk),[Threading.CancellationToken]::None).GetAwaiter().GetResult()
                $data.Write($chunk,0,$part.Count)
            } until ($part.EndOfMessage)
            $msg = [Text.Encoding]::UTF8.GetString($data.ToArray()) | ConvertFrom-Json
            $data.Dispose()
            if ($msg.method -eq 'TrashMoved') { $receipt = $msg.content }
        } until ($receipt)
    } finally { $rx.Dispose() }
    $pair = (Get-TestTrash).Items
    if ($receipt.ids.Count -ne 2 -or $pair.Count -ne 2 -or $receipt.folder -ne $settings.ContentFolder -or
        (Compare-Object @($pair.Id | ForEach-Object ToString) $receipt.ids)) { throw 'Wrong Undo selection' }
    $unrelated = New-TestVideo 'undo-later'
    Send-TestVideo $unrelated
    $undo = @{Action='undo';RequestId='undo-test';Ids=$receipt.ids;Folder='another-library'}
    [void]$trash.GetMethod('HandleAsync',$flags).Invoke($null,@((ConvertTo-Message $undo))).GetAwaiter().GetResult()
    if ((Get-TestTrash).Items.Count -ne 3) { throw 'Stale Undo affected another library' }
    $undo.Folder = $receipt.folder
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $right.Path))
    [IO.File]::WriteAllText($right.Path,'collision')
    [void]$trash.GetMethod('HandleAsync',$flags).Invoke($null,@((ConvertTo-Message $undo))).GetAwaiter().GetResult()
    if (!(Test-Path -LiteralPath $left.Path) -or [IO.File]::ReadAllText($right.Path) -ne 'collision' -or
        (Test-Path -LiteralPath $unrelated.Path) -or (Get-TestTrash).Items.Count -ne 2) { throw 'Unsafe partial Undo' }
    [IO.File]::Delete($right.Path)
    $remaining = Get-TestTrash
    foreach ($action in 'restore', 'purge') {
        $stalePage = @{Action=$action;RequestId='stale-page';Ids=$remaining.Items.Id;Folder='another-library'}
        [void]$trash.GetMethod('HandleAsync',$flags).Invoke($null,@((ConvertTo-Message $stalePage))).GetAwaiter().GetResult()
        if ((Get-TestTrash).Items.Count -ne 2) {throw 'Stale page changed a different library'}
    }
    $restore = @{Action='restore';RequestId='batch-restore';Folder=$remaining.Folder;Ids=$remaining.Items.Id}
    [void]$trash.GetMethod('HandleAsync',$flags).Invoke($null,@((ConvertTo-Message $restore))).GetAwaiter().GetResult()
    if ((Get-TestTrash).Items.Count -or !(Test-Path -LiteralPath $right.Path) -or !(Test-Path -LiteralPath $unrelated.Path)) {
        throw 'Restoring multiple selected items failed'
    }
    'Video and screenshot previews, library scope and batch restore passed.'
    'Undo on a partial batch, later deletion, library switch and name collision passed.'

    $expiring = New-TestVideo 'trash-seven-days'
    Send-TestVideo $expiring
    $first = (Get-TestTrash).Items[0]
    $settings.TrashRetentionDays = 0
    $keepForever = New-TestVideo 'trash-keep'
    Send-TestVideo $keepForever
    Invoke-TestExpiry $first.ExpiresUtc.AddHours(-1)
    if ((Get-TestTrash).Items.Count -ne 2) {throw 'An item was removed early'}
    Invoke-TestExpiry $first.ExpiresUtc.AddHours(1)
    $snapshot = Get-TestTrash
    if ($snapshot.Items.Count -ne 1 -or $snapshot.Items[0].ExpiresUtc -or $snapshot.Items[0].Id -eq $first.Id) {
        throw 'Expiry failed or removed an item marked Never'
    }
    $confirmed = $snapshot.Items[0].Id
    $later = New-TestVideo 'trash-after-confirmation'
    Send-TestVideo $later
    [void]$trash.GetMethod('HandleAsync',$flags).Invoke($null,@((ConvertTo-Message @{
        RequestId='purge';Action='purge';Ids=@($confirmed)
    }))).GetAwaiter().GetResult()
    $latest = (Get-TestTrash).Items
    if ($latest.Count -ne 1 -or $latest[0].FileName -notlike '*trash-after-confirmation*') { throw 'Empty Trash removed a later arrival' }
    $folder = Join-Path $snapshot.Folder $latest[0].Id.ToString('N')
    $file = Join-Path $folder 'media.bin'
    $receipt = Get-ChildItem -LiteralPath $folder -File -Filter 'ready-*.json' -Force
    $pending = $receipt.FullName.Replace('ready-', 'pending-')
    [IO.File]::Move($receipt.FullName,$pending)
    if ((Get-TestTrash).Items[0].CanPurge) { throw 'A partial move became purgeable' }
    Assert-TestFailure { $trash.GetMethod('Purge',$flags).Invoke($null,@($latest[0].Id,$null)) }
    Restore-TestItem $latest[0].Id
    if (!(Test-Path -LiteralPath $later.Path)) {throw 'Interrupted receipt could not be restored'}

    $settings.TrashRetentionDays = 1
    Send-TestVideo $later
    $item = (Get-TestTrash).Items[0]
    $folder = Join-Path $snapshot.Folder $item.Id.ToString('N')
    $file = Join-Path $folder 'media.bin'
    $stamp = [IO.File]::GetLastWriteTimeUtc($file)
    $bytes = [IO.File]::ReadAllBytes($file)
    $bytes[25] = $bytes[25] -bxor 8
    [IO.File]::WriteAllBytes($file,$bytes)
    [IO.File]::SetLastWriteTimeUtc($file,$stamp)
    Invoke-TestExpiry $first.ExpiresUtc.AddDays(10)
    Assert-TestFailure { Restore-TestItem $item.Id }
    if (!(Test-Path -LiteralPath $file)) {throw 'Expiry erased a replaced file'}
    $bytes[25] = $bytes[25] -bxor 8
    [IO.File]::WriteAllBytes($file,$bytes)
    [IO.File]::SetLastWriteTimeUtc($file,$stamp)
    $manifest = Get-ChildItem -LiteralPath $folder -File -Filter 'ready-*.json' -Force
    $json = [IO.File]::ReadAllBytes($manifest.FullName)
    [IO.File]::AppendAllText($manifest.FullName,' ')
    Assert-TestFailure { $trash.GetMethod('Purge',$flags).Invoke($null,@($item.Id,$null)) }
    if ((Get-TestTrash).Unreadable -ne 1 -or !(Test-Path -LiteralPath $file)) { throw 'Modified receipt was trusted' }
    [IO.File]::WriteAllBytes($manifest.FullName,$json)
    [void]$trash.GetMethod('Purge',$flags).Invoke($null,@($item.Id,$null))
    if ((Test-Path -LiteralPath $file) -or (Get-TestTrash).Items.Count -or !(Test-Path -LiteralPath $untouched.Path)) { throw 'Permanent purge escaped the selected item' }
    'Trash preserved paired videos, metadata, bookmarks and screenshot links. Quota, expiry, conflicts, interruptions, stale settings, tampering and scoped purge passed.'
} finally {
    $settings.ManualDeleteMode = 'Permanent'
    $settings.TrashRetentionDays = 7
    Assert-PrivateRoots
}
