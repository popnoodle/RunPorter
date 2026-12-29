using Microsoft.Win32.SafeHandles;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using static Native;

// No path-based reopen after authorization. Start at a local fixed NTFS volume,
// then open a single component relative to its live parent. No network fallback.
internal sealed class Tree : IDisposable
{
    readonly List<SafeFileHandle> pins = new();
    internal IReadOnlyList<SafeFileHandle> Handles => pins;
    internal enum StateAccess { Inspect, Read, Database }
    internal SafeFileHandle ToolFile(string name) =>
        Child(pins[^1], name, prefix[2..] + "\\" + name, read: true, directory: false);
    internal SafeFileHandle ReviewFile(string name) =>
        Child(pins[^1],name,prefix[2..]+"\\"+name,true,false,share:1,write:true);
    internal static void SingleFile(SafeFileHandle file) => Check((Describe(file).Attributes&16)==0);
    internal bool ToolDirectory(string name) {
        using var handle=Child(pins[^1],name,prefix[2..]+"\\"+name,read:false,directory:false);
        return (Describe(handle).Attributes & 16)!=0;
    }
    internal List<string> ToolNames() => List(pins[^1], 2048, true);
    internal SafeFileHandle StateFile(string name, StateAccess mode) =>
        Child(pins[^1], name, prefix[2..] + "\\" + name,
            read: mode != StateAccess.Inspect, directory: false, security: true,
            share: mode switch { StateAccess.Inspect => 7, StateAccess.Database => 3, _ => 1 });
    readonly List<string> chain = new();
    readonly string prefix;
    internal string Identity => string.Join(",", chain);
    public object Location => new { chain, origin = (string?)null };
    public string PolicyRoot => "/" + prefix[0] + prefix[2..].Replace('\\', '/');
    public static void Check(bool ok, string reason = "unsafe-path")
    {
        if (!ok) throw new InvalidDataException(reason);
    }

    static readonly Regex Reserved = new(
        @"^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³]) *(?:\.|$)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    internal static void Component(string name)
    {
        Check(name.Length is > 0 and <= 255 && name[^1] != ' ' && name[^1] != '.' &&
            name.IsNormalized() && !Reserved.IsMatch(name) &&
            !name.Any(c => c < 32 || "\\/:*?\"<>|".Contains(c)) &&
            Encoding.UTF8.GetByteCount(name) <= 255);
    }

    static Info Describe(SafeFileHandle h)
    {
        if (!GetFileInformationByHandle(h, out var info)) throw new IOException();
        // Reparse tags include junctions, mount points, symlinks and cloud placeholders.
        Check((info.Attributes & (0x400 | 0x1000 | 0x40000 | 0x400000)) == 0);
        Check((info.Attributes & 16) != 0 || info.Links == 1, "hard-link");
        return info;
    }

    static unsafe SafeFileHandle Child(SafeFileHandle parent, string name, string canonical,
        bool read, bool directory, bool security = false, uint? share = null, bool write=false)
    {
        Component(name);
        SafeFileHandle file;
        fixed (char* text = name)
        {
            var n = new UnicodeName { Size = (ushort)(name.Length * 2), Capacity = (ushort)(name.Length * 2), Buffer = text };
            var attr = new ObjectAttributes { Size = sizeof(ObjectAttributes), Root = parent.DangerousGetHandle(),
                Name = &n, Attributes = 0x1000 }; // OBJ_DONT_REPARSE
            IntPtr* status = stackalloc IntPtr[2];
            // FILE_OPEN, FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT
            int result = NtCreateFile(out file, (write ? 0x100083u : read ? 0x100081u : 0x100080u) | (security ? 0x20000u : 0), ref attr, status,
                IntPtr.Zero, 0, share ?? (read && !directory ? 1u : 3u), 1, 0x200020, IntPtr.Zero, 0);
            GC.KeepAlive(parent);
            if (result != 0) throw new InvalidDataException((uint)result switch
            {
                0xc0000034 => "missing",
                0xc0000022 or 0xc000050b => "unsafe-path", // access denied or reparse encountered
                _ => "unavailable"
            });
        }
        try
        {
            var info = Describe(file);
            Check(!directory || (info.Attributes & 16) != 0);
            var actual = new StringBuilder(32768);
            uint length = GetFinalPathNameByHandleW(file, actual, (uint)actual.Capacity, 4); // VOLUME_NAME_NONE
            Check(length > 0 && length < actual.Capacity && actual.ToString() == canonical, "alias");
            return file;
        }
        catch { file.Dispose(); throw; }
    }

    public Tree(string root, bool workspace)
    {
        prefix = root;
        Check(Regex.IsMatch(root, @"^[A-Z]:\\") && root.Length <= 4096);
        var parts = root[3..].Split('\\');
        Check(parts.Length <= 64);
        foreach (var name in parts) Component(name);
        var device = new StringBuilder(1024);
        Check(QueryDosDeviceW(root[..2], device, 1024) > 0 &&
            Regex.IsMatch(device.ToString(), @"^\\Device\\HarddiskVolume[0-9]+$"));
        var drive = new DriveInfo(root[..3]);
        Check(drive.DriveType == DriveType.Fixed && drive.DriveFormat == "NTFS");
        try
        {
            var volume = CreateFileW(@"\\?\" + root[..3], workspace ? 0x80u : 0x20080u, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
            pins.Add(volume);
            chain.Add(Describe(volume).Id);
            string path = "";
            for (int i = 0; i < parts.Length; i++)
            {
                path += "\\" + parts[i];
                var next = Child(pins[^1], parts[i], path, !workspace || i == parts.Length - 1, true, !workspace);
                pins.Add(next);
                chain.Add(Describe(next).Id);
            }
        }
        catch { Dispose(); throw; }
    }

    public void Dispose()
    {
        foreach (var handle in pins) handle.Dispose();
        pins.Clear();
    }

    static (string Version, long Size, bool Directory, long Changed) Snapshot(SafeFileHandle h)
    {
        var info = Describe(h);
        byte[] basic = new byte[40];
        Check(GetFileInformationByHandleEx(h, 0, basic, 40));
        long changed = BitConverter.ToInt64(basic, 24);
        var id = $"{info.Id}:{info.Length}:{Convert.ToHexString(basic, 0, 8)}:{Convert.ToHexString(basic, 16, 20)}";
        var version = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(id))).ToLowerInvariant();
        return (version, info.Length, (info.Attributes & 16) != 0, changed);
    }

    // FILE_ID_BOTH_DIR_INFO. Use a fresh directory handle per enumeration.
    static List<string> List(SafeFileHandle h, int maxEntries, bool strict = false)
    {
        var names = new List<string>();
        var buffer = new byte[65536];
        int kind = 11; // FileIdBothDirectoryRestartInfo
        int visited = 0;
        while (true)
        {
            if (!GetFileInformationByHandleEx(h, kind, buffer, (uint)buffer.Length))
            {
                Check(Marshal.GetLastWin32Error() == 18); // ERROR_NO_MORE_FILES
                break;
            }
            kind = 10;
            int i = 0;
            while (true)
            {
                int next = BitConverter.ToInt32(buffer, i);
                uint flags = BitConverter.ToUInt32(buffer, i + 56);
                int bytes = BitConverter.ToInt32(buffer, i + 60);
                Check(bytes is > 0 and <= 510 && bytes % 2 == 0);
                string? name;
                try { name = new UnicodeEncoding(false, false, true).GetString(buffer, i + 104, bytes); }
                catch (DecoderFallbackException) { name = null; }
                if (name != "." && name != "..")
                {
                    Check(++visited <= maxEntries, "limit");
                    if (strict)
                    {
                        Check(name != null && (flags & (0x400 | 0x1000 | 0x40000 | 0x400000)) == 0);
                        Component(name!);
                    }
                    if (name != null && (flags & (0x400 | 0x1000 | 0x40000 | 0x400000)) == 0)
                    {
                        try { Component(name); names.Add(name); }
                        catch (InvalidDataException) { /* Not addressable under this policy. */ }
                    }
                }
                if (next == 0) break;
                Check(next >= 104 + bytes && next <= buffer.Length - i - 104);
                i += next;
            }
        }
        names.Sort(StringComparer.Ordinal);
        return names;
    }

    public object Request(JsonElement request)
    {
        var op = request.GetProperty("op").GetString();
        Check(op is "inspect" or "list" or "chunk" or "read", "read-only");
        if (op == "inspect") Check(!request.GetProperty("mutation").GetBoolean(), "read-only");
        var reference = request.GetProperty("ref");
        Check(reference.GetProperty("root").GetInt32() == 0);
        string path = reference.GetProperty("path").GetString()!;
        var opened = new List<SafeFileHandle>();
        try
        {
            var h = pins[^1];
            string canonical = prefix[2..];
            if (path != ".")
            {
                var parts = path.Split('/');
                Check(path.Length <= 4096 && parts.Length <= 64);
                for (int i = 0; i < parts.Length; i++)
                {
                    var name = parts[i];
                    Check(!Regex.IsMatch(name, @"^\.(git|hg|svn|ssh|codex|claude|cursor|vscode|husky)$",
                        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant), "explicit-deny");
                    canonical += "\\" + name;
                    h = Child(h, name, canonical, i == parts.Length - 1, i < parts.Length - 1);
                    opened.Add(h);
                }
            }
            var before = Snapshot(h);
            if (reference.TryGetProperty("version", out var expected))
                Check(expected.GetString() == before.Version, "conflict");
            if (op == "inspect")
                return new { kind = before.Directory ? "directory" : "file", size = before.Size,
                    version = before.Version, links = 1, changed = before.Changed.ToString(), executable = false };
            Check(reference.GetProperty("version").GetString() == before.Version, "conflict");
            Check(before.Directory == (op == "list"), "type");
            object result;
            if (op == "list") {
                int bound=request.TryGetProperty("maxEntries",out var requested) ? requested.GetInt32() : 1024;
                Check(bound is >0 and <=8192,"limit");
                result = List(h, Math.Max(bound,1024));
            }
            else
            {
                long offset = op == "chunk" ? request.GetProperty("offset").GetInt64() : 0;
                Check(offset >= 0 && offset <= before.Size && (offset <= 8192L * 1024 * 1024 || offset >= before.Size - 262144), "limit");
                Check(op == "chunk" || before.Size <= 1024 * 1024, "limit");
                int size = (int)Math.Min(before.Size - offset, op == "chunk" ? 65536 : 1024 * 1024);
                var data = new byte[size];
                Check(RandomAccess.Read(h, data, offset) == size, "conflict");
                result = Convert.ToBase64String(data);
            }
            Check(Snapshot(h) == before, "conflict");
            return result;
        }
        finally { foreach (var handle in opened) handle.Dispose(); }
    }
}
