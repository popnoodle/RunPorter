using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using static Tree;

// Keep the SDK pinned through job exit. Custom editor references are
// immutable snapshots read from the separate, owner-provisioned store.
internal sealed class CSharpBuild : IDisposable
{
  const string Dotnet = @"C:\Program Files\dotnet";
  const string ProgramName = "/C/Program Files/dotnet/dotnet.exe";
  readonly List<IDisposable> pins = new();
  readonly List<string> references = new();
  readonly UnityReferences? imported;
  readonly string? referenceSet;
  readonly string compiler, fingerprint, language;

  public void Dispose()
  {
    for (int i = pins.Count - 1; i >= 0; --i) pins[i].Dispose();
    pins.Clear();
  }

  CSharpBuild(string sdk, string target, string version, string? langVersion,
          SecurityIdentifier builder, string? editor = null, string? pack = null, string? libraries = null, string api = "mono-4.7.1")
  {
    bool unity = target == "unity";
    Check(Regex.IsMatch(sdk, @"\A8\.0\.[0-9]{3}\z") &&
            (unity ? Regex.IsMatch(version, @"\A[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,3}f[0-9]{1,2}\z") :
                    target == "net8.0" && Regex.IsMatch(version, @"\A8\.0\.[0-9]{1,3}\z")), "managed-target");
    Check((editor == null || pack == null) &&
            (langVersion == null ? editor == null && pack == null :
                    unity && langVersion is "7.3" or "8.0" or "9.0"), "managed-language");
    using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
    long left = 512L << 20;
    void Lock(string folder, string[]? files = null, bool reference = true)
    {
      var tree = new Tree(folder, true);
      pins.Add(tree);
      files ??= Directory.EnumerateFiles(folder, "*.dll").Take(513)
              .Select(f => Path.GetFileName(f)).Order(StringComparer.Ordinal).ToArray();
      Check(files.Length is > 0 and <= 512, "managed-references");
      foreach (string name in files)
      {
        Check(Regex.IsMatch(name, @"\A[A-Za-z0-9_.+-]+\z"), "managed-reference");
        var file = Path.Combine(folder, name);
        var handle = tree.ToolFile(name);
        pins.Add(handle);
        var stream = new FileStream(handle, FileAccess.Read);
        pins.Add(stream);
        Check((left -= stream.Length) >= 0, "managed-references");
        hash.AppendData(Encoding.UTF8.GetBytes(file + "\0"));
        hash.AppendData(SHA256.HashData(stream));
        if (reference) references.Add(file);
      }
    }
    try
    {
      string roslyn = $@"{Dotnet}\sdk\{sdk}\Roslyn\bincore";
      compiler = Path.Combine(roslyn, "csc.dll");
      Lock(roslyn, ["csc.dll", "csc.deps.json", "csc.runtimeconfig.json",
                                "Microsoft.CodeAnalysis.dll", "Microsoft.CodeAnalysis.CSharp.dll"], false);
      // Keep the original fingerprint and C# 7.3 for old Hub grants.
      language = unity ? langVersion ?? "7.3" : "12.0";
      if (langVersion != null)
        hash.AppendData(Encoding.UTF8.GetBytes($"unity\0{version}\0{language}\0"));
      if (editor != null || pack != null)
      {
        imported = editor != null ? UnityReferences.Import(editor, version, builder, libraries, api) :
                UnityReferences.Load(version, pack!, builder);
        referenceSet = imported.Id(version);
        hash.AppendData(Convert.FromHexString(referenceSet));
      }
      else if (unity)
      {
        string data = $@"C:\Program Files\Unity\Hub\Editor\{version}\Editor\Data";
        string mono = data + @"\MonoBleedingEdge\lib\mono\4.7.1-api";
        Lock(mono, ["mscorlib.dll", "System.dll", "System.Core.dll"]);
        Lock(mono + @"\Facades", ["netstandard.dll"]);
        Lock(data + @"\Managed\UnityEngine");
        Check(references.Any(f => Path.GetFileName(f) == "UnityEngine.CoreModule.dll"), "unity-core");
      }
      else
      {
        Lock($@"{Dotnet}\packs\Microsoft.NETCore.App.Ref\{version}\ref\net8.0");
        Check(references.Any(f => Path.GetFileName(f) == "System.Runtime.dll"), "net-runtime");
      }
      fingerprint = Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
    }
    catch { Dispose(); throw; }
  }

  // Local owner provisioning only. Never invoked by an MCP request.
  public static object Plan(string sdk, string target, string version, string[] options, bool elevated)
  {
    var fields = new Dictionary<string, string>();
    for (int i = 0; i < options.Length; i += 2)
      Check(target == "unity" && i + 1 < options.Length &&
              options[i] is "--unity-root" or "--builder-sid" or "--lang-version" or "--libraries" or "--api" &&
              fields.TryAdd(options[i], options[i + 1]), "managed-options");
    string? editor = fields.GetValueOrDefault("--unity-root");
    string? libs = fields.GetValueOrDefault("--libraries");
    Check((libs == null && !fields.ContainsKey("--api")) || editor != null, "unity-libraries");
    string api = fields.GetValueOrDefault("--api") ?? "mono-4.7.1";
    Check(api is "mono-4.7.1" or "unity-4.8", "unity-api");
    string? sid = fields.GetValueOrDefault("--builder-sid");
    Check((editor == null) == (sid == null) && (editor == null || elevated), "unity-import-admin");
    using var current = WindowsIdentity.GetCurrent();
    var builder = sid == null ? current.User! : new SecurityIdentifier(sid);
    string? language = target == "unity" ? fields.GetValueOrDefault("--lang-version") ??
            (int.TryParse(version.Split('.')[0], out int year) && year >= 2022 ? "9.0" : "7.3") : null;
    using var tools = new CSharpBuild(sdk, target, version, language, builder, editor, libraries: libs, api: api);
    using var program = File.OpenRead(Dotnet + @"\dotnet.exe");
    var config = new Dictionary<string, string> { ["target"] = target, ["sdk"] = sdk, ["version"] = version };
    if (language != null) config["langVersion"] = language;
    if (tools.referenceSet != null) config["referenceSet"] = tools.referenceSet;
    config["sha256"] = tools.fingerprint;
    return new
    {
      program = ProgramName,
      programSha256 = Convert.ToHexString(SHA256.HashData(program)).ToLowerInvariant(),
      csharp = config,
      args = Array.Empty<string>(),
      entryPaths = "inline",
      cwd = "."
    };
  }

  public static CSharpBuild? Open(JsonElement spec, SecurityIdentifier builder)
  {
    if (!spec.TryGetProperty("csharp", out var target)) return null;
    Check(spec.GetProperty("program").GetString() == ProgramName &&
            spec.GetProperty("args").GetArrayLength() == 0 &&
            spec.GetProperty("cwd").GetString() == "." &&
            spec.GetProperty("snapshot").GetProperty("inputs").GetArrayLength() > 0, "managed-command");
    var expected = target.GetProperty("sha256").GetString();
    var tools = new CSharpBuild(target.GetProperty("sdk").GetString()!,
            target.GetProperty("target").GetString()!, target.GetProperty("version").GetString()!,
            target.TryGetProperty("langVersion", out var lang) ? lang.GetString() : null, builder,
            pack: target.TryGetProperty("referenceSet", out var id) ? id.GetString() : null);
    if (expected == tools.fingerprint) return tools;
    tools.Dispose();
    throw new InvalidDataException("managed-version");
  }

  // A builder-generated UTF-8 response file keeps large file lists below
  // CreateProcess's limit. All paths are validated snapshot components,
  // quoted and prefixed so "-option.cs" and "@name.cs" stay operands.
  public string[] Arguments(string temp, List<string> sources, string name = "Scripts", string[]? selected = null, string[]? macros = null, bool allowUnsafe = false)
  {
    Check(sources.Count > 0, "managed-sources");
    var response = Path.Combine(temp, name + ".rsp");
    using (var writer = new StreamWriter(response, false, new UTF8Encoding(true)))
    {
      IEnumerable<string> files = selected ?? (imported != null ? imported.Stage(temp).Where(p => !Path.GetFileName(p).StartsWith("extra.", StringComparison.Ordinal)) : references);
      if (allowUnsafe) writer.WriteLine("-unsafe+");
      if (macros?.Length > 0) writer.WriteLine("-define:" + string.Join(";", macros));
      foreach (var file in files) writer.WriteLine($"-reference:\"{file}\"");
      foreach (var relative in sources.Order(StringComparer.Ordinal))
      {
        Check(relative.EndsWith(".cs", StringComparison.OrdinalIgnoreCase) &&
                !relative.Any(c => char.IsControl(c) || c is '\u2028' or '\u2029' or '"'), "managed-source");
        writer.WriteLine("\".\\" + relative.Replace('/', '\\') + "\"");
      }
    }
    return [compiler, "-noconfig", "-nologo", "-utf8output", "-nostdlib+", "-target:library",
                        "-deterministic+", "-parallel-", "-langversion:" + language, "-out:" + Path.Combine(temp, name+".dll"),
                        "@" + response];
  }

  // Volatile, content-addressed per-builder cache. It is never writable by
  // an AppContainer. Bind the transitive inputs and all three grants.
  static readonly Dictionary<string, byte[]> Cache = new();
  internal object Compile(JsonElement graph, string binding, string temp, List<string> sources,
          JsonElement files, Func<string[], object> execute, Func<bool> connected, Action<string> mark)
  {
    var modules = graph.GetProperty("modules").EnumerateArray().ToArray();
    string[] Items(JsonElement m, string k) => m.GetProperty(k).EnumerateArray().Select(v => v.GetString()!).ToArray();
    var symbols = Items(graph, "defines");
    Check(imported != null && modules.Length is > 0 and <= 64 && symbols.All(v => Regex.IsMatch(v, @"\A[A-Za-z_][A-Za-z0-9_]{0,95}\z")), "module-plan");
    var refs = imported!.Stage(temp);
    var basic = refs.Where(p => !Path.GetFileName(p).StartsWith("extra.", StringComparison.Ordinal)).ToArray();
    var roots = modules.SelectMany((m, i) => Items(m, "roots").Select(r => (root: r, index: i))).OrderByDescending(x => x.root.Length).ToArray();
    var input = files.EnumerateArray().ToDictionary(v => v.GetProperty("path").GetString()!);
    var sets = modules.Select(_ => new List<string>()).ToArray();
    foreach (string path in sources)
    {
      var owner = roots.First(r => path.StartsWith(r.root + "/", StringComparison.Ordinal));
      sets[owner.index].Add(path);
    }
    var built = new Dictionary<string, (string file, string hash)>();

    for (int i = 0; i < modules.Length; i++)
    {
      if (!connected()) throw new OperationCanceledException();
      var m = modules[i]; string name = m.GetProperty("name").GetString()!;
      Component(name + ".dll");
      Check(Regex.IsMatch(name, @"\A[A-Za-z_][A-Za-z0-9_.-]{0,95}\z") && sets[i].Count > 0, "module-name");
      var deps = Items(m, "references").Select(r => built[r]).ToArray();
      // Attach a library only to explicitly named assembly references.
      var libraries = Items(m, "libraries").Select(l => refs.Single(p => Path.GetFileName(p) == "extra." + l));
      using var key = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
      key.AppendData(Encoding.UTF8.GetBytes(binding + "\0" + name + "\0"));
      foreach (var d in deps) key.AppendData(Convert.FromHexString(d.hash));
      foreach (var path in sets[i].Order(StringComparer.Ordinal))
        key.AppendData(SHA256.HashData(Encoding.UTF8.GetBytes(input[path].GetRawText())));
      string id = Convert.ToHexString(key.GetHashAndReset());
      string dest = Path.Combine(temp, name + ".dll");
      if (Cache.TryGetValue(id, out var bytes))
      {
        mark(name + " (cached)");
        using var writer = File.Open(dest, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        writer.Write(bytes);
      }
      else
      {
        var api = m.GetProperty("noEngine").GetBoolean() ? basic.Where(p => !Path.GetFileName(p).StartsWith("UnityEngine", StringComparison.Ordinal)) : basic;
        var args = Arguments(temp, sets[i], name, api.Concat(libraries).Concat(deps.Select(d => d.file)).ToArray(), symbols, m.GetProperty("unsafe").GetBoolean());
        mark(name);
        var result = execute(args);
        if (JsonSerializer.SerializeToElement(result).GetProperty("exitCode").GetInt32() != 0 || i == modules.Length - 1) return result;
        using var folder = new Tree(temp, true);
        using var handle = folder.ToolFile(name + ".dll");
        using var reader = new FileStream(handle, FileAccess.Read);
        Check(reader.Length is > 0 and <= 16777216, "module-size");
        bytes = new byte[reader.Length]; reader.ReadExactly(bytes);
        if (Cache.Count >= 64 || Cache.Values.Sum(v => v.Length) + bytes.Length > 67108864) Cache.Clear();
        Cache[id] = bytes;
      }
      built.Add(name, (dest, id));
    }
    throw new InvalidDataException("missing-target");
  }
}
