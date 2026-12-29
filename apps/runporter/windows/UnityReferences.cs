using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using static Tree;

// The local owner imports metadata, never a command. An editor may live on
// a developer-writable volume which the builder must not be able to read.
// Only the resulting content digest goes into the three grants.
internal sealed class UnityReferences
{
    static readonly string[] Framework = ["mscorlib.dll", "System.dll", "System.Core.dll", "netstandard.dll"];
    static readonly Regex Engine = new(@"\AUnityEngine(?:\.[A-Za-z0-9_]+)*\.dll\z");
    static readonly Regex Extra = new(@"\Aextra\.[A-Za-z_][A-Za-z0-9_.-]{0,95}\.dll\z");
    readonly SortedDictionary<string, byte[]> files = new(StringComparer.Ordinal);
    long remaining = 128L << 20;

    void Read(Tree folder, string name, string suffix = "", string? source = null)
    {
        Check(files.Count < 512 && (Framework.Contains(name) || Engine.IsMatch(name) || Extra.IsMatch(name)), "unity-reference");
        using var handle = folder.ToolFile(source ?? name + suffix);
        using var stream = new FileStream(handle, FileAccess.Read);
        long length = stream.Length;
        Check(length > 0 && (remaining -= length) >= 0, "unity-size");
        var bytes = new byte[(int)length];
        stream.ReadExactly(bytes);
        files.Add(name, bytes);
    }

    string Digest(string version)
    {
        Check(Framework.All(files.ContainsKey) && files.ContainsKey("UnityEngine.CoreModule.dll"), "unity-core");
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        hash.AppendData(Encoding.UTF8.GetBytes("runporter-unity-1\0" + version + "\0"));
        foreach (var (name, data) in files)
        {
            hash.AppendData(Encoding.UTF8.GetBytes(name + "\0"));
            hash.AppendData(SHA256.HashData(data));
        }
        return Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
    }

    // A separate copy for each builder. Store inert .ref files, outside the
    // runtime DLL search path. Never accept a cache location over the pipe.
    static string Installation => Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory);
    static string Location(SecurityIdentifier builder, string digest)
    {
        Check(Regex.IsMatch(digest, @"\A[0-9a-f]{64}\z") &&
                Installation.StartsWith(@"C:\Program Files\", StringComparison.Ordinal), "unity-installation");
        var key = SHA256.HashData(Encoding.ASCII.GetBytes(builder.Value + ":" + digest));
        return Path.Combine(Installation, "unity-" + Convert.ToHexString(key).ToLowerInvariant());
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    static extern bool LookupAccountSidW(string? system, byte[] sid, StringBuilder account, ref uint size,
            StringBuilder domain, ref uint domainSize, out uint use);

    public static UnityReferences Import(string editor, string version, SecurityIdentifier builder, string? libraries, string apiProfile)
    {
        var sid = new byte[builder.BinaryLength];
        builder.GetBinaryForm(sid, 0);
        uint a = 256, b = 256;
        Check(builder.IsAccountSid() && LookupAccountSidW(null, sid, new StringBuilder(256), ref a,
                new StringBuilder(256), ref b, out var use) && use == 1, "unity-builder-user");
        using var install = new Tree(Installation, false);
        Owner.CheckInstallation(install);
        // Tree pins canonical components on one local NTFS volume and rejects
        // junctions, links, alternate streams and device names. No Unity launch.
        using var root = new Tree(editor, true);
        using var exe = root.ToolFile("Unity.exe");
        string? product = FileVersionInfo.GetVersionInfo(Path.Combine(editor, "Unity.exe")).ProductVersion;
        Check(product != null && Regex.IsMatch(product, @"\A" + Regex.Escape(version) + @"(?:_[0-9a-fA-F]+)?\z"),
                "unity-editor-version");
        var result = new UnityReferences();
        var mono = Path.Combine(editor, apiProfile == "unity-4.8" ? @"Data\UnityReferenceAssemblies\unity-4.8-api" : @"Data\MonoBleedingEdge\lib\mono\4.7.1-api");
        using var api = new Tree(mono, true);
        using var facades = new Tree(Path.Combine(mono, "Facades"), true);
        foreach (string name in Framework) result.Read(name == "netstandard.dll" ? facades : api, name);
        var engine = Path.Combine(editor, @"Data\Managed\UnityEngine");
        using var modules = new Tree(engine, true);
        foreach (var name in modules.ToolNames())
            if (Engine.IsMatch(name)) result.Read(modules, name);

        // Only a local admin can select this curated directory. Do not
        // automatically resolve libraries from project or package files.
        if (libraries != null)
        {
            using var libs = new Tree(libraries, true);
            foreach (var name in libs.ToolNames())
            {
                Check(Extra.IsMatch("extra." + name) && !result.files.ContainsKey(name), "unity-library");
                result.Read(libs, "extra." + name, source: name);
            }
        }
        string digest = result.Digest(version);
        string destination = Location(builder, digest);
        if (!Directory.Exists(destination))
        {
            var acl = new DirectorySecurity();
            acl.SetAccessRuleProtection(true, false);
            foreach (var user in new[] { new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                                new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), builder })
                acl.AddAccessRule(new FileSystemAccessRule(user,
                        user == builder ? FileSystemRights.Read : FileSystemRights.FullControl,
                        InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                        PropagationFlags.None, AccessControlType.Allow));
            var staging = new DirectoryInfo(Path.Combine(Installation, "import-" + Guid.NewGuid().ToString("N")));
            staging.Create(acl);
            try
            {
                result.Save(staging.FullName, ".ref");
                Directory.Move(staging.FullName, destination);
            }
            finally { if (Directory.Exists(staging.FullName)) staging.Delete(true); }
        }
        // Re-import is idempotent, but never silently repair a changed set.
        return Load(version, digest, builder);
    }

    public static UnityReferences Load(string version, string digest, SecurityIdentifier builder)
    {
        using var folder = new Tree(Location(builder, digest), false);
        Owner.CheckInstallation(folder);
        var pack = new UnityReferences();
        foreach (string name in folder.ToolNames())
        {
            Check(name.EndsWith(".dll.ref", StringComparison.Ordinal), "unity-reference");
            pack.Read(folder, name[..^4], ".ref");
        }
        Check(pack.Digest(version) == digest, "unity-reference-version");
        return pack;
    }

    string[] Save(string folder, string suffix)
    {
        var paths = new List<string>();
        foreach (var (name, bytes) in files)
        {
            string path = Path.Combine(folder, name + suffix);
            using var file = File.Open(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            file.Write(bytes);
            paths.Add(path);
        }
        return paths.ToArray();
    }

    public string Id(string version) => Digest(version);

    public string[] Stage(string temp) =>
            Save(Directory.CreateDirectory(Path.Combine(temp, "references")).FullName, "");
}
