using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text.Json;
using static Tree;

internal static partial class Program
{
    // A separate local-only, first-instance endpoint. The device process
    // never impersonates its client to touch the filesystem or run a command.
    static void AdminServer(string id, SecurityIdentifier self)
    {
        Check(id.StartsWith("runporter-admin-", StringComparison.Ordinal));
        var admins = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
        using var local = new StreamReader(Console.OpenStandardInput(), Utf8, false);
        for (;;)
        {
            using var pipe = Listen(id, admins, self);
            pipe.WaitForConnection();
            try
            {
                using var input = new StreamReader(pipe, Utf8, false, 4096, true);
                var request = Line(input, 65536);
                bool elevated = false;
                pipe.RunAsClient(() => {
                    using var user = WindowsIdentity.GetCurrent(true);
                    elevated = user != null && new WindowsPrincipal(user).IsInRole(WindowsBuiltInRole.Administrator);
                });
                Check(elevated && request != null, "local-admin-required");
                Console.WriteLine(request);
                var response = Line(local, 1024 * 1024);
                if (response == null) return;
                pipe.Write(Utf8.GetBytes(response + "\n"));
            }
            catch (Exception e) when (e is IOException or InvalidDataException) { }
        }
    }

    static void AdminRequest(string id, SecurityIdentifier owner)
    {
        Check(id.StartsWith("runporter-admin-", StringComparison.Ordinal));
        using var pipe = Connect(id, owner);
        using var local = new StreamReader(Console.OpenStandardInput(), Utf8, false);
        pipe.Write(Utf8.GetBytes((Line(local,65536) ?? throw new InvalidDataException())+"\n"));
        using var input = new StreamReader(pipe, Utf8, false);
        Console.WriteLine(Line(input, 1024*1024) ?? throw new InvalidDataException());
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool WaitNamedPipeW(string name, uint timeout);
    static void PipeHealth(string[] ids)
    {
        Check(ids.Length <= 16);
        Console.WriteLine(JsonSerializer.Serialize(ids.Select(id => {
            Check(id.StartsWith("runporter-build-",StringComparison.Ordinal));
            if (WaitNamedPipeW(Pipe(id),1)) return "available";
            return Marshal.GetLastWin32Error() switch {
                2 => "unavailable", 121 or 231 => "busy", _ => "unknown"
            };
        })));
    }

    static void ProbeSource(string root, bool create = true)
    {
        using var tree = new Tree(root,false);
        var bytes = Utf8.GetBytes("internal static class RunPorterProbe { public static int Value() => 1; }\n");
        var path = Path.Combine(root,"Probe.cs");
        if (create && !File.Exists(path))
        {
            using var file = new FileStream(path,FileMode.CreateNew,FileAccess.Write,FileShare.None);
            file.Write(bytes);
            file.Flush(true);
        }
        using var source = tree.ToolFile("Probe.cs");
        SingleFile(source);
        var read = new byte[bytes.Length];
        Check(RandomAccess.GetLength(source) == bytes.Length &&
            RandomAccess.Read(source,read,0)==bytes.Length && read.SequenceEqual(bytes), "probe-source-mismatch");
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Attributes { public uint Length; public nint Root, Name; public uint Flags; public nint Descriptor, Quality; }
    [DllImport("advapi32.dll")]
    static extern int LsaOpenPolicy(nint system, ref Attributes attributes, uint access, out nint handle);
    [DllImport("advapi32.dll")]
    static extern int LsaClose(nint handle);
    [DllImport("advapi32.dll")]
    static extern int LsaAddAccountRights(nint handle, byte[] sid, ref Native.UnicodeName rights, uint count);
    static unsafe void GrantBatch(SecurityIdentifier account)
    {
        var attributes = new Attributes { Length=(uint)sizeof(Attributes) };
        Check(LsaOpenPolicy(0, ref attributes, 0x810, out var handle)==0,"batch-policy");
        try
        {
            var sid = new byte[account.BinaryLength];
            account.GetBinaryForm(sid,0);
            const string right="SeBatchLogonRight";
            fixed(char* text=right)
            {
                var name=new Native.UnicodeName { Buffer=text, Size=(ushort)(right.Length*2), Capacity=(ushort)((right.Length+1)*2) };
                Check(LsaAddAccountRights(handle,sid,ref name,1)==0,"batch-logon");
            }
        }
        finally { LsaClose(handle); }
    }
}
