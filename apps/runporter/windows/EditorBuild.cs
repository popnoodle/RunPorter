using System.Diagnostics;
using System.Reflection;
using System.Reflection.PortableExecutable;
using System.Security.AccessControl;
using System.Security.Principal;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml;
using static Tree;

// A locally curated offline project supplies scenes, packages and tests.
// Only scripts under Assets/RunPorter are ever taken from a draft.
internal sealed class EditorBuild
{
  readonly Dictionary<string, byte[]> template = new();
  readonly string mode, digest;
  readonly HashSet<string> tests = new(StringComparer.Ordinal);

  static void Walk(string folder, bool trusted, long budget, Action<string, FileStream> consume, Action? active = null)
  {
    int count = 0;
    void Visit(string dir, string path, int depth)
    {
      Check(depth < 32, "editor-depth");
      using var tree = new Tree(dir, !trusted);
      if (trusted) Owner.CheckInstallation(tree);
      foreach (string name in tree.ToolNames().Order(StringComparer.Ordinal))
      {
        active?.Invoke();
        Check(++count <= 8192 && !name.StartsWith('.') && !name.Any(char.IsControl), "editor-entry");
        if (tree.ToolDirectory(name)) Visit(Path.Combine(dir, name), path + name + "/", depth + 1);
        else
        {
          using var handle = tree.ToolFile(name);
          using var stream = new FileStream(handle, FileAccess.Read);
          Check((budget -= stream.Length) >= 0, "editor-size");
          consume(path + name, stream);
        }
      }
    }
    Visit(folder, "", 0);
  }

  EditorBuild(string file, string version, string action)
  {
    Check(file.StartsWith(@"C:\Program Files\", StringComparison.Ordinal) &&
            Path.GetFileName(file) == "Unity.exe" && action is "editmode" or "player" &&
            Regex.IsMatch(version, @"\A\d{4}\.\d{1,2}\.\d{1,3}f\d{1,2}\z"), "editor-plan");
    using var tree = new Tree(Path.GetDirectoryName(file)!, false);
    Owner.CheckInstallation(tree);
    using var handle = tree.ToolFile("Unity.exe");
    Check(FileVersionInfo.GetVersionInfo(file).ProductVersion?.Split('_')[0] == version, "editor-version");
    mode = action;
    using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
    Walk(Path.Combine(AppContext.BaseDirectory, "EditorProject"), true, 64L << 20, (path, stream) =>
    {
      Check(path == "RunPorterTests.txt" || path.Split('/')[0] is "Assets" or "ProjectSettings" or "Packages", "editor-template");
      Check(!path.StartsWith("Assets/RunPorter/", StringComparison.OrdinalIgnoreCase), "editor-template");
      var data = new byte[stream.Length]; stream.ReadExactly(data);
      if (path == "RunPorterTests.txt")
      {
        foreach (var line in Encoding.UTF8.GetString(data).TrimStart('\uFEFF').Split('\n', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
          Check(line.Length <= 1024 && tests.Count < 10000 && tests.Add(line), "editor-tests");
      }
      else template.Add(path, data);
      hash.AppendData(Encoding.UTF8.GetBytes(path + "\0"));
      hash.AppendData(SHA256.HashData(data));
    });
    Check(template.ContainsKey("Packages/manifest.json") &&
            template.TryGetValue("ProjectSettings/ProjectVersion.txt", out var text) &&
            Encoding.UTF8.GetString(text).Split('\n')[0].Trim() == "m_EditorVersion: " + version, "editor-template");
    Check(action != "editmode" || tests.Count > 0, "editor-tests");
    digest = Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
  }

  public static object Plan(string file, string version, string mode)
  {
    Check(file.StartsWith(@"C:\Program Files\", StringComparison.Ordinal) && Path.GetFileName(file) == "Unity.exe", "editor-plan");
    using var parent = new Tree(Path.GetDirectoryName(file)!, false);
    Owner.CheckInstallation(parent);
    using var h = parent.ToolFile("Unity.exe");
    using var pin = new FileStream(h, FileAccess.Read);
    var editor = new EditorBuild(file, version, mode);
    return new
    {
      program = "/C" + file[2..].Replace('\\', '/'),
      programSha256 = Convert.ToHexString(SHA256.HashData(pin)).ToLowerInvariant(),
      editor = new { mode, version, template = editor.digest },
      args = Array.Empty<string>(),
      cwd = ".",
      entryPaths = "inline"
    };
  }
  public static EditorBuild? Open(JsonElement spec, string file)
  {
    if (!spec.TryGetProperty("editor", out var config)) return null;
    Check(!spec.TryGetProperty("csharp", out _) && spec.GetProperty("args").GetArrayLength() == 0 &&
            spec.GetProperty("cwd").GetString() == ".", "editor-plan");
    var editor = new EditorBuild(file, config.GetProperty("version").GetString()!, config.GetProperty("mode").GetString()!);
    Check(config.GetProperty("template").GetString() == editor.digest, "editor-template");
    return editor;
  }
  internal static void Writable(string path, SecurityIdentifier sid)
  {
    var dir = new DirectoryInfo(path);
    var acl = dir.GetAccessControl();
    acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.Modify,
        InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
    dir.SetAccessControl(acl);
  }

  public object Run(string root, string temp, Func<string[], object> launch, Action active,
      Build.Output errors, SecurityIdentifier sid, Publication publication)
  {
    using var pinned = new Tree(Path.GetDirectoryName(root)!, true);
    foreach (var (key, bytes) in template)
    {
      active();
      string path = Path.Combine(root, key);
      Directory.CreateDirectory(Path.GetDirectoryName(path)!);
      using var file = File.Open(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
      file.Write(bytes);
    }
    // Work and src inherit RX. Grant writes only to disposable directories.
    foreach (var name in new[] { "Library", "Temp", "Logs", "obj", "UserSettings" })
      Writable(Directory.CreateDirectory(Path.Combine(root, name)).FullName, sid);
    string directory = Directory.CreateDirectory(Path.Combine(temp, "output")).FullName;
    string xml = Path.Combine(directory, "tests.xml");
    string[] task = mode == "editmode" ? ["-runTests", "-testPlatform", "EditMode", "-testResults", xml] :
            ["-quit", "-buildWindows64Player", Path.Combine(directory, "Game.exe")];
    var result = launch(["-batchmode", "-nographics", "-projectPath", root, "-logFile", "-", .. task]);
    var reply = JsonSerializer.SerializeToElement(result);
    if (reply.GetProperty("exitCode").GetInt32() != 0) return result;
    try
    {
      active();
      foreach (var (key, bytes) in template)
      {
        active();
        using var parent = new Tree(Path.GetDirectoryName(Path.Combine(root, key))!, true);
        using var file = new FileStream(parent.ToolFile(Path.GetFileName(key)), FileAccess.Read);
        Check(file.Length == bytes.Length && SHA256.HashData(file).SequenceEqual(SHA256.HashData(bytes)), "editor-template");
      }
      object report = mode == "editmode" ? ValidateTests(directory, tests, active) : ExportPlayer(directory, active, publication);
      active();
      return new
      {
        exitCode = 0,
        editorReport = report,
        stdout = reply.GetProperty("stdout").GetString(),
        stderr = errors.Read(),
        truncated = reply.GetProperty("truncated").GetBoolean(),
        changes = Array.Empty<object>()
      };
    }
    catch (Exception ex) when (ex is not OperationCanceledException and not TimeoutException)
    {
      publication.Dispose();
      errors.Append("\nEditor result missing or invalid\n");
      return new { exitCode = 126, stdout = reply.GetProperty("stdout").GetString(), stderr = errors.Read(), changes = Array.Empty<object>() };
    }
  }

  internal static object ValidateTests(string directory, IReadOnlySet<string> expected, Action active)
  {
    using var folder = new Tree(directory, true);
    using var file = new FileStream(folder.ToolFile("tests.xml"), FileAccess.Read);
    Check(file.Length is > 0 and <= 8388608 && expected.Count > 0, "editor-tests");
    active();
    string hash = Convert.ToHexString(SHA256.HashData(file)).ToLowerInvariant();
    active();
    file.Position = 0;
    using var xml = XmlReader.Create(file, new XmlReaderSettings { XmlResolver = null, DtdProcessing = DtdProcessing.Prohibit, MaxCharactersInDocument = 8388608 });
    xml.MoveToContent();
    Check(xml.Name == "test-run" && xml.NamespaceURI == "" && xml.GetAttribute("result") == "Passed" &&
        xml.GetAttribute("failed") == "0" && xml.GetAttribute("passed") == expected.Count.ToString() &&
        xml.GetAttribute("total") == expected.Count.ToString(), "editor-tests");
    foreach (var k in new[] { "skipped", "inconclusive", "errors", "warnings" })
      Check(xml.GetAttribute(k) is null or "0", "editor-tests");
    var seen = new HashSet<string>(StringComparer.Ordinal);
    int nodes = 0;
    while (xml.Read())
    {
      if ((++nodes & 255) == 0) active();
      Check(xml.Depth < 128, "editor-tests");
      if (xml.NodeType != XmlNodeType.Element) continue;
      Check(xml.NamespaceURI == "" && xml.Name is not ("failure" or "error" or "test-run"), "editor-tests");
      if (xml.Name is "test-suite" or "test-case")
        Check(xml.GetAttribute("result") == "Passed" && xml.GetAttribute("failed") is null or "0", "editor-tests");
      if (xml.Name == "test-case")
      {
        string name = xml.GetAttribute("fullname") ?? "";
        Check(expected.Contains(name) && seen.Add(name), "editor-tests");
      }
    }
    active();
    Check(seen.SetEquals(expected), "editor-tests");
    return new { mode = "editmode", passed = seen.Count, sha256 = hash };
  }

  internal sealed class Publication : IDisposable
  {
    string? partial, destination;
    Action? active;
    public void Stage(string path, string final, Action check)
    {
      partial = path; destination = final; active = check;
    }
    public void Commit()
    {
      if (partial == null) return;
      active!();
      File.Move(partial, destination!);
      partial = null;
    }
    public void Dispose()
    {
      if (partial != null) File.Delete(partial);
      partial = null;
    }
  }
  static void ValidateImage(FileStream file, bool dll)
  {
    using var pe = new PEReader(file, PEStreamOptions.LeaveOpen);
    var h = pe.PEHeaders;
    Check(h.CoffHeader.Machine == Machine.Amd64 && h.PEHeader?.Magic == PEMagic.PE32Plus &&
        h.CoffHeader.Characteristics.HasFlag(Characteristics.ExecutableImage) &&
        h.CoffHeader.Characteristics.HasFlag(Characteristics.Dll) == dll &&
        h.SectionHeaders.Any(s => s.SizeOfRawData > 0 && s.PointerToRawData > 0 &&
            (long)s.PointerToRawData + s.SizeOfRawData <= file.Length && s.SectionCharacteristics.HasFlag(SectionCharacteristics.ContainsCode)), "player");
    file.Position = 0;
  }
  internal static object ExportPlayer(string directory, Action active, Publication publication)
  {
    active();
    using var root = Owner.PlayerSpool(out var spool);
    long remaining = 1024L << 20;
    foreach (var previous in root.ToolNames())
    {
      active();
      using var pin = root.ToolFile(previous);
      remaining -= RandomAccess.GetLength(pin);
    }
    Check(remaining >= (512L << 20), "spool-full");
    string id = Guid.NewGuid().ToString("N");
    string path = Path.Combine(spool, id + ".partial");
    using var stream = File.Open(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
    publication.Stage(path, Path.Combine(spool, id + ".zip"), active);
    return new { mode = "player", file = id + ".zip", sha256 = PackPlayer(directory, stream, active) };
  }
  internal static string PackPlayer(string directory, FileStream stream, Action active)
  {
    var names = new HashSet<string>(StringComparer.Ordinal);
    byte[] block = new byte[65536];
    using (var zip = new ZipArchive(stream, ZipArchiveMode.Create, true))
    {
      Walk(directory, false, 500L << 20, (name, source) =>
      {
        Check(names.Add(name) && (name is "Game.exe" or "UnityPlayer.dll" or "UnityCrashHandler64.exe" or "GameAssembly.dll" ||
                  name.StartsWith("Game_Data/", StringComparison.Ordinal) || name.StartsWith("MonoBleedingEdge/", StringComparison.Ordinal)), "player");
        if (name is "Game.exe" or "UnityPlayer.dll") ValidateImage(source, name == "UnityPlayer.dll");
        if (name == "Game_Data/globalgamemanagers") Check(source.Length >= 20, "player");
        using var output = zip.CreateEntry(name, CompressionLevel.NoCompression).Open();
        int n;
        while ((n = source.Read(block)) > 0) { active(); output.Write(block, 0, n); }
      }, active);
    }
    Check(names.Contains("Game.exe") && names.Contains("UnityPlayer.dll") &&
        names.Contains("Game_Data/globalgamemanagers") && stream.Length <= (512L << 20), "player");
    stream.Flush(true); stream.Position = 0;
    using var digest = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
    int n;
    while ((n = stream.Read(block)) > 0) { active(); digest.AppendData(block, 0, n); }
    active();
    return Convert.ToHexString(digest.GetHashAndReset()).ToLowerInvariant();
  }
}
