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
