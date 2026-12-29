#Requires -Version 7.6
# Run in an isolated process. Only in-memory settings and synthetic game paths are used.
param([Parameter(Mandatory)][string]$AssemblyPath)
$ErrorActionPreference = 'Stop'
$assembly = [Reflection.Assembly]::LoadFrom((Resolve-Path -LiteralPath $AssemblyPath).Path)
function Get-BackendType([string]$Name) { $assembly.GetType("Segra.Backend.$Name", $true) }
function Assert-Equal($Actual, $Expected, [string]$Context) {
    if ([string]$Actual -cne [string]$Expected) { throw "$Context expected '$Expected', got '$Actual'" }
}
$settingsType = Get-BackendType 'Core.Models.Settings'
$settings = $settingsType::Instance
$settings.BeginBulkUpdate()
$flags = [Reflection.BindingFlags]'Static,NonPublic'
$layout = (Get-BackendType 'Recorder.CaptureLayout').GetMethod('Resolve', $flags)
$startupDelay = (Get-BackendType 'Windows.Display.WindowUtils').GetMethod('DynamicStartupDelayMs', $flags)
$bufferKey = (Get-BackendType 'Recorder.OBSService').GetMethod('GetAlwaysOnBufferKey', $flags)
$messages = Get-BackendType 'App.MessageService'
$games = Get-BackendType 'Games.GameSettingsService'
$json = [System.Text.Json.JsonSerializer]
$options = [System.Text.Json.JsonSerializerOptions]::new()
$options.TypeInfoResolver = (Get-BackendType 'Core.SettingsJsonContext')::Resolver
$exe = 'X:/Synthetic/fixture.exe'

foreach ($flag in 'true','false') {
    $legacy = '{"stretch4By3":' + $flag + ',"games":[{"name":"Fixture","paths":["X:/Synthetic/fixture.exe"],"record":false}]}'
    $profile = $json::Deserialize($legacy, $settingsType, $options)
    Assert-Equal $profile.CanvasMode 'Dynamic' 'Legacy sizing'
    Assert-Equal $profile.VideoFraming 'Fit' 'Legacy framing'
    Assert-Equal $profile.Games[0].Record $false 'Manual game'
    Assert-Equal $profile.Games[0].CanvasModeOverride $null 'Legacy game sizing'
    Assert-Equal $profile.Games[0].VideoFramingOverride $null 'Legacy game framing'
}

$settings.Games = $profile.Games
$settings.Resolution = '1080p'
$game = $settings.Games[0]
$initialKey = $bufferKey.Invoke($null, @())
$initial = $games::Resolve($exe)
Assert-Equal $initial.CanvasMode 'Dynamic' 'Default sizing'
Assert-Equal $initial.VideoFraming 'Fit' 'Default framing'
$settings.CanvasMode = 'Native'
$nativeKey = $bufferKey.Invoke($null, @())
if ($initialKey -eq $nativeKey) { throw 'Changing video size did not invalidate the idle replay buffer' }
$settings.VideoFraming = 'Stretch'
if ($nativeKey -eq $bufferKey.Invoke($null, @())) { throw 'Changing framing did not invalidate the idle replay buffer' }
$snapshot = $messages::GetRecordingStartSettings()
Assert-Equal $snapshot['canvasMode'].ToString() 'Native' 'Pending size snapshot'
Assert-Equal $snapshot['videoFraming'].ToString() 'Stretch' 'Pending framing snapshot'
Assert-Equal $initial.VideoFraming 'Fit' 'Active recording keeps its framing'
Assert-Equal $initial.CanvasMode 'Dynamic' 'Active recording keeps its canvas'

$game.VideoFramingOverride = 'Fill'
$eff = $games::Resolve($exe)
Assert-Equal $eff.CanvasMode 'Native' 'Size inheritance'
Assert-Equal $eff.VideoFraming 'Fill' 'Independent framing override'
$game.CanvasModeOverride = 'Dynamic'
$game.VideoFramingOverride = $null
$eff = $games::Resolve($exe)
Assert-Equal $eff.CanvasMode 'Dynamic' 'Independent size override'
Assert-Equal $eff.VideoFraming 'Stretch' 'Framing inheritance'
$game.VideoFramingOverride = 'Fill'
$game.QualityOverride = (Get-BackendType 'Core.Models.GameQualityOverride')::new()
$game.QualityOverride.Preset = 'custom'
$game.QualityOverride.Resolution = '1440p'
$eff = $games::Resolve($exe)
Assert-Equal $eff.Resolution '1440p' 'Independent quality'
Assert-Equal $eff.VideoFraming 'Fill' 'Framing with quality override'
Assert-Equal $games::Resolve('X:/Other.exe').VideoFraming 'Stretch' 'Unrelated game'
Assert-Equal $games::Resolve($null).CanvasMode 'Native' 'Manual display capture'
$saved = $json::Serialize($settings, $settingsType, $options)
if ($saved -match 'stretch4By3') { throw 'Retired setting persisted' }
$reload = $saved | ConvertFrom-Json
Assert-Equal $reload.canvasMode 'Native' 'Persisted global size'
Assert-Equal $reload.videoFraming 'Stretch' 'Persisted global framing'
Assert-Equal $reload.games[0].canvasModeOverride 'Dynamic' 'Persisted override'
Assert-Equal $reload.games[0].videoFramingOverride 'Fill' 'Persisted framing'
$settings.Games = $json::Deserialize(($reload.games | ConvertTo-Json -AsArray -Depth 10), $settings.Games.GetType(), $options)
Assert-Equal $games::Resolve($exe).VideoFraming 'Fill' 'Read back per-game framing'

$bounds = @{ Fit='ScaleInner'; Fill='ScaleOuter'; Stretch='Stretch' }
$presets = @{ '720p'='1280x720'; '1080p'='1920x1080'; '1440p'='2560x1440'; '4K'='3840x2160' }
foreach ($mode in $bounds.Keys) {
    $eff.VideoFraming = $mode
    foreach ($preset in $presets.Keys) {
        $eff.Resolution = $preset
        foreach ($size in @(@(0,0), @(1920,1009), @(1280,960), @(3440,1440), @(1080,1920), @(3840,2160))) {
            $box = $layout.Invoke($null, @($eff, [uint32]$size[0], [uint32]$size[1]))
            Assert-Equal "$($box.Width)x$($box.Height)" $presets[$preset] 'Fixed canvas'
            Assert-Equal "$($box.OutputWidth)x$($box.OutputHeight)" $presets[$preset] 'Stable encoded resolution'
            Assert-Equal $box.Bounds $bounds[$mode] 'OBS bounds'
        }
    }
}
$eff.Resolution = '1080p'
$eff.CanvasMode = 'Native'
$eff.VideoFraming = 'Fit'
foreach ($case in @(@(1280,960,'1280x960'), @(1920,1009,'1920x1008'), @(3440,1440,'2580x1080'), @(1920,1440,'1440x1080'))) {
    $box = $layout.Invoke($null, @($eff, [uint32]$case[0], [uint32]$case[1]))
    Assert-Equal "$($box.Width)x$($box.Height)" "$($case[0])x$($case[1])" 'Native canvas'
    Assert-Equal "$($box.OutputWidth)x$($box.OutputHeight)" $case[2] 'Native height cap'
}
Assert-Equal $startupDelay.Invoke($null, @('javaw.exe', [uint32]1009, $false)) 0 'Windowed Minecraft'
Assert-Equal $startupDelay.Invoke($null, @('game.exe', [uint32]480, $false)) 2000 'Small splash grace'
Assert-Equal $startupDelay.Invoke($null, @('game.exe', [uint32]450, $true)) 0 'Running low-res game'
Assert-Equal $startupDelay.Invoke($null, @('Game_EAC_EOS.exe', [uint32]450, $false)) 15000 'Launcher handoff'
Write-Host 'Capture sizing, OBS bounds, legacy settings and game overrides passed.'
