#Requires -Version 7.6
# Run in the integration checkout after reviewing the upstream code and resolving conflicts.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (!$IsWindows) { throw 'The Windows media and file-sharing tests require Windows.' }
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
Push-Location -LiteralPath $root
try {
    if (git diff --name-only --diff-filter=U) { throw 'Resolve and stage all merge conflicts before testing.' }
    foreach ($tool in 'git','dotnet','npm','node','ffmpeg') {
        if (!(Get-Command $tool -ErrorAction Ignore)) { throw "$tool is missing from PATH." }
    }
    # Optional SDK kept outside source control, shared by integration worktrees.
    # A newer SDK installed by the user always takes precedence.
    $common = git rev-parse --path-format=absolute --git-common-dir
    $portable = Join-Path (Split-Path $common) 'artifacts/dotnet-10.0.405'
    $dotnet = Join-Path $portable 'dotnet.exe'
    if ((Test-Path -LiteralPath $dotnet) -and [version]((dotnet --version).Split('-')[0]) -lt [version]'10.0.405') {
        $signature = Get-AuthenticodeSignature -LiteralPath $dotnet
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation,') {
            throw 'The optional .NET SDK launcher signature is invalid.'
        }
        $env:DOTNET_ROOT = $portable
        $env:PATH = "$portable;$env:PATH"
    }
    Write-Host "Using .NET SDK $(dotnet --version)"
    if (!$env:BROWSER_PATH) {
        $env:BROWSER_PATH = @(
            [Environment]::GetFolderPath('ProgramFilesX86')
            [Environment]::GetFolderPath('ProgramFiles')
        ) | ForEach-Object { Join-Path $_ 'Microsoft/Edge/Application/msedge.exe' } |
            Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    }
    $head = git rev-parse --verify HEAD
    [xml]$pin = Get-Content -LiteralPath 'SegraVersion.props' -Raw
    $upstream = $pin.Project.PropertyGroup.UpstreamSegraCommit
    if ($upstream -notmatch '^[a-f0-9]{40}$') { throw 'Invalid upstream pin.' }
    $merge = git rev-parse --path-format=absolute --git-path MERGE_HEAD
    if ((git rev-parse --is-shallow-repository) -eq 'false') {
        if (Test-Path -LiteralPath $merge) {
            git merge-base --is-ancestor $upstream MERGE_HEAD
        } else {
            git merge-base --is-ancestor $upstream $head
        }
    }
    $revision = $head.Substring(0, 10)
    if (git status --porcelain --untracked-files=normal) { $revision += '-preview' }
    $output = Join-Path $root ('artifacts/verify/' + [guid]::NewGuid().ToString('N'))
    npm ci --no-fund --no-audit
    npm --prefix Frontend ci --no-fund --no-audit
    dotnet restore Segra.sln --locked-mode
    dotnet build Segra.csproj --no-restore -c Release -f net10.0 -v:q
    dotnet publish Segra.csproj --no-restore -c Release -f net10.0-windows10.0.19041.0 -r win-x64 --self-contained -o $output -p:RembobineRevision=$revision -v:q
    $dll = Join-Path $output 'Rembobine.dll'
    foreach ($test in 'capture-framing','long-session','clip-recording-time','media-safety','legacy-rembobine-profile','library-sync') {
        Write-Host "Testing $test"
        pwsh -NoLogo -NoProfile -File (Join-Path $PSScriptRoot "test-$test.ps1") -AssemblyPath $dll
    }
    pwsh -NoLogo -NoProfile -File (Join-Path $PSScriptRoot 'test-local-update.ps1') -AssemblyPath $dll
    node .github/scripts/test-clip-editor.mjs
    # Local installation consumes a manifest only for a tested, committed tree.
    # An uncommitted integration can be tested but cannot replace a running build.
    if (!$revision.EndsWith('-preview') -and $env:GITHUB_ACTIONS -ne 'true' -and
        (git rev-parse --verify HEAD) -eq $head -and !(git status --porcelain --untracked-files=normal)) {
        $manifest = @{
            commit = $head
            directory = [IO.Path]::GetFileName($output)
            files = [ordered]@{}
        }
        foreach ($file in Get-ChildItem -LiteralPath $output -Recurse -File) {
            if ($file.Extension -eq '.pdb' -or $file.Name -eq 'createdump.exe') { continue }
            $name = [IO.Path]::GetRelativePath($output,$file.FullName)
            $manifest.files[$name] = (Get-FileHash -LiteralPath $file.FullName).Hash
        }
        $stamp = Join-Path $root "artifacts/verify/$head.json"
        [IO.File]::WriteAllText("$output.json", ($manifest | ConvertTo-Json -Depth 4))
        [IO.File]::Move("$output.json", $stamp, $true)
    }
    Write-Host "Integration checks passed. Windows build in $output"
} finally { Pop-Location }
