using System.Runtime.InteropServices;
using System.Runtime.Versioning;

namespace Segra.Backend.Media;

internal static class WindowsRecycleBin
{
    internal static void Move(string backup, string original, Func<FileStream, bool> matches)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Windows Recycle Bin is unavailable.");
        if (!CreateHardLinkW(original, backup, IntPtr.Zero))
            throw new IOException("This volume cannot keep a safety link.", Marshal.GetExceptionForHR(Marshal.GetHRForLastWin32Error()));

        Exception? error = null;
        var worker = new Thread(() =>
        {
            try { Recycle(original, matches); }
            catch (Exception ex) { error = ex; }
        })
        { IsBackground = true, Name = "Windows Recycle Bin" };
        worker.SetApartmentState(ApartmentState.STA);
        worker.Start();
        worker.Join();
        if (error != null) throw new IOException("Windows could not confirm a recoverable deletion.", error);
    }

    [SupportedOSPlatform("windows")]
    private static void Recycle(string path, Func<FileStream, bool> matches)
    {
        var op = (IFileOperation)Activator.CreateInstance(Type.GetTypeFromCLSID(new("3ad05575-8857-4850-9277-11b85bdb8e09"), true)!)!;
        IntPtr item = IntPtr.Zero;
        try
        {
            // RECYCLEONDELETE and EARLYFAILURE. No UI, connected files or elevation.
            op.SetOperationFlags(0x00080000 | 0x00100000 | 0x0004 | 0x0010 | 0x0200 | 0x0400 | 0x2000);
            Guid shellItem = new("43826d1e-e718-42ee-bc55-a1e261c37bfe");
            Marshal.ThrowExceptionForHR(SHCreateItemFromParsingName(path, IntPtr.Zero, ref shellItem, out item));
            var check = new RecycleCheck(path, matches);
            op.DeleteItem(item, check);
            op.PerformOperations();
            if (op.GetAnyOperationsAborted() || !check.Recycled || Path.Exists(path))
                throw new IOException("Windows did not return a Recycle Bin item.");
        }
        finally
        {
            if (item != IntPtr.Zero) Marshal.Release(item);
            Marshal.FinalReleaseComObject(op);
        }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CreateHardLinkW(string name, string existing, IntPtr security);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IntPtr item);

    [ComImport, Guid("947AAB5F-0A5C-4C13-B4D6-4BF7836FC9F8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileOperation
    {
        void Advise(IntPtr sink, out uint cookie);
        void Unadvise(uint cookie);
        void SetOperationFlags(uint flags);
        void SetProgressMessage(IntPtr message);
        void SetProgressDialog(IntPtr dialog);
        void SetProperties(IntPtr properties);
        void SetOwnerWindow(IntPtr window);
        void ApplyPropertiesToItem(IntPtr item);
        void ApplyPropertiesToItems(IntPtr items);
        void RenameItem(IntPtr item, IntPtr name, IntPtr sink);
        void RenameItems(IntPtr items, IntPtr name);
        void MoveItem(IntPtr item, IntPtr destination, IntPtr name, IntPtr sink);
        void MoveItems(IntPtr items, IntPtr destination);
        void CopyItem(IntPtr item, IntPtr destination, IntPtr name, IntPtr sink);
        void CopyItems(IntPtr items, IntPtr destination);
        void DeleteItem(IntPtr item, [MarshalAs(UnmanagedType.Interface)] IRecycleProgress sink);
        void DeleteItems(IntPtr items);
        void NewItem(IntPtr destination, uint attributes, IntPtr name, IntPtr template, IntPtr sink);
        void PerformOperations();
        [return: MarshalAs(UnmanagedType.Bool)] bool GetAnyOperationsAborted();
    }
}

[ComVisible(true), Guid("04b0f1a7-9490-44bc-96e1-4296a31252e2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IRecycleProgress
{
    void StartOperations();
    void FinishOperations(int result);
    void PreRenameItem(uint flags, IntPtr item, IntPtr name);
    void PostRenameItem(uint flags, IntPtr item, IntPtr name, int result, IntPtr created);
    void PreMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name);
    void PostMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int result, IntPtr created);
    void PreCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name);
    void PostCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int result, IntPtr created);
    [PreserveSig] int PreDeleteItem(uint flags, IntPtr item);
    void PostDeleteItem(uint flags, IntPtr item, int result, IntPtr created);
    void PreNewItem(uint flags, IntPtr folder, IntPtr name);
    void PostNewItem(uint flags, IntPtr folder, IntPtr name, IntPtr template, uint attributes, int result, IntPtr created);
    void UpdateProgress(uint total, uint completed);
    void ResetTimer();
    void PauseTimer();
    void ResumeTimer();
}

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class RecycleCheck(string path, Func<FileStream, bool> matches) : IRecycleProgress
{
    internal bool Recycled { get; private set; }

    public int PreDeleteItem(uint flags, IntPtr item)
    {
        const int cancelled = unchecked((int)0x800704C7);
        try
        {
            if ((flags & 0x80) == 0 || File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint)) return cancelled;
            using var file = File.OpenRead(path);
            return matches(file) ? 0 : cancelled;
        }
        catch { return cancelled; }
    }

    public void PostDeleteItem(uint flags, IntPtr item, int result, IntPtr created) =>
        Recycled = result >= 0 && created != IntPtr.Zero;

    public void StartOperations() { }
    public void FinishOperations(int result) { }
    public void PreRenameItem(uint flags, IntPtr item, IntPtr name) { }
    public void PostRenameItem(uint flags, IntPtr item, IntPtr name, int result, IntPtr created) { }
    public void PreMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name) { }
    public void PostMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int result, IntPtr created) { }
    public void PreCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name) { }
    public void PostCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int result, IntPtr created) { }
    public void PreNewItem(uint flags, IntPtr folder, IntPtr name) { }
    public void PostNewItem(uint flags, IntPtr folder, IntPtr name, IntPtr template, uint attributes, int result, IntPtr created) { }
    public void UpdateProgress(uint total, uint completed) { }
    public void ResetTimer() { }
    public void PauseTimer() { }
    public void ResumeTimer() { }
}
