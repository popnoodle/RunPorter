using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using static Native;
using static Tree;

internal static class Program
{
    // Individual file rights only. Generic write would also grant CREATE_PIPE_INSTANCE.
    const uint ClientRights = 0x120083;
    static readonly UTF8Encoding Utf8 = new(false, true);
    static string Pipe(string id)
    {
        Check(Regex.IsMatch(id, @"\Arunporter-[a-z0-9-]{1,64}\z"), "pipe-name");
        return @"\\.\pipe\" + id;
    }

    static unsafe NamedPipeServerStream Listen(string id, SecurityIdentifier broker, SecurityIdentifier worker)
    {
        var security = new PipeSecurity();
        security.SetOwner(worker);
        security.AddAccessRule(new PipeAccessRule(worker, PipeAccessRights.FullControl, AccessControlType.Allow));
        security.AddAccessRule(new PipeAccessRule(broker, (PipeAccessRights)ClientRights, AccessControlType.Allow));
        fixed (byte* bytes = security.GetSecurityDescriptorBinaryForm())
        {
            var attr = new SecurityAttributes { Size = sizeof(SecurityAttributes), Descriptor = bytes };
            // FIRST_PIPE_INSTANCE, DUPLEX, REJECT_REMOTE_CLIENTS, one instance.
            var h = CreateNamedPipeW(Pipe(id), 0x80003, 8, 1, 65536, 65536, 0, ref attr);
            Check(!h.IsInvalid, "pipe-create");
            return new NamedPipeServerStream(PipeDirection.InOut, false, false, h);
        }
    }

    static string? Line(StreamReader stream, int limit)
    {
        var s = new StringBuilder();
        for (;;)
        {
            int b = stream.Read();
            if (b == -1 && s.Length == 0) return null;
            if (b == 10) return s.ToString();
            Check(b != -1 && s.Length < limit, "limit");
            s.Append((char)b);
        }
    }

    static string? NextRequest(StreamReader input, NamedPipeServerStream pipe)
    {
        try { return Line(input, 65536); }
        catch (IOException e) when (!pipe.IsConnected || (e.HResult & 0xffff) is 109 or 232 or 233) { return null; }
    }

    // IsInRole ignores deny-only groups on filtered UAC tokens. Inspect all
    // TOKEN_GROUPS entries, not just enabled groups. The helper is x64 only.
    static unsafe bool Standard(WindowsIdentity identity)
    {
        if (identity.User?.IsAccountSid() != true) return false;
        int elevation = 0;
        var token = identity.AccessToken;
        if (!GetTokenInformation(token, 18, (IntPtr)(&elevation), 4, out int size) ||
            size != 4 || elevation != 1) return false; // TokenElevationTypeDefault
        if (GetTokenInformation(token, 2, IntPtr.Zero, 0, out int bytes) ||
            Marshal.GetLastWin32Error() != 122 || bytes is < 8 or > 1048576) return false;
        var groups = new byte[bytes];
        fixed (byte* data = groups)
        {
            if (!GetTokenInformation(token, 2, (IntPtr)data, bytes, out size) || size != bytes) return false;
            uint count = *(uint*)data;
            if (count > (bytes - 8) / 16) return false;
            for (int i = 0; i < count; i++)
            {
                var sid = new SecurityIdentifier(*(IntPtr*)(data + 8 + 16 * i));
                if (sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid)) return false;
            }
        }
        return true;
    }

    static void VerifyWriter(NamedPipeServerStream pipe, SecurityIdentifier expected, bool presenter = false)
    {
        bool verified = false;
        pipe.RunAsClient(() =>
        {
            using var user = WindowsIdentity.GetCurrent(true);
            verified = user?.User == expected && (presenter ? !new WindowsPrincipal(user!).IsInRole(WindowsBuiltInRole.Administrator) : Standard(user!));
        });
        Check(verified, "pipe-identity");
    }

    static NamedPipeClientStream Connect(string id, SecurityIdentifier owner)
    {
        // SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION. Neither end can
        // access resources on behalf of the other account.
        var handle = ConnectPipe(Pipe(id), ClientRights, 0, 0, 3, 0x110000, 0);
        if (handle.IsInvalid) throw new InvalidDataException("pipe-open-" + Marshal.GetLastWin32Error());
        var pipe = new NamedPipeClientStream(PipeDirection.InOut, false, true, handle);
        try
        {
            Check(pipe.GetAccessControl().GetOwner(typeof(SecurityIdentifier)) as SecurityIdentifier == owner, "pipe-owner");
            return pipe;
        }
        catch { pipe.Dispose(); throw; }
    }

    // Bind the kernel-identified writer on the return channel to the server
    // of this particular connection. No cross-account process/token rights.
    static void Bind(NamedPipeServerStream inbound, NamedPipeClientStream outbound)
    {
        Check(GetNamedPipeClientProcessId(inbound.SafePipeHandle, out uint client) &&
            GetNamedPipeServerProcessId(outbound.SafePipeHandle, out uint server) &&
            client != 0 && client == server, "pipe-peer");
    }

    static void Worker(string id, SecurityIdentifier broker, SecurityIdentifier worker, string root)
    {
        using var tree = new Tree(root, true);
        using var pipe = Listen(id, broker, worker);
        Console.WriteLine(JsonSerializer.Serialize(new { phase = "ready", workspace = tree.PolicyRoot }));
        pipe.WaitForConnection();
        using var input = new StreamReader(pipe, Utf8, false, 4096, true);
        void Reply(object value) => pipe.Write(Utf8.GetBytes(JsonSerializer.Serialize(value) + "\n"));
        string? challenge = Line(input, 80);
        VerifyWriter(pipe, broker);
        Check(challenge != null && Regex.IsMatch(challenge, @"\Arunporter-auth-[a-f0-9]{32}\z"), "pipe-challenge");
        using (var callback = Connect(challenge!, broker))
        {
            Bind(pipe, callback);
            callback.WriteByte(1);
            Check(callback.ReadByte() == 1, "pipe-confirm");
        }
        bool first = true;
        while (NextRequest(input, pipe) is string line)
        {
            using var doc = JsonDocument.Parse(line, new JsonDocumentOptions { MaxDepth = 8 });
            var req = doc.RootElement;
            if (first)
            {
                first = false;
                Check(req.GetArrayLength() == 1 && req[0].GetString() == tree.PolicyRoot, "root-binding");
                var uid = uint.Parse(worker.Value.Split('-')[^1]);
                Reply(new { ok = new { protocol = 6, uid, locations = new[] { tree.Location } } });
                continue;
            }
            try { Reply(new { ok = tree.Request(req) }); }
            catch (InvalidDataException e) { Reply(new { error = e.Message }); }
            catch (Exception) { Reply(new { error = "unavailable" }); }
        }
    }

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool PeekNamedPipe(Microsoft.Win32.SafeHandles.SafePipeHandle pipe, IntPtr buffer,
        uint size, IntPtr read, out uint available, IntPtr remaining);

    // Only a locally started, visible, unelevated presenter may answer. It
    // receives no credentials or arbitrary paths. Do not accept worker traffic.
    static void Present(string id, SecurityIdentifier broker, SecurityIdentifier self)
    {
        using var pipe = Listen(id, broker, self);
        pipe.WaitForConnection();
        using var input = new StreamReader(pipe, Utf8, false, 4096, true);
        var challenge = Line(input, 80);
        VerifyWriter(pipe, broker);
        Check(challenge != null && Regex.IsMatch(challenge, @"\Arunporter-auth-[a-f0-9]{32}\z"), "pipe-challenge");
        using (var callback = Connect(challenge!, broker))
        {
            Bind(pipe, callback);
            callback.WriteByte(1);
            Check(callback.ReadByte() == 1, "pipe-confirm");
        }
        var query = Line(input, 4096);
        Check(query != null, "view-request");
        Console.WriteLine(Convert.ToBase64String(Utf8.GetBytes(query!)));
        using var source = new StreamReader(Console.OpenStandardInput(), Utf8, false);
        // The broker closes the pipe on cancellation. Exit even if the user
        // is still reviewing the preview, so its UI can withdraw immediately.
        var answer = Task.Run(() => Line(source, 65536));
        var deadline = System.Diagnostics.Stopwatch.StartNew();
        bool done;
        do {
            done = answer.Wait(75);
            Check(deadline.Elapsed.TotalSeconds < 60 &&
                PeekNamedPipe(pipe.SafePipeHandle, IntPtr.Zero, 0, IntPtr.Zero, out var available, IntPtr.Zero)
                && available == 0, "view-cancelled");
        } while (!done);
        var result = answer.GetAwaiter().GetResult();
        Check(result != null, "view-closed");
        pipe.Write(Utf8.GetBytes(result + "\n"));
    }

    static void Bridge(string id, SecurityIdentifier worker, SecurityIdentifier broker, bool presenter=false)
    {
        using var pipe = Connect(id, worker);
        // Never send a root or request until the actual server also proves
        // its SID. The one-shot random return pipe uses the same strict DACL.
        string challenge = "runporter-auth-" + Guid.NewGuid().ToString("N");
        using (var callback = Listen(challenge, worker, broker))
        {
            pipe.Write(Utf8.GetBytes(challenge + "\n"));
            callback.WaitForConnection();
            Check(callback.ReadByte() == 1, "pipe-challenge");
            VerifyWriter(callback, worker, presenter);
            Bind(callback, pipe);
            callback.WriteByte(1);
        }
        using var source = new StreamReader(Console.OpenStandardInput(), Utf8, false);
        using var input = new StreamReader(pipe, Utf8, false, 4096, true);
        using var output = new StreamWriter(pipe, Utf8, 4096, true) { AutoFlush = true, NewLine = "\n" };
        while (Line(source, 65536) is string line)
        {
            output.WriteLine(line);
            var result = Line(input, 2 * 1024 * 1024);
            Check(result != null, "pipe-closed");
            Console.WriteLine(result);
        }
    }

    static int Main(string[] args)
    {
        Console.OutputEncoding = Utf8;
        try
        {
            Check(OperatingSystem.IsWindowsVersionAtLeast(10) && RuntimeInformation.ProcessArchitecture == Architecture.X64, "platform");
            using var identity = WindowsIdentity.GetCurrent();
            var self = identity.User!;
            bool elevated = new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
            bool standard = !elevated && Standard(identity);
            if (args is ["doctor"])
            {
                Console.WriteLine(JsonSerializer.Serialize(new { sid = self.Value, elevated, standard, runtime = Environment.Version.ToString() }));
                return 0;
            }

            SecurityIdentifier Peer(string sid)
            {
                var peer = new SecurityIdentifier(sid);
                Check(peer.IsAccountSid() && peer != self && peer.Value == sid, "separate-sid-required");
                return peer;
            }
            if (args is ["present", var viewId, var device])
            {
                Check(!elevated && Environment.UserInteractive && viewId.StartsWith("runporter-view-", StringComparison.Ordinal), "interactive-required");
                Present(viewId, Peer(device), self);
                return 0;
            }
            Check(standard, "standard-account-required");
            if (args is ["view-bridge", var id, var presenter])
            {
                Check(id.StartsWith("runporter-view-", StringComparison.Ordinal), "view-id");
                Bridge(id, Peer(presenter), self, true);
                return 0;
            }
            switch (args)
            {
                case ["worker", var pipe, var broker, var root]: Worker(pipe, Peer(broker), self, root); break;
                case ["bridge", var pipe, var worker]: Bridge(pipe, Peer(worker), self); break;
                case ["home", var home]: Owner.Guard(home, self); break;
                case ["read", var home, var name, var expected]: Owner.Read(home, name, expected, self); break;
                case ["protect"]: Owner.Crypt(true); break;
                case ["unprotect"]: Owner.Crypt(false); break;
                default: return 2;
            }
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error is InvalidDataException ? error.Message : error.GetType().Name);
            return 1;
        }
    }
}
