#Requires -Version 7.4
# Check the official Segra source. -Prepare stages a reviewable merge in
# another worktree. No reset, pull, tag import, release, install or push.
[CmdletBinding(DefaultParameterSetName='Channel')]
param(
    [Parameter(ParameterSetName='Channel')][ValidateSet('Latest','Stable')][string]$Channel = 'Latest',
    [Parameter(Mandatory,ParameterSetName='Pin')][ValidatePattern('^v\d+\.\d+\.\d+(-beta\.\d+)?$')][string]$Tag,
    [switch]$Prepare
)

$ErrorActionPreference = 'Stop'
$source = 'https://github.com/Segergren/Segra.git'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
function Invoke-SourceGit {
    $result = & git -C $root @args
    if ($LASTEXITCODE) { throw "Git failed during $($args[0]) (exit $LASTEXITCODE)" }
    $result
}

if (!(Test-Path -LiteralPath (Join-Path $root 'Segra.csproj')) -or
    [IO.Path]::GetFullPath((Invoke-SourceGit rev-parse --show-toplevel)) -ne $root) { throw 'Run this script from the Rembobine repository.' }
$head = Invoke-SourceGit rev-parse --verify HEAD
$refs = Invoke-SourceGit ls-remote --refs --tags $source 'v*'
$releases = foreach ($ref in $refs) {
    if ($ref -match '^([0-9a-f]{40})\s+refs/tags/(v(\d+\.\d+\.\d+)(?:-beta\.(\d+))?)$') {
        [pscustomobject]@{
            Object = $Matches[1]; Name = $Matches[2]; Version = [version]$Matches[3]
            Final = !$Matches[4]; Beta = [int]$Matches[4]
        }
    }
}
$release = $releases | Where-Object {
    if ($Tag) { $_.Name -ceq $Tag } else { $_.Final -or $Channel -eq 'Latest' }
} | Sort-Object Version,Final,Beta -Descending | Select-Object -First 1
if (!$release) { throw 'No matching Segra release tag.' }
$version = $release.Name
$ref = "refs/rembobine/upstream/$version"
$cached = git -C $root rev-parse --verify --quiet $ref
if ($LASTEXITCODE -gt 1) { throw 'Could not read the upstream source pin.' }
if ($cached -and $cached -ne $release.Object) {
    throw "The upstream tag $version moved. Review it before changing the local pin $ref."
}
if (!$cached) {
    $incoming = 'refs/rembobine/fetch/' + [guid]::NewGuid().ToString('N')
    try {
        Invoke-SourceGit fetch --no-tags --no-recurse-submodules --no-write-fetch-head $source "refs/tags/$($version):$incoming"
        $fetched = Invoke-SourceGit rev-parse --verify $incoming
        if ($fetched -ne $release.Object) { throw 'The tag changed during fetch. Retry the check.' }
        Invoke-SourceGit update-ref $ref $fetched ('0' * 40)
    } finally { Invoke-SourceGit update-ref -d $incoming }
}
$revision = Invoke-SourceGit rev-parse --verify "$ref^{commit}"
$base = Invoke-SourceGit merge-base $head $revision
$incomingCount = Invoke-SourceGit rev-list --count "$head..$revision"
$forkCount = Invoke-SourceGit rev-list --count "$revision..$head"
Write-Host "Segra $version ($revision)"
Write-Host "https://github.com/Segergren/Segra/releases/tag/$version"
Write-Host "New upstream commits: $incomingCount. Fork-only commits: $forkCount."
if ($base -eq $revision) {
    Write-Host 'Already included in this checkout. Nothing to merge.'
    return
}

# Simulate the real three-way merge. Never select one side automatically.
$preview = @(git -C $root merge-tree --write-tree --name-only --no-messages $head $revision)
$code = $LASTEXITCODE
if ($code -gt 1 -or !$preview.Count) { throw "Could not preview the merge (exit $code)." }
if ($code -eq 1) {
    $conflicts = @($preview | Select-Object -Skip 1 | Where-Object { $_ })
    Write-Warning "$($conflicts.Count) conflicted paths to resolve manually."
    $conflicts | ForEach-Object { Write-Host "  $_" }
} else { Write-Host 'No textual merge conflict. Review the behavior and run the tests.' }
Invoke-SourceGit diff --shortstat $base $revision
if (!$Prepare) {
    Write-Host "To prepare this exact candidate, run pwsh -File .github/scripts/sync-segra.ps1 -Tag $version -Prepare"
    return
}

if ((Invoke-SourceGit status --porcelain --untracked-files=normal) -or
    (Test-Path -LiteralPath (Invoke-SourceGit rev-parse --path-format=absolute --git-path MERGE_HEAD))) {
    throw 'Commit or set aside local edits and finish any current merge first. No worktree was created.'
}
$branch = "integrate/segra-$version"
$folder = Join-Path $root "artifacts/segra-$version"
if ((Test-Path -LiteralPath $folder) -or (Invoke-SourceGit branch --list $branch)) {
    throw "An integration already exists. Review $branch or $folder before starting another."
}
Invoke-SourceGit lfs version
if (Invoke-SourceGit diff --name-only $base $revision -- 'Obs/*.zip') {
    Invoke-SourceGit lfs fetch --include='Obs/*.zip' $source $revision
}
Invoke-SourceGit worktree add -b $branch $folder $head
git -C $folder merge --no-ff --no-commit -m "Merge Segra $version into Rembobine" $revision
$exitCode = $LASTEXITCODE
if ($exitCode -gt 1 -or !(Test-Path -LiteralPath (git -C $folder rev-parse --path-format=absolute --git-path MERGE_HEAD))) {
    throw "Merge preparation failed. Inspect the isolated worktree $folder. The original checkout is unchanged."
}
# Stamp the candidate in the integration checkout only. Packaging and local
# builds share the same source label even in a clone without upstream tags.
if (Invoke-SourceGit -C $folder status --porcelain -- SegraVersion.props) {
    throw 'The upstream merge touches SegraVersion.props. Review and set the pin manually in the integration worktree.'
}
$stamp = @"
<Project>
  <PropertyGroup>
    <UpstreamSegraTag>$version</UpstreamSegraTag>
    <UpstreamSegraCommit>$revision</UpstreamSegraCommit>
  </PropertyGroup>
</Project>
"@
[IO.File]::WriteAllText((Join-Path $folder 'SegraVersion.props'), $stamp + [Environment]::NewLine)
Invoke-SourceGit -C $folder add -- SegraVersion.props
Write-Host "Review the merge in $folder on $branch."
if ($exitCode -eq 1) { Write-Warning 'Resolve the conflicts there and stage your resolutions before testing.' }
Write-Host 'Run pwsh -File .github/scripts/test-integration.ps1 from that folder. Review and commit the merge there.'
Write-Host "Then return here and run git merge --ff-only $branch"
