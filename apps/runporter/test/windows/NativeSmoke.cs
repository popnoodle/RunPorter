using System.Security.Cryptography;
using System.Security.Principal;
using System.Security.AccessControl;
using System.Text;
using System.Text.Json;
using static Tree;

// Disposable, synthetic fixtures only. This entry point is never packaged.
internal static class NativeSmoke
{
  static void Refused(Action run)
  {
    try { run(); } catch (InvalidDataException) { return; }
    throw new Exception("accepted invalid fixture");
  }
  static void LocalChecks()
  {
    string root = Directory.CreateTempSubdirectory().FullName;
    try
    {
      using var identity = WindowsIdentity.GetCurrent();
      var container = new SecurityIdentifier("S-1-15-2-100-101-102-103-104-105-106");
      var work = new DirectoryInfo(Path.Combine(root, "work"));
      work.Create(Build.WorkAcl(identity.User!, container, true));
      var source = work.CreateSubdirectory("src");
      var cache = source.CreateSubdirectory("Library");
      EditorBuild.Writable(cache.FullName, container);
      var script = new FileInfo(Path.Combine(source.FullName, "Test.cs"));
      File.WriteAllText(script.FullName, "fixture");
      FileSystemRights Rights(FileSystemSecurity acl) => acl.GetAccessRules(true, true, typeof(SecurityIdentifier))
          .Cast<FileSystemAccessRule>().Where(r => r.IdentityReference == container).Aggregate((FileSystemRights)0, (a, r) => a | r.FileSystemRights);
      foreach (var rules in new FileSystemSecurity[] { work.GetAccessControl(), source.GetAccessControl(), script.GetAccessControl() })
      {
        var rights = Rights(rules);
        Check(rights.HasFlag(FileSystemRights.Read) && (rights & (FileSystemRights.Write | FileSystemRights.Delete | FileSystemRights.DeleteSubdirectoriesAndFiles | FileSystemRights.ChangePermissions)) == 0, "template-acl");
      }
      Check(Rights(cache.GetAccessControl()).HasFlag(FileSystemRights.Modify), "cache-acl");
      var expected = new HashSet<string> { "Spec.A" };
      string report = Path.Combine(root, "tests.xml");
      const string sample = "<test-run result='Passed' total='1' passed='1' failed='0'><test-case fullname='Spec.A' result='Passed'/></test-run>";
      void Validate(string text)
      {
        File.WriteAllText(report, text);
        EditorBuild.ValidateTests(root, expected, () => { });
      }
      Validate(sample);
      Refused(() => Validate(sample.Replace("Spec.A", "Other")));
      Refused(() => Validate(sample.Replace("total='1'", "total='2'")));
      Refused(() => Validate(sample.Replace("</test-run>", "<test-case result='Failed'/></test-run>")));
      Refused(() => Validate(sample.Replace("</test-run>", "<test-case result='Passed' fullname='Spec.A'/></test-run>")));
      var ring = new Build.Output(true);
      for (int i = 0; i < 550; i++) ring.Append(new string('w', 16384));
      ring.Append("module B: final error");
      using var archived = new MemoryStream();
      ring.Archive("stdout", o => archived.Write(JsonSerializer.SerializeToElement(o).GetProperty("progress").GetProperty("data").GetBytesFromBase64()));
      Check(archived.Length == 8 * 1024 * 1024 && Encoding.UTF8.GetString(archived.ToArray()).EndsWith("module B: final error"));
      string pending = Path.Combine(root, "file.partial"), final = Path.Combine(root, "file.zip");
      File.WriteAllText(pending, "fixture");
      using (var publication = new EditorBuild.Publication())
      {
        publication.Stage(pending, final, () => throw new OperationCanceledException());
        try { publication.Commit(); throw new Exception("cancel"); } catch (OperationCanceledException) { }
      }
      Check(!File.Exists(pending) && !File.Exists(final));
      string player = Directory.CreateDirectory(Path.Combine(root, "player")).FullName;
      string image = Path.Combine(player, "Game.exe");
      File.WriteAllText(image, "MZ");
      File.Copy(Path.Combine(Environment.SystemDirectory, "version.dll"), Path.Combine(player, "UnityPlayer.dll"));
      File.WriteAllText(Path.Combine(Directory.CreateDirectory(Path.Combine(player, "Game_Data")).FullName, "globalgamemanagers"), new string('x', 32));
      string Pack(Action check)
      {
        using var destination = File.Create(pending);
        return EditorBuild.PackPlayer(player, destination, check);
      }
      try { Pack(() => { }); throw new Exception("placeholder image"); }
      catch (Exception e) when (e is InvalidDataException or BadImageFormatException) { }
      File.Copy(@"C:\Program Files\dotnet\dotnet.exe", image, true);
      int visits = 0;
      try { Pack(() => { if (++visits == 3) throw new TimeoutException(); }); throw new Exception("timeout"); } catch (TimeoutException) { }
      string hash = Pack(() => { });
      Check(hash == Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(pending))).ToLowerInvariant());
      File.WriteAllText(Path.Combine(player, "other.txt"), "unapproved");
      Refused(() => Pack(() => { }));
      var git = Directory.CreateDirectory(Path.Combine(root, ".git")).FullName;
      string Hash(string input) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(input))).ToLowerInvariant();
      var files = new[] { "a.cs", "b.cs" };
      foreach (var path in files) File.WriteAllText(Path.Combine(root, path), "before");
      File.WriteAllText(Path.Combine(git, "index"), "old");
      File.WriteAllText(Path.Combine(git, "index.lock"), "next");
      var plan = JsonSerializer.SerializeToElement(new
      {
        index = Hash("old"),
        candidate = Hash("next"),
        rows = files.Select(path => new { path, before = Hash("before"), after = Hash("after"), data = Convert.ToBase64String("after"u8) })
      });
      using (var editor = File.Open(Path.Combine(root, "b.cs"), FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite))
      {
        Refused(() => ReviewPublish.Apply(root, plan));
        Check(File.ReadAllText(Path.Combine(root, "a.cs")) == "before");
      }
      using (var reader = File.OpenRead(Path.Combine(git, "index")))
      {
        try { ReviewPublish.Apply(root, plan); throw new Exception("expected rollback"); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        Check(files.All(path => File.ReadAllText(Path.Combine(root, path)) == "before"));
      }
      ReviewPublish.Apply(root, plan);
      Check(files.All(path => File.ReadAllText(Path.Combine(root, path)) == "after") && File.ReadAllText(Path.Combine(git, "index")) == "next");
      Console.WriteLine("Template ACL, XML, PE, ZIP, timeout, log ring, cancellation, exclusive publication and rollback passed");
    }
    finally { Directory.Delete(root, true); }
  }
  static void Main(string[] args)
  {
    LocalChecks();
    if (args is ["--local"]) return;
    using var identity = WindowsIdentity.GetCurrent();
    var sid = identity.User!;
    var privileged = new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
    Check(Program.Standard(identity) == !privileged, "actual-token");
    if (privileged)
    {
      string path = Directory.CreateTempSubdirectory().FullName;
      try
      {
        var parent = new DirectoryInfo(path);
        var acl = parent.GetAccessControl();
        acl.AddAccessRule(new FileSystemAccessRule(
          new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null), FileSystemRights.Read,
          InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        parent.SetAccessControl(acl);
        var project = parent.CreateSubdirectory("synthetic");
        var absent = JsonSerializer.SerializeToElement(Owner.WorkspaceAcl(project.FullName));
        Check(absent.GetProperty("probe").GetString() == "absent");
        File.WriteAllText(Path.Combine(project.FullName, "Probe.cs"), "sample");
        var advisory = JsonSerializer.SerializeToElement(Owner.WorkspaceAcl(project.FullName));
        Check(advisory.GetProperty("directory").GetString() == "inherited" &&
          advisory.GetProperty("probe").GetString() == "inherited", "group-acl");
      }
      finally { Directory.Delete(path, true); }
    }
    var here = AppContext.BaseDirectory;
    Check(here.StartsWith(@"C:\Program Files\", StringComparison.Ordinal));
    // ci.ps1 runs these phases in order in one disposable directory.
    var control = new DirectoryInfo(Path.Combine(here, "PrivateProbe"));
    string probe = Path.Combine(control.FullName, "Probe.cs");
    if (privileged)
    {
      control.Create(Owner.OwnerAcl(null));
      File.WriteAllText(probe, "internal class Probe {}");
      var status = JsonSerializer.SerializeToElement(Owner.WorkspaceAcl(control.FullName));
      Check(status.GetProperty("directory").GetString() == "not-observed" &&
        status.GetProperty("probe").GetString() == "not-observed", "private-acl");
    }
    else
    {
      static void Denied(Action read)
      {
        try { read(); } catch (UnauthorizedAccessException) { return; }
        throw new Exception("unexpected access to control workspace");
      }
      Denied(() => Directory.GetFiles(control.FullName));
      Denied(() => File.ReadAllBytes(probe));
    }
    string file = @"C:\Program Files\dotnet\dotnet.exe";
    string version = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(file))).ToLowerInvariant();
    var spec = JsonSerializer.SerializeToElement(new { isolated = true, outputs = Array.Empty<string>(), program = "/C/Program Files/dotnet/dotnet.exe", programSha256 = version, args = new[] { "--list-sdks" }, snapshot = new { inputs = new[] { "test.cs" } }, cwd = ".", timeoutSeconds = 30, memoryMiB = 1024 });
    object Run(string hash) => Build.Run(JsonSerializer.SerializeToElement(new { files = Array.Empty<object>(), probe = false, manifest = hash, version }), spec, "fixture", sid, () => true, _ => { });
    Refused(() => Run("invalid"));
    if (!new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator))
    {
      var actual = Run(Convert.ToHexString(SHA256.HashData("[]"u8)).ToLowerInvariant());
      Check(JsonSerializer.SerializeToElement(actual).GetProperty("exitCode").GetInt32() == 0);
      Console.WriteLine("Isolated job succeeded");
      string folder = Directory.CreateTempSubdirectory().FullName;
      try
      {
        void Invalid()
        {
          using var publication = new EditorBuild.Publication();
          try { EditorBuild.ExportPlayer(folder, () => { }, publication); }
          catch (Exception e) when (e is InvalidDataException or BadImageFormatException) { return; }
          throw new Exception("invalid player accepted");
        }
        Invalid();
        File.WriteAllText(Path.Combine(folder, "Game.exe"), "MZ");
        File.WriteAllText(Path.Combine(folder, "UnityPlayer.dll"), "mock");
        File.WriteAllText(Path.Combine(Directory.CreateDirectory(Path.Combine(folder, "Game_Data")).FullName, "globalgamemanagers"), new string('x', 32));
        Invalid();
        File.Copy(file, Path.Combine(folder, "Game.exe"), true);
        File.Copy(Path.Combine(Environment.SystemDirectory, "version.dll"), Path.Combine(folder, "UnityPlayer.dll"), true);
        using var publication = new EditorBuild.Publication();
        var report = JsonSerializer.SerializeToElement(EditorBuild.ExportPlayer(folder, () => { }, publication));
        var zip = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".rp-player-exports", report.GetProperty("file").GetString()!);
        Check(!File.Exists(zip));
        publication.Commit();
        Check(report.GetProperty("sha256").GetString() == Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(zip))).ToLowerInvariant());
        File.Delete(zip);
        Console.WriteLine("Test XML, invalid outputs, owner-only ZIP and digest verified");
      }
      finally { Directory.Delete(folder, true); }
      return;
    }
    // Exercise the actual protected owner import without bundling Unity.
    string editor = Path.Combine(here, "FixtureEditor");
    void Create(string path, string name)
    {
      string dir = Directory.CreateDirectory(Path.Combine(editor, path)).FullName;
      File.Copy(typeof(NativeSmoke).Assembly.Location, Path.Combine(dir, name));
    }
    Create("", "Unity.exe");
    const string api = @"Data\UnityReferenceAssemblies\unity-4.8-api";
    foreach (string name in new[] { "mscorlib.dll", "System.dll", "System.Core.dll" }) Create(api, name);
    Create(api + @"\Facades", "netstandard.dll");
    Create(@"Data\Managed\UnityEngine", "UnityEngine.CoreModule.dll");
    Create("Libraries", "Sample.dll");
    string tag = "2022.3.12f1";
    var refs = UnityReferences.Import(editor, tag, sid, Path.Combine(editor, "Libraries"), "unity-4.8");
    var hash = refs.Id(tag);
    Check(UnityReferences.Load(tag, hash, sid).Id(tag) == hash);
    // Exercise the builder's real cache with an inert writer. No project
    // compiler or project code runs under the installing administrator.
    var sdk = Directory.GetDirectories(@"C:\Program Files\dotnet\sdk", "8.0.???")
      .Select(x => Path.GetFileName(x)).Where(x => System.Text.RegularExpressions.Regex.IsMatch(x, @"^8\.0\.\d{3}$")).Order().Last();
    var plan = JsonSerializer.SerializeToElement(CSharpBuild.Plan(sdk, "unity", tag,
      ["--builder-sid", sid.Value, "--unity-root", editor, "--libraries", Path.Combine(editor, "Libraries"), "--api", "unity-4.8"], true));
    string[] units = ["A", "B", "C"];
    var graph = JsonSerializer.SerializeToElement(new
    {
      defines = Array.Empty<string>(),
      modules = units.Select((name, i) => new
      {
        name,
        roots = new[] { name },
        references = i == 0 ? Array.Empty<string>() : new[] { units[i - 1] },
        libraries = Array.Empty<string>(),
        noEngine = true,
        @unsafe = false
      })
    });
    var specWithGraph = JsonSerializer.SerializeToElement(new
    {
      program = plan.GetProperty("program"),
      csharp = plan.GetProperty("csharp"),
      cwd = ".",
      args = Array.Empty<string>(),
      snapshot = new { inputs = units }
    });
    using (var build = CSharpBuild.Open(specWithGraph, sid)!)
    {
      int Compile(string scope, string first)
      {
        string temp = Directory.CreateTempSubdirectory().FullName;
        try
        {
          int calls = 0;
          var sources = units.Select(n => n + "/Unit.cs").ToList();
          var files = JsonSerializer.SerializeToElement(sources.Select((path, i) => new { path, data = i == 0 ? first : "stable" }));
          build.Compile(graph, scope, temp, sources, files, argv =>
          {
            calls++;
            var output = argv.Single(a => a.StartsWith("-out:", StringComparison.Ordinal))[5..];
            Check(Path.GetDirectoryName(output) == temp);
            File.WriteAllText(output, "fixture");
            return new { exitCode = 0 };
          }, () => true, _ => { });
          return calls;
        }
        finally { Directory.Delete(temp, true); }
      }
      Check(Compile("grant", "one") == 3 && Compile("grant", "one") == 1 && Compile("grant", "two") == 3 && Compile("revised", "two") == 3, "cache");
      Console.WriteLine("Transitive cache and grant invalidation passed");
    }
    Refused(() => UnityReferences.Import(editor, "2022.3.13f1", sid, null, "unity-4.8"));
    var copy = Directory.GetFiles(here, "extra.Sample.dll.ref", SearchOption.AllDirectories).Single();
    File.AppendAllText(copy, "changed");
    Refused(() => UnityReferences.Load(tag, hash, sid));
    Console.WriteLine("Owner import, third-party library, version, scope and tamper checks passed");
  }
}
