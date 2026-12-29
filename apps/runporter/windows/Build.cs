using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using static Tree;

// A builder has no device credentials or workspace handle. Both its own
// manifest and the two tunnel grants must agree on the exact command.
internal static unsafe class Build
{
  public const int MaxRequest = 96 * 1024 * 1024;

  [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
  static extern int CreateAppContainerProfile(string name, string title, string description, nint capabilities, uint count, out nint sid);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
  static extern int DeleteAppContainerProfile(string name);
  [DllImport("advapi32.dll")] static extern nint FreeSid(nint sid);
  [DllImport("kernel32.dll")] static extern nint CreateJobObjectW(nint attributes, nint name);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(nint handle);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(nint job, int kind, void* data, uint size);
  [DllImport("kernel32.dll")] static extern bool TerminateJobObject(nint job, uint result);
  [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(nint job, int kind, out Accounting data, uint size, out uint length);
  [StructLayout(LayoutKind.Sequential)]
  struct Accounting
  {
    public long User, Kernel, PeriodUser, PeriodKernel;
    public uint Faults, Total, Active, Terminated;
  }
  [DllImport("kernel32.dll")] static extern bool InitializeProcThreadAttributeList(nint list, uint count, uint flags, ref nuint size);
  [DllImport("kernel32.dll")] static extern bool UpdateProcThreadAttribute(nint list, uint flags, nuint kind, void* data, nuint size, nint previous, nint returned);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(nint list);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(nint handle, uint millis);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(nint process, out uint code);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(string file, StringBuilder command, nint processAttributes, nint threadAttributes,
      bool inherit, uint flags, char* environment, string cwd, void* startup, out ProcessInfo process);

  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo { public nint Process, Thread; public uint ProcessId, ThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  struct SecurityCapabilities { public nint Sid, Capabilities; public uint Count, Reserved; }
  [StructLayout(LayoutKind.Sequential)]
  struct Startup
  {
    public uint Size;
    public nint Reserved, Desktop, Title;
    public uint X, Y, Width, Height, XChars, YChars, Fill, Flags;
    public ushort Show, Extra;
    public nint Block, Input, Output, Error, Attributes;
  }

  static string Quote(string value)
  {
    var line = new StringBuilder("\"");
    int slashes = 0;
    foreach (char c in value)
    {
      if (c == '\\') { slashes++; continue; }
      line.Append('\\', c == '"' ? slashes * 2 + 1 : slashes).Append(c);
      slashes = 0;
    }
    return line.Append('\\', slashes * 2).Append('"').ToString();
  }

  // Read from separate handles to avoid inter-stream deadlock. Cap both
  // total traffic and retained bytes even when the caller stops polling.
  internal sealed class Output
  {
    readonly int Max;
    readonly byte[] tail;
    public Output(bool persist) { Max = persist ? 8 * 1024 * 1024 : 262144; tail = new byte[Max]; }
    public void Archive(string stream, Action<object> reply)
    {
      if (Max <= 262144 || Total <= 262144) return;
      int left = Math.Min(Total, Max), start = (Total - left) % Max;
      while (left > 0)
      {
        int n = Math.Min(32768, Math.Min(Max - start, left));
        reply(new { progress = new { archive = stream, data = Convert.ToBase64String(tail, start, n) } });
        left -= n; start = (start + n) % Max;
      }
    }
    public volatile int Total;
    public void Append(string text) => Append(Encoding.UTF8.GetBytes(text));
    void Append(ReadOnlySpan<byte> data)
    {
      lock (this)
      {
        int start = Total % Max, first = Math.Min(data.Length, Max - start);
        data[..first].CopyTo(tail.AsSpan(start));
        data[first..].CopyTo(tail);
        Total += data.Length;
      }
    }
    public void Drain(Stream input)
    {
      var buffer = new byte[16384];
      while (Total <= 16777216)
      {
        int n = input.Read(buffer);
        if (n == 0) break;
        Append(buffer.AsSpan(0, n));
      }
    }
    public string Read(int limit = 262144, string suffix = "")
    {
      lock (this)
      {
        var trailer = Encoding.UTF8.GetBytes(suffix);
        int n = Math.Min(Total, limit - trailer.Length), start = (Total - n) % Max, first = Math.Min(n, Max - start);
        var result = new byte[n + trailer.Length];
        Array.Copy(tail, start, result, 0, first);
        Array.Copy(tail, 0, result, first, n - first);
        trailer.CopyTo(result, n);
        return Convert.ToBase64String(result);
      }
    }
  }

  static object Execute(JsonElement spec, nint sid, string file, string cwd, string temp, BuildDesktop desktop,
      string[] args, Func<bool> connected, Action<object> reply, long deadline, Output output, Output errors)
  {
    int seconds = spec.GetProperty("timeoutSeconds").GetInt32(), memory = spec.GetProperty("memoryMiB").GetInt32();
    Check(seconds is > 0 and <= 3600 && memory is >= 64 and <= 8192);
    var command = new StringBuilder(Quote(file));
    foreach (var arg in args) command.Append(' ').Append(Quote(arg));
    var system = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
    // Build a complete, sorted environment rather than inheriting the
    // worker's profile, NuGet sources, credential providers or PATH.
    string[] environment = [
        $"APPDATA={temp}", "COMPlus_EnableDiagnostics=0", "COMPlus_EnableEventLog=0",
            "DOTNET_ADD_GLOBAL_TOOLS_TO_PATH=0", $"DOTNET_CLI_HOME={temp}",
            "DOTNET_CLI_TELEMETRY_OPTOUT=1", "DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE=true",
            "DOTNET_EnableDiagnostics=0", "DOTNET_GENERATE_ASPNET_CERTIFICATE=0",
            "DOTNET_MULTILEVEL_LOOKUP=0", "DOTNET_NOLOGO=1", "DOTNET_PROCESSOR_COUNT=2",
            "DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1", $"LOCALAPPDATA={temp}",
            "MSBUILDDISABLENODEREUSE=1", $"NUGET_PACKAGES={temp}\\packages",
            "NUMBER_OF_PROCESSORS=2", "OS=Windows_NT",
            $"PATH={Path.GetDirectoryName(file)};{system}\\System32",
            "PROCESSOR_ARCHITECTURE=AMD64", @"ProgramData=C:\ProgramData",
            @"ProgramFiles=C:\Program Files", "SystemDrive=C:", $"SystemRoot={system}",
            $"TEMP={temp}", $"TMP={temp}", $"USERPROFILE={temp}", "VSLANG=1033", $"windir={system}"
    ];
    string env = string.Join('\0', environment.Order(StringComparer.OrdinalIgnoreCase)) + "\0\0";
    using var stdin = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable);
    using var stdout = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
    using var stderr = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
    nint job = CreateJobObjectW(0, 0);
    Check(job != 0, "job");
    ProcessInfo child = default;
    nuint size = 0;
    InitializeProcThreadAttributeList(0, 3, 0, ref size);
    nint attributes = Marshal.AllocHGlobal(checked((int)size));
    bool initialized = false;
    try
    {
      // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, Windows x64 only.
      byte* limits = stackalloc byte[144];
      new Span<byte>(limits, 144).Clear();
      *(uint*)(limits + 16) = 0x2208; // kill on close, total memory, process count
      *(uint*)(limits + 40) = 32;
      *(ulong*)(limits + 120) = (ulong)memory << 20;
      Check(SetInformationJobObject(job, 9, limits, 144), "job-limits");
      var caps = new SecurityCapabilities { Sid = sid }; // zero network capabilities
      var start = new Startup
      {
        Size = (uint)sizeof(Startup),
        Flags = 0x100,
        Attributes = attributes,
        Input = stdin.ClientSafePipeHandle.DangerousGetHandle(),
        Output = stdout.ClientSafePipeHandle.DangerousGetHandle(),
        Error = stderr.ClientSafePipeHandle.DangerousGetHandle()
      };
      // The only inherited handles are the three anonymous streams,
      // the read-only batch station and this job's private desktop.
      nint* handles = stackalloc nint[5] { start.Input, start.Output, start.Error, desktop.Station, desktop.Desktop };
      initialized = InitializeProcThreadAttributeList(attributes, 3, 0, ref size);
      Check(initialized &&
          UpdateProcThreadAttribute(attributes, 0, 0x20009, &caps, (nuint)sizeof(SecurityCapabilities), 0, 0) &&
          UpdateProcThreadAttribute(attributes, 0, 0x2000d, &job, 8, 0, 0) &&
          UpdateProcThreadAttribute(attributes, 0, 0x20002, handles, 5 * (nuint)sizeof(nint), 0, 0), "isolation");
      if (!connected()) throw new OperationCanceledException();
      fixed (char* block = env)
        Check(CreateProcessW(file, command, 0, 0, true, 0x8080400, block, cwd, &start, out child), "create-isolated-process-" + Marshal.GetLastWin32Error());
      stdin.DisposeLocalCopyOfClientHandle();
      stdin.Dispose();
      stdout.DisposeLocalCopyOfClientHandle();
      stderr.DisposeLocalCopyOfClientHandle();
      var drained = Task.WhenAll(Task.Run(() => output.Drain(stdout)), Task.Run(() => errors.Drain(stderr)));
      long update = Environment.TickCount64;
      bool overflow = false, cancelled = false, timedOut = false;
      while (WaitForSingleObject(child.Process, 100) == 258)
      {
        if (!connected()) { cancelled = true; break; }
        if (Environment.TickCount64 >= deadline) { timedOut = true; break; }
        if (output.Total > 16777216 || errors.Total > 16777216) { overflow = true; break; }
        if (Environment.TickCount64 - update >= 500)
        {
          update = Environment.TickCount64;
          reply(new { progress = new { stdout = output.Read(8192), stderr = errors.Read(8192) } });
        }
      }
      Check(TerminateJobObject(job, 125), "job-close");
      Check(drained.Wait(5000) && WaitForSingleObject(child.Process, 5000) == 0, "job-close");
      long stopDeadline = Environment.TickCount64 + 3000;
      for (; ; )
      {
        Check(QueryInformationJobObject(job, 1, out var stats, (uint)sizeof(Accounting), out var length) &&
            length == sizeof(Accounting), "job-accounting");
        if (stats.Active == 0) break;
        Check(Environment.TickCount64 < stopDeadline, "job-close");
        Thread.Sleep(20);
      }
      if (cancelled) throw new OperationCanceledException();
      Check(GetExitCodeProcess(child.Process, out uint exitCode), "job-result");
      overflow |= output.Total > 16777216 || errors.Total > 16777216;

      if (overflow) return new { exitCode = 125, failure = "output-limit", truncated = true, stdout = output.Read(), stderr = errors.Read(), changes = Array.Empty<object>() };
      // A known timeout after confirmed job teardown is a task failure.
      // Preserve bounded compiler/Editor diagnostics for task_log.
      if (timedOut) errors.Append("\nRunPorter: task timed out.\n");
      if (timedOut) return new
      {
        exitCode = 124,
        truncated = true,
        stdout = output.Read(),
        stderr = errors.Read(),
        changes = Array.Empty<object>()
      };
      string status = exitCode > 255 ? $"\nRunPorter: Windows exit 0x{exitCode:X8}.\n" : "";
      errors.Append(status);
      return new
      {
        exitCode = Math.Min(exitCode, 255u),
        stdout = output.Read(),
        stderr = errors.Read(),
        changes = Array.Empty<object>(),
        truncated = output.Total > 262144 || errors.Total > 262144
      };
    }
    finally
    {
      CloseHandle(job);
      if (child.Process != 0) { CloseHandle(child.Thread); CloseHandle(child.Process); }
      if (initialized) DeleteProcThreadAttributeList(attributes);
      Marshal.FreeHGlobal(attributes);
    }
  }

  internal static DirectorySecurity WorkAcl(SecurityIdentifier self, SecurityIdentifier container, bool editor)
  {
    var acl = new DirectorySecurity();
    acl.SetAccessRuleProtection(true, false);
    foreach (var user in new[] { self, container })
    {
      var rights = user == self ? FileSystemRights.FullControl :
          editor ? FileSystemRights.ReadAndExecute : FileSystemRights.Modify;
      acl.AddAccessRule(new FileSystemAccessRule(user, rights,
          InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
    }
    return acl;
  }

  public static object Run(JsonElement request, JsonElement spec, string binding, SecurityIdentifier self, Func<bool> connected, Action<object> reply)
  {
    Check(spec.GetProperty("isolated").GetBoolean() &&
        spec.GetProperty("outputs").GetArrayLength() == 0, "unapproved-task");
    var files = request.GetProperty("files");
    var probe = request.GetProperty("probe").GetBoolean();
    if (probe) Check(files.GetArrayLength() == 0, "probe-input");
    else Check(Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(files.GetRawText()))).ToLowerInvariant()
        == request.GetProperty("manifest").GetString(), "snapshot-manifest");
    var program = spec.GetProperty("program").GetString()!;
    Check(program.StartsWith("/C/Program Files/", StringComparison.OrdinalIgnoreCase) &&
        program.EndsWith(".exe", StringComparison.OrdinalIgnoreCase));
    foreach (var component in program[3..].Split('/')) Component(component);
    var file = "C:\\" + program[3..].Replace('/', '\\');
    using var pinned = File.Open(file, FileMode.Open, FileAccess.Read, FileShare.Read);
    var digest = Convert.ToHexString(SHA256.HashData(pinned)).ToLowerInvariant();
    Check(digest == spec.GetProperty("programSha256").GetString(), "program-version");
    using var managed = CSharpBuild.Open(spec, self);
    var editor = EditorBuild.Open(spec, file);
    string id = "runporter." + Guid.NewGuid().ToString("N");
    Check(CreateAppContainerProfile(id, id, id, 0, 0, out nint sid) == 0, "appcontainer");
    string path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Packages", id, "LocalState", "work");
    bool created = false;
    using var publication = new EditorBuild.Publication();
    object Core()
    {
      try
      {
        if (!connected()) throw new OperationCanceledException();
        using var desktop = new BuildDesktop(self, new SecurityIdentifier(sid));
        if (probe) return true;
        Check(digest == request.GetProperty("version").GetString());
        var acl = WorkAcl(self, new SecurityIdentifier(sid), editor != null);
        var dir = new DirectoryInfo(path);
        Check(dir.Parent!.Parent!.Exists && !dir.Exists);
        Directory.CreateDirectory(dir.Parent.FullName);
        dir.Create(acl);
        created = true;
        var root = Directory.CreateDirectory(Path.Combine(path, "src")).FullName;
        var temp = Directory.CreateDirectory(Path.Combine(path, "tmp")).FullName;
        if (editor != null) EditorBuild.Writable(temp, new SecurityIdentifier(sid));
        // Windows may resolve a packaged process's temp path relative to
        // LOCALAPPDATA. Keep MSVC intermediates inside this disposable job.
        Directory.CreateDirectory(Path.Combine(temp, "Packages", id.ToLowerInvariant(), "AC", "Temp"));
        string Target(string relative)
        {
          if (relative == ".") return root;
          foreach (var part in relative.Split('/')) Component(part);
          return Path.Combine(root, relative.Replace('/', '\\'));
        }
        var snapshot = spec.GetProperty("snapshot");
        int entries = snapshot.TryGetProperty("maxEntries", out var count) ? count.GetInt32() : 256;
        long left = (snapshot.TryGetProperty("maxMiB", out var limit) ? limit.GetInt64() : 4) << 20;
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var sources = new List<string>();
        var cwd = spec.GetProperty("cwd").GetString()!;
        static bool Inside(string parent, string path, StringComparison how = StringComparison.Ordinal) =>
            parent == "." || path.Equals(parent, how) || path.StartsWith(parent + "/", how);
        var inputs = snapshot.TryGetProperty("inputs", out var selected) ? selected.EnumerateArray().Select(x => x.GetString()!).ToArray() : null;
        var excludes = snapshot.TryGetProperty("exclude", out var excluded) ? excluded.EnumerateArray().Select(x => x.GetString()!).ToArray() : Array.Empty<string>();
        foreach (var item in files.EnumerateArray())
        {
          if (!connected()) throw new OperationCanceledException();
          var relative = item.GetProperty("path").GetString()!;
          var data = item.GetProperty("data");
          bool directory = data.ValueKind == JsonValueKind.Null;
          Check(!relative.Split('/').Any(c => c.Equals(".git", StringComparison.OrdinalIgnoreCase)) &&
              !excludes.Any(p => Inside(p, relative, StringComparison.OrdinalIgnoreCase)) &&
              (inputs == null || inputs.Any(p => Inside(p, relative)) ||
                  directory && (Inside(relative, cwd) || inputs.Any(p => Inside(relative, p)))), "snapshot-input");
          var target = Target(relative);
          Check(--entries >= 0 && names.Add(target) && target != root && Directory.Exists(Path.GetDirectoryName(target)), "snapshot-limit");
          if (directory) Directory.CreateDirectory(target);
          else
          {
            if (managed != null || editor != null)
            {
              Check(relative.EndsWith(".cs", StringComparison.OrdinalIgnoreCase), "managed-source");
              sources.Add(relative);
            }
            var bytes = data.GetBytesFromBase64();
            Check((left -= bytes.Length) >= 0, "snapshot-limit");
            using var staged = File.Open(target, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            staged.Write(bytes);
          }
        }
        long deadline = Environment.TickCount64 + 1000L * spec.GetProperty("timeoutSeconds").GetInt32();
        // One bounded pair for the entire job, including dependency builds.
        bool persist = spec.TryGetProperty("diskLogs", out var flag) && flag.GetBoolean();
        var output = new Output(persist);
        var errors = new Output(persist);
        void Active()
        {
          if (!connected()) throw new OperationCanceledException();
          if (Environment.TickCount64 >= deadline) throw new TimeoutException();
        }
        object Launch(string[] argv)
        {
          Active();
          return Execute(spec, sid, file, Target(cwd), temp, desktop, argv, connected, reply, deadline, output, errors);
        }
        object RunTask()
        {
          if (editor != null)
          {
            Check(sources.Count > 0 && sources.All(p => p.StartsWith("Assets/RunPorter/", StringComparison.Ordinal)), "editor-input");
            return editor.Run(root, temp, Launch, Active, errors, new SecurityIdentifier(sid), publication);
          }
          if (managed != null && spec.GetProperty("csharp").TryGetProperty("graph", out var graph))
            return managed.Compile(graph, binding, temp, sources, files, Launch, connected,
                name => output.Append($"\n[RunPorter] {name}\n"));
          var args = managed?.Arguments(temp, sources) ??
              spec.GetProperty("args").EnumerateArray().Select(a => a.GetString()!).ToArray();
          return Launch(args);
        }
        object result;
        try { result = RunTask(); }
        catch (TimeoutException)
        {
          errors.Append("\nRunPorter: task timed out.\n");
          result = new { exitCode = 124, truncated = true, stdout = output.Read(), stderr = errors.Read(), changes = Array.Empty<object>() };
        }
        if (editor != null && !connected()) throw new OperationCanceledException();
        output.Archive("stdout", reply);
        errors.Archive("stderr", reply);
        return result;
      }
      finally
      {
        FreeSid(sid);
        try { if (created) Directory.Delete(path, true); }
        finally { Check(DeleteAppContainerProfile(id) == 0, "profile-cleanup"); }
      }
    }
    var completed = Core();
    // Never publish until the job, temporary tree and profile are gone.
    try { publication.Commit(); }
    catch (TimeoutException)
    {
      return new { exitCode = 124, truncated = true, stdout = "", stderr = "", changes = Array.Empty<object>() };
    }
    return completed;
  }
}
