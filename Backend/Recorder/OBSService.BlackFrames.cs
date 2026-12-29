#if WINDOWS
using ObsKit.NET;
using ObsKit.NET.Native.Types;
using ObsKit.NET.Scenes;
using ObsKit.NET.Video;
using Segra.Backend.App;
using Segra.Backend.Core.Models;
using Segra.Backend.Games;
using Segra.Backend.Windows.Display;
using Serilog;

namespace Segra.Backend.Recorder;

public static partial class OBSService
{
    private static CancellationTokenSource? _blackChecks;

    private static void StartBlackChecks(Recording recording)
    {
        StopBlackChecks();
        _blackChecks = new();
        var token = _blackChecks.Token;
        _ = Task.Run(() => MonitorBlackFrames(recording, token));
    }

    private static void StopBlackChecks()
    {
        using var checks = Interlocked.Exchange(ref _blackChecks, null);
        checks?.Cancel();
    }

    // One small sample every five seconds, even with no webview. No JPEG,
    // continuous raw-video listener, or per-frame work between samples.
    private static async Task MonitorBlackFrames(Recording recording, CancellationToken token)
    {
        bool Current() => !token.IsCancellationRequested && !_isStoppingOrStopped && !_isExiting &&
            recording == AppState.Instance.Recording && recording.EndTime == null;
        var history = new BlackFrameMonitor();
        long generation = Interlocked.Read(ref _captureGeneration);
        bool failed = false;
        while (Current())
        {
            try
            {
                await Task.Delay(BlackFrameMonitor.IntervalMs, token);
                if (!Current()) return;
                if (!_recorderLock.Wait(0)) continue;
                try
                {
                    if (!Current() || _mainScene == null) return;
                    long epoch = Interlocked.Read(ref _captureGeneration);
                    if (generation != epoch) history.Observe(null, Environment.TickCount64);
                    generation = epoch;
                    var black = await SampleOutput(token);
                    if (!Current() || epoch != Interlocked.Read(ref _captureGeneration)) continue;
                    failed = false;
                    long now = Environment.TickCount64;
                    bool alert = history.Observe(black, now);
                    if (history.Active != recording.CaptureBlack)
                    {
                        recording.CaptureBlack = history.Active;
                        if (history.Active) Log.Warning("Black output confirmed for at least 15 seconds");
                        else Log.Information("Picture returned after sustained black output");
                        _ = MessageService.SendStateToFrontend("Black video status changed");
                    }
                    if (!history.RefreshDue) continue;

                    bool retried = false;
                    try
                    {
                        retried = await RefreshBlackSource(recording);
                        if (retried)
                        {
                            history.Refreshed(now);
                            Log.Information("Retried the same capture source after black output (attempt {Attempt})", history.Attempts);
                        }
                        else if (alert) Log.Information("Waiting for the original capture source to become available");
                    }
                    catch (Exception ex)
                    {
                        history.Refreshed(now);
                        Log.Warning(ex, "Unable to refresh the capture source");
                    }
                    if (!Current()) return;
                    if (!alert) continue;
                    MessageService.RecordingWarning("Black video detected",
                        "The picture was black for at least 15 seconds. " +
                        (retried ? "Rembobine retried the same source. " : "") +
                        "Recording continued. Check the live preview if this persists.");
                }
                finally { _recorderLock.Release(); }
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception ex)
            {
                history.Observe(null, Environment.TickCount64);
                if (!failed) Log.Warning(ex, "Could not check the recorded picture");
                failed = true;
            }
        }
    }

    private static async Task<bool?> SampleOutput(CancellationToken token)
    {
        var ready = new TaskCompletionSource<bool?>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var subscription = Obs.SubscribeRawVideo(VideoFormat.BGRA, 160, 90, Observe, range: VideoRangeType.Full);
        return await ready.Task.WaitAsync(TimeSpan.FromMilliseconds(500), token);

        void Observe(in RawVideoFrame frame)
        {
            if (ready.Task.IsCompleted) return;
            try
            {
                ready.TrySetResult(BlackFrameMonitor.IsBlack(frame.GetPlane(0, frame.Height),
                    (int)frame.Width, (int)frame.Height, (int)frame.GetLinesize(0)));
            }
            catch (Exception ex) { ready.TrySetException(ex); }
        }
    }

    // Under the recorder lock, leave the muxer, audio and output path alone.
    // Never create a display source or reveal one beneath a window.
    private static async Task<bool> RefreshBlackSource(Recording recording)
    {
        if (_captureWindowSpec is not { } spec)
        {
            if (_displayItem == null || recording.Pid != null) return false;
            await Reactivate(_displayItem);
            return true;
        }
        if (recording.Pid is not int pid || !WindowUtils.HasGameWindow(pid)) return false;
        string exe = Path.GetFileName(GameDetectionService.ResolvePathViaQueryFullProcessImageName(pid));
        if (string.IsNullOrEmpty(exe) || !string.Equals(exe, spec.Split(':')[^1], StringComparison.OrdinalIgnoreCase)
            || _captureWindowSpec != spec || recording.Pid != pid) return false;

        if (GameCaptureSource is { } capture && _gameCaptureItem is { } game)
        {
            if (ObsStudioOutput.IsStreamingOrRecording() ||
                ObsStudioOutput.IsHookingGame(exe, _gameCaptureAddedAt)) return false;
            if (_displayItem == null && _windowCaptureItem == null)
                await Reactivate(game);
            if (_isExiting || _isStoppingOrStopped || recording != AppState.Instance.Recording ||
                GameCaptureSource != capture || _captureWindowSpec != spec || recording.Pid != pid) return false;
            capture.SetWindow(spec);
            _ = UseFastHookRateAsync(capture, Interlocked.Read(ref _captureGeneration));
            return true;
        }
        if (_windowCaptureSource != null && !_isWindowCaptureBlocked && _displayItem == null)
        {
            _windowCaptureSource.SetWindow(spec);
            return true;
        }
        if (!ObsStudioOutput.IsStreamingOrRecording() && !IsGameHookTaken(exe))
        {
            RetryGameCapture();
            return GameCaptureSource != null;
        }
        return false;

        static async Task Reactivate(SceneItem item)
        {
            item.SetVisible(false);
            try { await Task.Delay(150); }
            finally { item.SetVisible(true); }
        }
    }
}
#endif
