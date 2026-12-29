using ObsKit.NET.Native.Types;
using ObsKit.NET.Scenes;
using Segra.Backend.Core;
using Segra.Backend.Core.Models;
using Segra.Backend.Games;

namespace Segra.Backend.Recorder;

// Bound every replacement source to the same canvas for the lifetime of the
// recording. libobs updates the transform when the source dimensions change.
internal readonly record struct CaptureLayout(
    uint Width, uint Height, uint OutputWidth, uint OutputHeight, ObsBoundsType Bounds)
{
    internal static CaptureLayout Resolve(EffectiveRecordingSettings settings, uint sourceWidth, uint sourceHeight)
    {
        SettingsService.GetResolution(settings.Resolution, out uint width, out uint height);
        var bounds = settings.VideoFraming switch
        {
            VideoFraming.Fill => ObsBoundsType.ScaleOuter,
            VideoFraming.Stretch => ObsBoundsType.Stretch,
            _ => ObsBoundsType.ScaleInner
        };

        if (settings.CanvasMode != CanvasMode.Native || sourceWidth == 0 || sourceHeight == 0)
            return new(width, height, width, height, bounds);

        // Native keeps the initial aspect ratio and treats the preset height as a ceiling.
        // Match libobs output alignment so screenshots and the encoder use the same dimensions.
        if (sourceHeight <= height)
            return new(sourceWidth, sourceHeight, Math.Max(4u, sourceWidth & ~3u),
                Math.Max(2u, sourceHeight & ~1u), bounds);

        var scaledWidth = (uint)Math.Round(sourceWidth * ((double)height / sourceHeight) / 4) * 4;
        return new(sourceWidth, sourceHeight, Math.Max(4u, scaledWidth), height, bounds);
    }

    internal void Apply(SceneItem? item)
    {
        if (item == null) return;
        item.SetBounds(Bounds, Width, Height).SetPosition(0, 0);
        item.BoundsAlignment = ObsAlignment.Center;
        item.CropToBounds = Bounds == ObsBoundsType.ScaleOuter;
    }
}
