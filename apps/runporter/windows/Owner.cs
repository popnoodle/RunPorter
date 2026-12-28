using Microsoft.Win32.SafeHandles;
using System.Text.Json;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using static Native;
using static Tree;

internal static class Owner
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

    static Tree Open(string home, SecurityIdentifier sid, bool create)
    {
        string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        Check(Path.GetDirectoryName(home) == profile && Path.Combine(profile, Path.GetFileName(home)) == home &&
            System.Text.RegularExpressions.Regex.IsMatch(Path.GetFileName(home), @"\A\.runporter(-[a-zA-Z0-9_-]{1,48})?\z"),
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

    static void Contents(Tree tree, string path, SecurityIdentifier sid, bool history)
    {
        foreach (var name in Directory.EnumerateFileSystemEntries(path).Select(Path.GetFileName))
        {
            if (!history && name == "history") continue;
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
        string path = Path.Combine(home, "history");
        Directory.CreateDirectory(path);
        using var history = new Tree(path, false);
        Private(history.Handles[^1], sid, true);
        Contents(tree, home, sid, false);
        Contents(history, path, sid, true);
        // Hold non-delete-sharing handles until the owner has closed SQLite.
        using var runtime = Database(tree, home, "runtime.sqlite", sid);
        using var control = Database(tree, home, "control.sqlite", sid);
        using var files = Database(history, path, "files.sqlite", sid);
        Console.WriteLine(JsonSerializer.Serialize(new { sid = sid.Value, location = tree.Location }));
        Console.OpenStandardInput().ReadByte();
    }

    public static void Read(string home, string name, string expected, SecurityIdentifier sid)
    {
        Check(name is "credential.dpapi" or "device.json", "private-config");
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
