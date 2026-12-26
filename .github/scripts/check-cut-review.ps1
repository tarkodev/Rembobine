# Invoked by test-media-safety. All of these sessions are synthetic.
Assert-PrivateRoots
$cut = Get-BackendType 'Media.SessionCutService'
$range = Get-BackendType 'Media.SessionCutService+Range'
$request = Get-BackendType 'Media.SessionCutService+Request'
$export = $cut.GetMethod('Export',$flags)
$answer = $cut.GetMethod('AnswerReview',$flags)
$reviews = $cut.GetField('Reviews',$flags).GetValue($null)
[void]$skip.Add('ClipProgress')
[void]$skip.Add('SessionCutOriginalDeleted')
$settings.GameSubfolders = $true
foreach ($action in 'keep','outputChanged','metadataChanged','remove','policyChanged','trash') {
    $settings.ManualDeleteMode = if ($action -in 'policyChanged','trash') { 'Rembobine' } else { 'Permanent' }
    $record = New-TestVideo "cut-$action"
    $hash = (Get-FileHash -LiteralPath $record.Path).Hash
    $ranges = [Collections.Generic.List[int]].GetGenericTypeDefinition().MakeGenericType($range)::new()
    $ranges.Add([Activator]::CreateInstance($range,@([long]1,1.66,2.4)))
    $ticket = [Activator]::CreateInstance($request,@([string]$record.Id,$ranges,$false,$true))
    [void]$export.Invoke($null,@($ticket)).WaitAsync([timespan]::FromSeconds(30)).GetAwaiter().GetResult()
    if ($reviews.Count -ne 1 -or ![IO.File]::Exists($record.Path) -or
        !$cut.GetMethod('WaitingForReview',$flags).Invoke($null,@([string]$record.Id))) {
        throw 'Missing saved cut or unconfirmed removal'
    }
    $review = @($reviews.Values)[0]
    $details = $review.Details()
    $copy = $details.ranges[0]
    if (![IO.File]::Exists($copy.filePath) -or $copy.start -ne 1.66 -or [math]::Abs($copy.firstFrame - 1) -gt .001) {
        throw 'Review omitted the true keyframe'
    }
    if ($action -eq 'outputChanged') { [IO.File]::SetLastWriteTimeUtc($copy.filePath,[datetime]::UtcNow.AddMinutes(-2)) }
    if ($action -eq 'metadataChanged') { [IO.File]::AppendAllText($record.Metadata," ") }
    if ($action -eq 'policyChanged') { $settings.ManualDeleteMode = 'Permanent' }
    [void]$answer.Invoke($null,@($review.Id,($action -ne 'keep'))).GetAwaiter().GetResult()
    if ($reviews.Count -or ![IO.File]::Exists($copy.filePath)) { throw 'Review did not finish cleanly' }
    # Replaying a decision must never delete a kept original.
    [void]$answer.Invoke($null,@($review.Id,$true)).GetAwaiter().GetResult()
    if ($action -eq 'trash') {
        $bin = Get-BackendType 'Media.MediaTrash'
        $list = $bin.GetMethod('List',$flags).Invoke($null,@())
        if ($details.deleteMode -ne 'Rembobine' -or $list.Items.Count -ne 1 -or [IO.File]::Exists($record.Path)) {throw 'Cut source did not enter Trash'}
        [void]$bin.GetMethod('RestoreAsync',$flags).Invoke($null,@($list.Items[0].Id)).GetAwaiter().GetResult()
        if ((Get-FileHash -LiteralPath $record.Path).Hash -ne $hash -or ![IO.File]::Exists($copy.filePath)) {throw 'Restored cut source changed'}
        $settings.ManualDeleteMode = 'Permanent'
    }
    if ($action -eq 'remove') {
        if ([IO.File]::Exists($record.Path)) { throw 'Verified deletion was not applied' }
    } elseif ((Get-FileHash -LiteralPath $record.Path).Hash -ne $hash) { throw 'Unapproved original changed' }
}
$work = Get-BackendType 'Shared.BackgroundWork'
$until = [datetime]::UtcNow.AddSeconds(12)
while ($work::IsBusy -and [datetime]::UtcNow -lt $until) { [Threading.Thread]::Sleep(50) }
if ($work::IsBusy) { throw 'Cut caches did not drain' }
Assert-PrivateRoots
Write-Output 'Lossless previews showed the real keyframe. Changed copies and metadata, rejected or repeated decisions kept the original.'
