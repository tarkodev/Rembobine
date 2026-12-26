namespace Segra.Backend.App;

internal enum NotifyIconState
{
    Idle,
    Recording
}

internal static class NotifyIconService
{
    private static NotifyIcon? _trayIcon;
    private static readonly Lock Lock = new();

    public static void Initialize(NotifyIcon trayIcon)
    {
        lock (Lock)
        {
            _trayIcon = trayIcon;
        }
    }

    // Reuse the existing tray identity. No second application shortcut or focus change.
    public static void Warn(string title, string description)
    {
        lock (Lock)
        {
            _trayIcon?.ShowBalloonTip(10000, title, description, ToolTipIcon.Warning);
        }
    }

    public static void SetNotifyIconStatus(NotifyIconState state)
    {
        lock (Lock)
        {
            if (_trayIcon == null) return;

            _trayIcon.Icon = state switch
            {
                NotifyIconState.Idle => Properties.Resources.icon,
                NotifyIconState.Recording => Properties.Resources.iconRecording,
                _ => throw new ArgumentOutOfRangeException(nameof(state), state, null)
            };
        }
    }
}
