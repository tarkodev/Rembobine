using Microsoft.Win32.SafeHandles;
using Segra.Backend.Core.Models;
using Segra.Backend.Shared;
using Serilog;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

namespace Segra.Backend.Media;

internal static class VideoFile
{
    internal sealed record Stamp(long Length, DateTime WriteUtc, string Digest);

    internal static bool IsManaged(string path, Content.ContentType type) =>
        IsInFolder(path, FolderNames.GetVideoFolderName(type)) ||
        IsInFolder(path, FolderNames.GetLegacyVideoFolderName(type));

    internal static bool IsInFolder(string path, string folder)
    {
        if (!Path.IsPathFullyQualified(path) || !Path.GetExtension(path).Equals(".mp4", StringComparison.OrdinalIgnoreCase))
            return false;
        string root = Settings.Instance.ContentFolder;
        if (string.IsNullOrWhiteSpace(root)) return false;
        var relative = Path.GetRelativePath(root, path);
        if (Path.IsPathRooted(relative)) return false;
        var parts = relative.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (parts.Length < 2 || !VideoAccess.Paths.Equals(parts[0], folder)) return false;
        try
        {
            string current = root;
            if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) return false;
            foreach (var part in parts)
            {
                if (part is ".." or "." or "") return false;
                current = Path.Combine(current, part);
                if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) return false;
            }
            return File.Exists(current);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return false; }
    }

    // Also works on incomplete recordings which have no usable MP4 index yet.
    internal static Stamp Sample(FileStream file)
    {
        long length = file.Length;
        var modified = File.GetLastWriteTimeUtc(file.SafeFileHandle);
        return new Stamp(length, modified, SampleRange(file, 0, length));
    }

    internal static string SampleRange(FileStream file, long start, long length)
    {
        if (start < 0 || length < 0 || file.Length - start < length)
            throw new InvalidDataException("The selected recording range is no longer available.");
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        Span<byte> bytes = stackalloc byte[(int)Math.Min(8192, length)];
        long end = length - bytes.Length;
        foreach (long offset in new[] { 0L, end / 2, end })
        {
            file.Position = start + offset;
            file.ReadExactly(bytes);
            hash.AppendData(bytes);
        }
        return Convert.ToHexString(hash.GetHashAndReset());
    }

    internal static Stamp? Inspect(string path)
    {
        if (string.IsNullOrWhiteSpace(path)) return null;
        try
        {
            using var file = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            return Sample(file);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
    }

    // A copy in Explorer can retain all three sampled regions and the write
    // time. Bind a delayed request to the original Windows file object too.
    [StructLayout(LayoutKind.Sequential)]
    internal readonly record struct FileKey(ulong Volume, Guid Id);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass, out FileKey info, uint size);

    internal static FileKey? ReadKey(FileStream file)
    {
        if (!OperatingSystem.IsWindows()) return default(FileKey);
        const int fileIdInfo = 18;
        return GetFileInformationByHandleEx(file.SafeFileHandle, fileIdInfo, out var key, (uint)Marshal.SizeOf<FileKey>())
            && key.Id != Guid.Empty ? key : null;
    }

    internal sealed record RetryStamp(Stamp Contents, FileKey Key)
    {
        internal bool SameFile(FileStream file) => ReadKey(file) == Key;
    }

    internal static RetryStamp? InspectForRetry(string path)
    {
        try
        {
            using var file = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            return ReadKey(file) is { } key ? new(Sample(file), key) : null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
    }

    internal static bool IsSharingViolation(Exception ex) =>
        OperatingSystem.IsWindows() && (ex.HResult is unchecked((int)0x80070020) or unchecked((int)0x80070021)
            || ex.InnerException is Win32Exception { NativeErrorCode: 32 or 33 });

    internal static bool HasSharingLock(string path)
    {
        if (!OperatingSystem.IsWindows()) return false;
        try
        {
            using var handle = Reserve(path);
            return false;
        }
        catch (IOException ex) when (IsSharingViolation(ex)) { return true; }
    }

    internal static bool Remove(string path, string expectedIdentity, RetryStamp? expected = null) =>
        !string.IsNullOrEmpty(expectedIdentity) &&
        RemoveChecked(path, file => (expected == null || (expected.SameFile(file) && Sample(file) == expected.Contents))
            && EmbeddedMetadataService.ReadLibraryFileIdentity(file) == expectedIdentity);

    internal static bool RemoveUnindexed(string path, Stamp expected) =>
        RemoveChecked(path, file => Sample(file) == expected);

    // Keep delete access to the verified object through the rename. FileRenameInfo
    // refuses a different volume or an occupied destination, including on rollback.
    internal static void MoveChecked(string source, string destination, Func<FileStream, bool> matches)
    {
        if (OperatingSystem.IsWindows())
        {
            const uint rename = 3;
            using var file = Reserve(source);
            if (!matches(file)) throw new IOException("The file has changed.");

            byte[] name = System.Text.Encoding.Unicode.GetBytes(Path.GetFullPath(destination));
            int lengthOffset = IntPtr.Size * 2;
            var buffer = new byte[lengthOffset + sizeof(int) + name.Length + 2];
            BitConverter.TryWriteBytes(buffer.AsSpan(lengthOffset), name.Length);
            name.CopyTo(buffer, lengthOffset + sizeof(int));
            if (!RenameByHandle(file.SafeFileHandle, rename, buffer, (uint)buffer.Length))
                throw new IOException("Could not move the verified file.", new Win32Exception(Marshal.GetLastWin32Error()));
            return;
        }

        using (var file = File.OpenRead(source))
            if (!matches(file)) throw new IOException("The file has changed.");
        File.Move(source, destination);
        try
        {
            using var moved = File.OpenRead(destination);
            if ((File.GetAttributes(destination) & FileAttributes.ReparsePoint) != 0 || !matches(moved))
                throw new IOException("The file changed while moving.");
        }
        catch
        {
            try { File.Move(destination, source); }
            catch (Exception ex) { Log.Error(ex, "Unable to undo move. Kept at {Path}", destination); }
            throw;
        }
    }

    [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]
    private static extern bool RenameByHandle(SafeFileHandle file, uint infoClass, byte[] value, uint size);

    private static FileStream Reserve(string path)
    {
        const uint readDelete = 0x80000000 | 0x00010000;
        const uint openExisting = 3, openReparsePoint = 0x00200000;
        var handle = CreateFileW(path, readDelete, FileShare.Read, IntPtr.Zero, openExisting, openReparsePoint, IntPtr.Zero);
        try
        {
            if (handle.IsInvalid) throw new IOException("Unable to reserve the file.", new Win32Exception(Marshal.GetLastWin32Error()));
            if ((File.GetAttributes(handle) & FileAttributes.ReparsePoint) != 0) throw new IOException("The file is a link.");
            return new FileStream(handle, FileAccess.Read);
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    private static void SetDeletion(FileStream file, bool delete)
    {
        const uint disposition = 4;
        int value = delete ? 1 : 0;
        if (!SetFileInformationByHandle(file.SafeFileHandle, disposition, ref value, sizeof(int)))
            throw new IOException("Unable to mark the verified file for deletion.", new Win32Exception(Marshal.GetLastWin32Error()));
    }

    // A player or scanner holding either half of a recording must not leave the
    // other half missing when Empty Trash is retried.
    internal static void RemoveGroup((string Path, Func<FileStream, bool> Matches)[] parts)
    {
        const string changed = "A trash file has changed. Keeping it.";
        if (!OperatingSystem.IsWindows())
        {
            foreach (var part in parts)
            {
                using var file = File.OpenRead(part.Path);
                if (!part.Matches(file)) throw new IOException(changed);
            }
            foreach (var part in parts)
                if (!RemoveChecked(part.Path, part.Matches)) throw new IOException(changed);
            return;
        }
        var files = new List<FileStream>();
        int marked = 0;
        try
        {
            foreach (var part in parts)
            {
                var file = Reserve(part.Path);
                files.Add(file);
                if (!part.Matches(file)) throw new IOException(changed);
            }
            foreach (var file in files)
            {
                SetDeletion(file, true);
                marked++;
            }
        }
        catch
        {
            foreach (var file in files.Take(marked))
            {
                try { SetDeletion(file, false); }
                catch (Exception ex) { Log.Error(ex, "Unable to undo a partial deletion of a verified file"); }
            }
            throw;
        }
        finally { foreach (var file in files) file.Dispose(); }
    }

    // Check and mark the same file for deletion, even if Explorer changes the directory
    // entry. Never fall back to deleting an unchecked path after a sharing violation.
    internal static bool RemoveChecked(string path, Func<FileStream, bool> matches)
    {
        if (OperatingSystem.IsWindows())
        {
            using var file = Reserve(path);
            if (!matches(file)) return false;
            SetDeletion(file, true);
            return true;
        }

        // POSIX unlink is path-based. Claim a private name, check it again, and never
        // overwrite a file that has appeared at the original name during rollback.
        using (var file = File.OpenRead(path))
            if (!matches(file)) return false;
        string temporary = Path.Combine(Path.GetDirectoryName(path)!, $".rembobine-{Guid.NewGuid():N}.deleting");
        File.Move(path, temporary);
        bool removed = false;
        try
        {
            if ((File.GetAttributes(temporary) & FileAttributes.ReparsePoint) != 0) return false;
            using var file = File.OpenRead(temporary);
            if (!matches(file)) return false;
            File.Delete(temporary);
            return removed = true;
        }
        finally
        {
            if (!removed)
            {
                try { File.Move(temporary, path); }
                catch (Exception ex) { Log.Error(ex, "Unable to restore the file. Kept at {Path}", temporary); }
            }
        }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, FileShare share,
        IntPtr security, uint creation, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle file, uint infoClass, ref int value, uint size);
}
