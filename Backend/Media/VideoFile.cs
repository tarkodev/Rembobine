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
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        Span<byte> bytes = stackalloc byte[(int)Math.Min(8192, length)];
        long end = length - bytes.Length;
        foreach (long offset in new[] { 0L, end / 2, end })
        {
            file.Position = offset;
            file.ReadExactly(bytes);
            hash.AppendData(bytes);
        }
        return new Stamp(length, modified, Convert.ToHexString(hash.GetHashAndReset()));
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

    internal static bool Remove(string path, string expectedIdentity) =>
        !string.IsNullOrEmpty(expectedIdentity) &&
        RemoveChecked(path, file => EmbeddedMetadataService.ReadLibraryFileIdentity(file) == expectedIdentity);

    internal static bool RemoveUnindexed(string path, Stamp expected) =>
        RemoveChecked(path, file => Sample(file) == expected);

    // Check and mark the same file for deletion, even if Explorer changes the directory
    // entry. Never fall back to deleting an unchecked path after a sharing violation.
    private static bool RemoveChecked(string path, Func<FileStream, bool> matches)
    {
        if (OperatingSystem.IsWindows())
        {
            const uint readDelete = 0x80000000 | 0x00010000;
            const uint openExisting = 3, openReparsePoint = 0x00200000, disposition = 4;
            using var handle = CreateFileW(path, readDelete, FileShare.Read, IntPtr.Zero, openExisting, openReparsePoint, IntPtr.Zero);
            if (handle.IsInvalid) throw new IOException("Unable to reserve the video for deletion.", new Win32Exception(Marshal.GetLastWin32Error()));
            using var file = new FileStream(handle, FileAccess.Read);
            if (!matches(file)) return false;
            int delete = 1;
            if (!SetFileInformationByHandle(handle, disposition, ref delete, sizeof(int)))
                throw new IOException("Unable to delete the verified video.", new Win32Exception(Marshal.GetLastWin32Error()));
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
                catch (Exception ex) { Log.Error(ex, "Unable to restore the video. Kept at {Path}", temporary); }
            }
        }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, FileShare share,
        IntPtr security, uint creation, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle file, uint infoClass, ref int value, uint size);
}
