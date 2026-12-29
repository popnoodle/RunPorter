using System.Security.Cryptography;
using System.Text.Json;
using static Tree;

// Local developer CLI only. No worker, pipe, or tunnel dispatches this operation.
internal static class ReviewPublish
{
  static string Hash(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
  static byte[] Read(FileStream stream)
  {
    SingleFile(stream.SafeFileHandle);
    Check(stream.Length <= 8 * 1024 * 1024, "target-conflict");
    var bytes = new byte[stream.Length];
    stream.Position = 0;
    stream.ReadExactly(bytes);
    return bytes;
  }
  static void Replace(FileStream stream, byte[] bytes)
  {
    stream.Position = 0;
    stream.Write(bytes);
    stream.SetLength(bytes.Length);
    stream.Flush(true);
    Check(Read(stream).AsSpan().SequenceEqual(bytes), "verify-checkout");
  }
  internal static void Apply(string checkout, JsonElement plan)
  {
    string git = Path.Combine(checkout, ".git");
    using var repo = new Tree(git, true);
    void Verify(string file, string digest)
    {
      using var stream = new FileStream(repo.ToolFile(file), FileAccess.Read);
      Check(stream.Length <= 64 * 1024 * 1024 &&
          Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant() == plan.GetProperty(digest).GetString(), "index-conflict");
    }
    var pins = new Stack<IDisposable>();
    var rows = new List<(FileStream file, byte[] before, byte[] after)>();
    int changed = 0;
    try
    {
      var list = plan.GetProperty("rows");
      Check(list.GetArrayLength() is > 0 and <= 32);
      long budget = 32L << 20;
      foreach (var row in list.EnumerateArray())
      {
        string[] parts = row.GetProperty("path").GetString()!.Split('/');
        string dir = checkout;
        foreach (var part in parts)
        {
          Component(part);
          Check(!part.Equals(".git", StringComparison.OrdinalIgnoreCase));
        }
        foreach (var part in parts[..^1]) dir = Path.Combine(dir, part);
        var parent = new Tree(dir, true);
        pins.Push(parent);
        var file = new FileStream(parent.ReviewFile(parts[^1]), FileAccess.ReadWrite);
        pins.Push(file);
        var before = Read(file);
        var after = row.GetProperty("data").GetBytesFromBase64();
        Check((budget -= before.Length) >= 0 && after.Length <= 8 * 1024 * 1024 &&
            Hash(before) == row.GetProperty("before").GetString() &&
            Hash(after) == row.GetProperty("after").GetString(), "target-conflict");
        rows.Add((file, before, after));
      }
      Verify("index", "index");
      Verify("index.lock", "candidate");
      foreach (var row in rows)
      {
        changed++;
        Replace(row.file, row.after);
      }
      foreach (var row in rows) Check(Read(row.file).AsSpan().SequenceEqual(row.after), "target-conflict");
      Verify("index", "index");
      Verify("index.lock", "candidate");
      File.Move(Path.Combine(git, "index.lock"), Path.Combine(git, "index"), true);
    }
    catch
    {
      bool conflict = false;
      while (changed > 0)
      {
        var row = rows[--changed];
        try
        {
          var current = Read(row.file);
          if (current.AsSpan().SequenceEqual(row.before)) continue;
          Check(current.AsSpan().SequenceEqual(row.after), "rollback-conflict");
          Replace(row.file, row.before);
        }
        catch { conflict = true; }
      }
      Check(!conflict, "rollback-conflict");
      throw;
    }
    finally { while (pins.TryPop(out var entry)) entry.Dispose(); }
  }
}
