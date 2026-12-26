# Called with a private catalog by test-media-safety. Force the verified copy
# branch even when only one volume is mounted.
Assert-PrivateRoots
$move = (Get-BackendType 'Media.ContentMigrationService').GetMethod('MoveIntoLibrary',$flags)
function Invoke-VideoMove($Entry, [string]$Destination, [bool]$Copy, $Token = [Threading.CancellationToken]::None) {
    $move.Invoke($null,@($Entry.PSObject.BaseObject,[string]$Destination,[string]$root,$false,[bool]$Copy,$null,$Token.PSObject.BaseObject)).GetAwaiter().GetResult()
}
$fixtureItem = New-TestVideo 'moving'
$entry = $state.Content | Where-Object Id -eq $fixtureItem.Id
$target = Join-Path $root 'Full Sessions' 'target' 'moving.mp4'
[void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
$neighbor = "$target.rembobinemigrating"
[IO.File]::WriteAllText($neighbor,'keep me')
$before = (Get-FileHash -LiteralPath $fixtureItem.Path).Hash
[void]$apply.Invoke($null,@((ConvertTo-Message @{Views=@($fixtureItem.Path);ViewRevision=15})))
if (Invoke-VideoMove $entry $target $false) {throw 'Moved a playing video'}
[void]$apply.Invoke($null,@((ConvertTo-Message @{Views=@();ViewRevision=16})))
$deny = [IO.File]::Open($fixtureItem.Metadata,'Open','Read','None')
try {
    if (Invoke-VideoMove $entry $target $false) {throw 'Committed despite inaccessible metadata'}
    if ([IO.File]::Exists($target) -or !(Test-Path -LiteralPath $fixtureItem.Path)) {throw 'Could not roll back a move'}
} finally { $deny.Dispose() }
$cancelled = $false
try { Invoke-VideoMove $entry $target $true ([Threading.CancellationToken]::new($true)) }
catch { $cancelled = $_.Exception.GetBaseException() -is [OperationCanceledException] }
if (!$cancelled -or [IO.File]::Exists($target) -or (Get-ChildItem -LiteralPath (Split-Path $target) -File -Filter '*.partial' -Force)) {
    throw 'Cancelled copy escaped its staging area'
}
if (!(Invoke-VideoMove $entry $target $true)) {throw 'Verified copy did not publish'}
$after = Get-Content -LiteralPath $fixtureItem.Metadata -Raw | ConvertFrom-Json
if ([IO.Path]::GetFullPath($entry.FilePath) -ne $target -or [IO.Path]::GetFullPath($after.FilePath) -ne $target -or
    [IO.File]::Exists($fixtureItem.Path) -or (Get-FileHash -LiteralPath $target).Hash -ne $before -or
    [IO.File]::ReadAllText($neighbor) -ne 'keep me') {throw 'Video, metadata, or neighbor changed unexpectedly'}
[IO.File]::WriteAllText($fixtureItem.Path,'different occupant')
if ((Invoke-VideoMove $entry $fixtureItem.Path $false) -or [IO.File]::ReadAllText($fixtureItem.Path) -ne 'different occupant') {
    throw 'Moved over a different video'
}
$next = Join-Path $game 'relocated.mp4'
if (!(Invoke-VideoMove $entry $next $false) -or [IO.File]::Exists($target) -or (Get-FileHash -LiteralPath $next).Hash -ne $before) {
    throw 'Same-volume rename with metadata failed'
}
[IO.File]::WriteAllText($next,'new file at old path')
if ((Invoke-VideoMove $entry $target $true) -or [IO.File]::ReadAllText($next) -ne 'new file at old path') {throw 'Stale move allowed'}
Write-Output 'Moving a library item, full copy verification, busy player, rollback, cancellation and collisions passed.'

# Automatic IGDB updates must have the same rollback and identity guarantees.
$reconcile = (Get-BackendType 'Media.ContentMigrationService').GetMethod('ReconcileGame',$flags)
function Rename-Game($Entry,[string]$GameName) {
    $reconcile.Invoke($null,@($Entry.PSObject.BaseObject,$GameName)).GetAwaiter().GetResult()
}
function New-GameItem($Name) {
    $example = New-TestVideo $Name
    $row = $state.Content | Where-Object Id -eq $example.Id
    $row.IgdbId = 12450
    [void]$files.GetMethod('WriteMetadataAtomically',$flags).Invoke($null,@([string]$example.Metadata,$row.PSObject.BaseObject)).GetAwaiter().GetResult()
    return $row
}

$catalog = New-GameItem 'catalog'
$original = [IO.Path]::GetFullPath($catalog.FilePath)
$target = Join-Path $root 'Full Sessions' 'Revised' 'catalog.mp4'
$info = $folders::GetMetadataFilePath($session,$catalog.Id)
[void]$apply.Invoke($null,@((ConvertTo-Message @{Views=@($catalog.FilePath);ViewRevision=17})))
if (Rename-Game $catalog 'Revised') {throw 'Catalog moved a visible session'}
[void]$apply.Invoke($null,@((ConvertTo-Message @{Views=@();ViewRevision=18})))
$deny = [IO.File]::Open($info,'Open','Read','None')
try {
    if ((Rename-Game $catalog 'Revised') -or [IO.File]::Exists($target) -or ![IO.File]::Exists($original) -or
        $catalog.Game -ne 'Example' -or [IO.Path]::GetFullPath($catalog.FilePath) -ne $original) {
        throw 'Catalog left the model, movie and inaccessible sidecar inconsistent'
    }
} finally { $deny.Dispose() }
$catalog.IgdbId = 99999
if ((Rename-Game $catalog 'Revised') -or ![IO.File]::Exists($original)) { throw 'Stale game update committed' }
$catalog.IgdbId = 12450
if (!(Rename-Game $catalog 'Revised')) {throw 'Game update failed'}
$details = Get-Content -LiteralPath $info -Raw | ConvertFrom-Json
if ($catalog.Game -ne 'Revised' -or $details.Game -ne 'Revised' -or !$details.PendingChapterRevision -or
    [IO.Path]::GetFullPath($details.FilePath) -ne $target -or ![IO.File]::Exists($target) -or [IO.File]::Exists($original)) {
    throw 'The movie and catalog were not updated together'
}
[IO.File]::WriteAllText($original,'Keep this second video')
if (!(Rename-Game $catalog 'Example') -or [IO.Path]::GetFullPath($catalog.FilePath) -ne $target -or
    [IO.File]::ReadAllText($original) -ne 'Keep this second video' -or (Get-Content $info -Raw | ConvertFrom-Json).Game -ne 'Example') {
    throw 'Unsafe game update when two recordings share a filename'
}
[IO.File]::WriteAllText($target,'new occupant')
if ((Rename-Game $catalog 'Replacement') -or [IO.File]::ReadAllText($target) -ne 'new occupant') {throw 'Moved an unrelated file'}
$flat = New-GameItem 'flat'
$flatTarget = Join-Path $root 'Full Sessions' 'flat.mp4'
if (!(Invoke-VideoMove $flat $flatTarget $false) -or !(Rename-Game $flat 'Catalog change') -or
    [IO.Path]::GetFullPath($flat.FilePath) -ne $flatTarget -or $flat.Game -ne 'Catalog change') {
    throw 'Flat layout changed during game label update'
}
Write-Output 'Game catalog updates, active view, locked sidecar, stale game, conflicting filename, replacement and flat layout passed.'
