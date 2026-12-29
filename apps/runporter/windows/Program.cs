using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using static Native;
using static Tree;

internal static partial class Program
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
    internal static unsafe bool Standard(WindowsIdentity identity)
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

    static void Authenticate(StreamReader input, NamedPipeServerStream pipe, SecurityIdentifier broker)
    {
        string? challenge = Line(input, 80);
        VerifyWriter(pipe, broker);
        Check(challenge != null && Regex.IsMatch(challenge, @"\Arunporter-auth-[a-f0-9]{32}\z"), "pipe-challenge");
        using var callback = Connect(challenge!, broker);
        Bind(pipe, callback);
        callback.WriteByte(1);
        Check(callback.ReadByte() == 1, "pipe-confirm");
    }

    static void BuildWorker(string id, SecurityIdentifier broker, SecurityIdentifier self)
    {
        Check(id.StartsWith("runporter-build-", StringComparison.Ordinal));
        using var local = new StreamReader(Console.OpenStandardInput(), Utf8, false);
        using var grants = JsonDocument.Parse(Line(local, 1024 * 1024)!);
        var approved = grants.RootElement.EnumerateArray().Select(e=>e.GetRawText()).ToHashSet();
        Check(approved.Count is > 0 and <= 64);
        for (;;)
        {
            using var pipe = Listen(id, broker, self);
            Console.WriteLine("{\"phase\":\"ready\"}");
            pipe.WaitForConnection();
            using var input = new StreamReader(pipe, Utf8, false, 65536, true);
            try
            {
                Authenticate(input, pipe, broker);
                // No source data until both owners' complete grants match.
                var binding = Line(input, 1024 * 1024);
                Check(binding != null && approved.Contains(binding), "unapproved-task");
                using var grant = JsonDocument.Parse(binding!);
                pipe.WriteByte(1);
                using var doc = JsonDocument.Parse(Line(input, Build.MaxRequest)!,new JsonDocumentOptions{MaxDepth=9});
                void Reply(object value) => pipe.Write(Utf8.GetBytes(JsonSerializer.Serialize(value) + "\n"));
                bool Connected() => PeekNamedPipe(pipe.SafePipeHandle, IntPtr.Zero, 0, IntPtr.Zero, out var bytes, IntPtr.Zero) && bytes == 0;
                try { Reply(Build.Run(doc.RootElement, grant.RootElement.GetProperty("spec"),binding!, self, Connected, Reply)); }
                // Build.Run only signals cancellation after job and profile cleanup.
                catch (OperationCanceledException) { Reply(new { cancelled = true }); }
            }
            catch (Exception e) { Console.Error.WriteLine(e is InvalidDataException ? e.Message : "build-unavailable"); }
        }
    }

    static void OwnerChannel(string id, SecurityIdentifier self)
    {
        Check(id.StartsWith("runporter-draft-", StringComparison.Ordinal));
        using var pipe=Listen(id, self, self);
        Console.WriteLine("ready");
        pipe.WaitForConnection();
        using var input = new StreamReader(pipe,Utf8,false,4096,true);
        Authenticate(input,pipe,self);
        Console.WriteLine(Line(input,65536) ?? throw new InvalidDataException());
        using var replies = new StreamReader(Console.OpenStandardInput(),Utf8,false);
        while (Line(replies,65536) is string line)
            pipe.Write(Utf8.GetBytes(line+"\n"));
    }

    static bool Worker(string id, SecurityIdentifier broker, SecurityIdentifier worker, string root, string? release)
    {
        using var tree = new Tree(root, true);
        using var pipe = Listen(id, broker, worker);
        Console.WriteLine(JsonSerializer.Serialize(new { phase = "ready", workspace = tree.PolicyRoot }));
        pipe.WaitForConnection();
        using var input = new StreamReader(pipe, Utf8, false, 4096, true);
        void Reply(object value) => pipe.Write(Utf8.GetBytes(JsonSerializer.Serialize(value) + "\n"));
        Authenticate(input, pipe, broker);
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
            // Only the bound device on this authenticated local pipe can
            // request another one-shot connection for a policy reload.
            if (release != null && req.ValueKind == JsonValueKind.Object &&
                req.TryGetProperty("op", out var op) && op.ValueKind == JsonValueKind.String)
            {
                if (op.GetString() == "paired-version") { Reply(new { ok = release }); continue; }
                if (op.GetString() == "paired-reload")
                {
                    Reply(new { ok = true });
                    // Wait for the old bridge to release the sole instance.
                    while (NextRequest(input, pipe) != null) { }
                    return true;
                }
            }
            try { Reply(new { ok = tree.Request(req) }); }
            catch (InvalidDataException e) { Reply(new { error = e.Message }); }
            catch (Exception) { Reply(new { error = "unavailable" }); }
        }
        return false;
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

    static void Bridge(string id, SecurityIdentifier worker, SecurityIdentifier broker, bool presenter=false, bool build=false)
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
        if(worker == broker) {
            Check(id.StartsWith("runporter-draft-",StringComparison.Ordinal));
            output.WriteLine(Line(source,65536) ?? throw new InvalidDataException());
            while(Line(input,65536) is string row) {
                Console.WriteLine(row);
                if(row == "{\"done\":true}" || row.StartsWith("{\"error\":",StringComparison.Ordinal)) return;
            }
            throw new InvalidDataException("draft-closed");
        }
        if(build) {
            Check(id.StartsWith("runporter-build-", StringComparison.Ordinal));
            output.WriteLine(Line(source,1024 * 1024) ?? throw new InvalidDataException());
            Check(pipe.ReadByte() == 1,"unapproved-task");
            output.WriteLine(Line(source, Build.MaxRequest) ?? throw new InvalidDataException());
            // Keep reading replies after the parent requests cancellation.
            // EOF also requests cleanup if the parent disappears.
            _ = Task.Run(() => {
                try { source.Read(); pipe.WriteByte(1); }
                catch (Exception) { /* The pipe is already closing. */ }
            });
            while(Line(input, 1024*1024) is string response)
            {
                Console.WriteLine(response);
                if(!response.StartsWith("{\"progress\":",StringComparison.Ordinal)) return;
            }
            throw new InvalidDataException("build-closed");
        }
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
            if(args is ["review-publish", var checkout]){
                using var changes=JsonDocument.Parse(Console.OpenStandardInput(),new JsonDocumentOptions{MaxDepth=5});
                ReviewPublish.Apply(checkout,changes.RootElement);
                return 0;
            }
            if(args is ["editor-plan",var exe,var release,var action]){
                Console.WriteLine(JsonSerializer.Serialize(EditorBuild.Plan(exe,release,action)));
                return 0;
            }
            if (args is ["csharp-plan", var sdk, var target, var version, .. var options])
            {
                Console.WriteLine(JsonSerializer.Serialize(CSharpBuild.Plan(sdk, target, version, options, elevated)));
                return 0;
            }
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
            if (elevated && args is ["maintenance-home", "create" or "inspect"]) {
                Owner.MaintenanceHome(args[1] == "create");
                return 0;
            }
            if (elevated && args is ["workspace-acl", var targetRoot]) {
                Console.WriteLine(JsonSerializer.Serialize(Owner.WorkspaceAcl(targetRoot)));
                return 0;
            }
            if (elevated && args is ["control-workspace", var label, var reader]) {
                var control = Owner.ControlRoot(label, Peer(reader));
                ProbeSource(control);
                Console.WriteLine(JsonSerializer.Serialize(new { root = control }));
                return 0;
            }
            if (elevated && args is ["package-build", var programRoot]) {
                Check(Path.GetDirectoryName(programRoot) == Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles));
                using var pkg = JsonDocument.Parse(Owner.ProtectedFile(Path.Combine(programRoot, "package.json")));
                Check(pkg.RootElement.GetProperty("name").GetString() == "@runporter/core");
                var build = pkg.RootElement.GetProperty("runporterBuild").GetString();
                Check(build != null && System.Text.RegularExpressions.Regex.IsMatch(build, @"\A[a-f0-9]{16}\z"));
                Console.WriteLine(build);
                return 0;
            }
            if (elevated && args is ["launcher-digest", var launcher]) {
                Check(launcher.EndsWith(".ps1", StringComparison.OrdinalIgnoreCase));
                var digest = System.Security.Cryptography.SHA256.HashData(Owner.ProtectedFile(launcher));
                Console.WriteLine(Convert.ToHexString(digest).ToLowerInvariant());
                return 0;
            }
            if (elevated && args is ["pair-admin", var pairId, var ownerSid]) {
                AdminRequest(pairId, Peer(ownerSid));
                return 0;
            }
            if (elevated && args is ["batch-logon", var batchSid]) {
                GrantBatch(Peer(batchSid));
                return 0;
            }
            if (elevated && args is ["probe-source" or "verify-source", var work]) {
                ProbeSource(work, args[0] == "probe-source");
                return 0;
            }
            if (elevated && args is ["check-installation", var folder]) {
                using var installed = new Tree(folder, false);
                Owner.CheckInstallation(installed);
                return 0;
            }
            // Both the owner wizard and the standard online account may
            // query availability. This does not open a worker connection.
            if ((standard || elevated) && args is ["pair-health", .. var names]) {
                PipeHealth(names);
                return 0;
            }
            Check(standard, "standard-account-required");
            if (args is ["view-bridge", var id, var presenter])
            {
                Check(id.StartsWith("runporter-view-", StringComparison.Ordinal), "view-id");
                Bridge(id, Peer(presenter), self, true);
                return 0;
            }
            // Inventory reads this marker from the child of the active Node
            // process. Never infer the loaded build from a file on disk.
            string? loaded = null;
            if (args.Length > 1 && args[0].StartsWith("--loaded-version=", StringComparison.Ordinal)
                && args[1] is "worker" or "builder" or "pair-server")
            {
                loaded = args[0]["--loaded-version=".Length..];
                args = args[1..];
            }
            switch (args)
            {
                case ["pair-server", var channel]: AdminServer(channel,self); break;
                case ["draft-server", var pipe]: OwnerChannel(pipe,self); break;
                case ["draft-client", var pipe]: Bridge(pipe,self,self); break;
                case ["builder", var pipe, var broker]: BuildWorker(pipe, Peer(broker), self); break;
                case ["build-bridge", var pipe, var worker]: Bridge(pipe, Peer(worker), self, false, true); break;
                case ["worker", var pipe, var broker, var root]:
                    while (Worker(pipe, Peer(broker), self, root, loaded)) { }
                    break;
                case ["bridge", var pipe, var worker]: Bridge(pipe, Peer(worker), self); break;
                case ["results-directory", var resultRoot]: Owner.CheckResults(resultRoot, self); break;
                case ["results-policy", var resultPolicy]:
                    Check(Path.IsPathFullyQualified(resultPolicy) && Path.GetFileName(resultPolicy) == "results-host.json");
                    Console.OpenStandardOutput().Write(Owner.ProtectedFile(resultPolicy));
                    break;
                case ["dev-policy", var path]: Owner.DevPolicy(path); break;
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
