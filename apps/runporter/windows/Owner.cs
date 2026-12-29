using Microsoft.Win32.SafeHandles;
using System.Text.Json;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using static Native;
using static Tree;

internal static partial class Owner
{
    static RawSecurityDescriptor Security(SafeFileHandle handle)
    {
        // SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
        Check(GetSecurityInfo(handle, 1, 5, 0, 0, 0, 0, out var descriptor) == 0, "private-home");
        try
        {
            var bytes = new byte[GetSecurityDescriptorLength(descriptor)];
            Marshal.Copy(descriptor, bytes, 0, bytes.Length);
            return new RawSecurityDescriptor(bytes, 0);
        }
        finally { LocalFree(descriptor); }
    }

    static bool Trusted(SecurityIdentifier? owner, SecurityIdentifier sid) =>
        owner == sid || owner?.IsWellKnown(WellKnownSidType.LocalSystemSid) == true ||
        owner?.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid) == true ||
        owner?.Value == "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"; // TrustedInstaller

    internal static void CheckResults(string path, SecurityIdentifier sid)
    {
        using var tree = new Tree(path, false);
        Ancestors(tree, sid);
    }

    internal static void CheckInstallation(Tree directory) =>
        Ancestors(directory, new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null));

    static void Ancestors(Tree profile, SecurityIdentifier sid)
    {
        foreach (var handle in profile.Handles)
        {
            var acl = Security(handle);
            Check(Trusted(acl.Owner, sid) && acl.DiscretionaryAcl != null, "profile-owner");
            // A volume may permit creation of unrelated directories. No
            // untrusted principal may replace a component or rewrite its ACL.
            const FileSystemRights unsafeRights = FileSystemRights.Delete | FileSystemRights.DeleteSubdirectoriesAndFiles |
                FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership |
                FileSystemRights.WriteAttributes | FileSystemRights.WriteExtendedAttributes;
            int mask = (int)unsafeRights | 0x50000000; // GENERIC_ALL / GENERIC_WRITE
            if (handle == profile.Handles[^1]) mask |= (int)FileSystemRights.Write;
            foreach (GenericAce entry in acl.DiscretionaryAcl!)
            {
                if ((entry.AceFlags & AceFlags.InheritOnly) != 0) continue;
                Check(entry is CommonAce ace && (ace.AceQualifier == AceQualifier.AccessDenied ||
                    (ace.AceQualifier == AceQualifier.AccessAllowed &&
                    ((ace.AccessMask & mask) == 0 || Trusted(ace.SecurityIdentifier, sid)))), "profile-access");
            }
        }
    }

    // Deployment policy must be managed independently from the SSH account.
    internal static void DevPolicy(string path)
    {
        Check(Path.IsPathFullyQualified(path) && Path.GetFileName(path) == "dev-host.json");
        Console.OpenStandardOutput().Write(ProtectedFile(path));
    }

    internal static byte[] ProtectedFile(string path)
    {
        using var folder = new Tree(Path.GetDirectoryName(path)!, false);
        CheckInstallation(folder);
        using var file = folder.StateFile(Path.GetFileName(path), StateAccess.Read);
        SingleFile(file);
        var acl = Security(file);
        var admins = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
        Check(Trusted(acl.Owner, admins) && acl.DiscretionaryAcl != null, "policy-owner");
        const int mask = (int)(FileSystemRights.Write | FileSystemRights.Delete |
            FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership) | 0x50000000;
        foreach (GenericAce entry in acl.DiscretionaryAcl!)
            Check(entry is CommonAce ace && (ace.AceQualifier == AceQualifier.AccessDenied ||
                (ace.AceQualifier == AceQualifier.AccessAllowed &&
                ((ace.AccessMask & mask) == 0 || Trusted(ace.SecurityIdentifier, admins)))), "policy-access");
        var length = RandomAccess.GetLength(file);
        Check(length is > 0 and <= 65536);
        var bytes = new byte[length];
        Check(RandomAccess.Read(file, bytes, 0) == length);
        return bytes;
    }

    static void Private(SafeFileHandle handle, SecurityIdentifier sid, bool directory, bool root = false)
    {
        Check(GetFileInformationByHandle(handle, out var info) &&
            (info.Attributes & 0x410) == (directory ? 16 : 0) && (directory || info.Links == 1), "private-config");
        var acl = Security(handle);
        Check(acl.Owner == sid && acl.DiscretionaryAcl is { Count: 1 } dacl &&
            dacl[0] is CommonAce ace && !ace.IsCallback && ace.AceQualifier == AceQualifier.AccessAllowed &&
            ace.SecurityIdentifier == sid && ace.AccessMask == (int)FileSystemRights.FullControl &&
            (!root || (acl.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0) &&
            (!directory ||
                (ace.AceFlags & (AceFlags.ObjectInherit | AceFlags.ContainerInherit | AceFlags.NoPropagateInherit | AceFlags.InheritOnly))
                == (AceFlags.ObjectInherit | AceFlags.ContainerInherit)), "private-home");
    }

    static Tree Open(string home, SecurityIdentifier sid, bool create, bool spool=false)
    {
        string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        Check(Path.GetDirectoryName(home) == profile && Path.Combine(profile, Path.GetFileName(home)) == home &&
            (spool ? Path.GetFileName(home)==".rp-player-exports" : System.Text.RegularExpressions.Regex.IsMatch(Path.GetFileName(home), @"\A\.runporter(-[a-zA-Z0-9_-]{1,48})?\z")),
            "private-home");
        using var parent = new Tree(profile, false);
        Ancestors(parent, sid);
        var root = new DirectoryInfo(home);
        if (create && !root.Exists)
        {
            // CCDT prepare-ssh.ps1: install one inheritable ACE at creation.
            var acl = new DirectorySecurity();
            acl.SetAccessRuleProtection(true, false);
            acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            root.Create(acl);
        }
        var tree = new Tree(home, false);
        try { Private(tree.Handles[^1], sid, true, true); return tree; }
        catch { tree.Dispose(); throw; }
    }

    internal static Tree PlayerSpool(out string path)
    {
        using var identity=WindowsIdentity.GetCurrent();
        path=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),".rp-player-exports");
        return Open(path,identity.User!,true,true);
    }

    static bool History(string? name) => name is not null && System.Text.RegularExpressions.Regex.IsMatch(name, @"\Ahistory(?:-[a-f0-9]{64})?\z");
    static void Contents(Tree tree, string path, SecurityIdentifier sid, bool history)
    {
        foreach (var name in Directory.EnumerateFileSystemEntries(path).Select(Path.GetFileName))
        {
            if (!history && History(name)) continue;
            try
            {
                using var file = tree.StateFile(name!, StateAccess.Inspect);
                Private(file, sid, false);
            }
            catch (InvalidDataException e) when (e.Message == "missing" && name!.EndsWith("-journal", StringComparison.Ordinal))
            {
                // SQLite can remove its temporary rollback journal during enumeration.
            }
        }
    }

    static SafeFileHandle Database(Tree tree, string path, string name, SecurityIdentifier sid)
    {
        try { using var created = File.OpenHandle(Path.Combine(path, name), FileMode.CreateNew, FileAccess.Write, FileShare.ReadWrite); }
        catch (IOException e) when ((e.HResult & 0xffff) is 80 or 183) { }
        var file = tree.StateFile(name, StateAccess.Database);
        try { Private(file, sid, false); return file; }
        catch { file.Dispose(); throw; }
    }

    public static void Guard(string home, SecurityIdentifier sid)
    {
        using var tree = Open(home, sid, true);
        var histories = new HashSet<string> { "history" };
        foreach(var file in Directory.EnumerateFileSystemEntries(home))
            if (History(Path.GetFileName(file))) histories.Add(Path.GetFileName(file));
        // Only derive directory names from a pinned private config, never a path from JSON.
        if (File.Exists(Path.Combine(home, "device.json")))
        {
            using var config = tree.StateFile("device.json", StateAccess.Read);
            Private(config, sid, false);
            long length = RandomAccess.GetLength(config);
            Check(length is > 0 and <= 1048576, "private-config");
            var bytes = new byte[length];
            Check(RandomAccess.Read(config, bytes, 0) == length, "private-config");
            using var doc = JsonDocument.Parse(bytes);
            if (doc.RootElement.TryGetProperty("workspaces", out var slots))
            {
                Check(slots.GetArrayLength() <= 15, "private-config");
                foreach (var slot in slots.EnumerateArray())
                {
                    var workspace = slot.GetProperty("policy").GetProperty("grant").GetProperty("workspace").GetString()!;
                    histories.Add("history-" + Convert.ToHexString(SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(workspace))).ToLowerInvariant());
                }
            }
        }
        Check(histories.Count <= 32,"private-config");
        Contents(tree, home, sid, false);
        using var runtime = Database(tree, home, "runtime.sqlite", sid);
        using var control = Database(tree, home, "control.sqlite", sid);
        var pins = new Stack<IDisposable>();
        try
        {
            foreach (var name in histories)
            {
                string path = Path.Combine(home, name);
                Directory.CreateDirectory(path);
                var history = new Tree(path, false);
                pins.Push(history);
                Private(history.Handles[^1], sid, true);
                Contents(history, path, sid, true);
                pins.Push(Database(history, path, "files.sqlite", sid));
                pins.Push(Database(history, path, "recovery.sqlite", sid));
            }
            Console.WriteLine(JsonSerializer.Serialize(new { sid = sid.Value, location = tree.Location, histories }));
            Console.OpenStandardInput().ReadByte();
        }
        finally { foreach (var pin in pins) pin.Dispose(); }
    }

    public static void Read(string home, string name, string expected, SecurityIdentifier sid)
    {
        Check(name is "credential.dpapi" or "device.json" or "dev-host.key", "private-config");
        using var tree = Open(home, sid, false);
        Check(tree.Identity == expected, "private-home");
        using var file = tree.StateFile(name, StateAccess.Read);
        Private(file, sid, false);
        long size = RandomAccess.GetLength(file);
        Check(size is > 0 and <= 1048576, "private-config");
        var bytes = new byte[size];
        Check(RandomAccess.Read(file, bytes, 0) == size, "private-config");
        Console.OpenStandardOutput().Write(bytes);
    }

    public static unsafe void Crypt(bool encrypt)
    {
        var bytes = new byte[16385];
        int count = Console.OpenStandardInput().ReadAtLeast(bytes, bytes.Length, false);
        Check(count > 0 && count < bytes.Length, "credential");
        fixed (byte* data = bytes)
        {
            var input = new Blob { Size = count, Data = (IntPtr)data };
            // UI_FORBIDDEN, current user scope. Never use LOCAL_MACHINE.
            Blob output;
            try
            {
                Check(encrypt
                    ? CryptProtectData(ref input, 0, 0, 0, 0, 1, out output)
                    : CryptUnprotectData(ref input, 0, 0, 0, 0, 1, out output), "credential");
            }
            finally { CryptographicOperations.ZeroMemory(bytes); }
            var result = new Span<byte>((void*)output.Data, output.Size);
            try { Console.OpenStandardOutput().Write(result); }
            finally { CryptographicOperations.ZeroMemory(result); LocalFree(output.Data); }
        }
    }
}
