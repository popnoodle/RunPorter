using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;
using static Tree;

internal static partial class Owner
{
    static string ProgramRoot => Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
    internal static DirectorySecurity OwnerAcl(SecurityIdentifier? reader)
    {
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(true, false);
        void Allow(SecurityIdentifier sid, FileSystemRights rights) =>
            acl.AddAccessRule(new FileSystemAccessRule(sid, rights, InheritanceFlags.ContainerInherit |
                InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        Allow(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), FileSystemRights.FullControl);
        Allow(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), FileSystemRights.FullControl);
        if (reader != null) Allow(reader, FileSystemRights.ReadAndExecute);
        return acl;
    }

    internal static void MaintenanceHome(bool create)
    {
        using var parent = new Tree(ProgramRoot, false);
        var home = new DirectoryInfo(Path.Combine(ProgramRoot, "RunPorter-Maintenance"));
        if (create && !home.Exists) home.Create(OwnerAcl(null));
        using var tree = new Tree(home.FullName, false);
        CheckInstallation(tree);
        var acl = Security(tree.Handles[^1]);
        Check((acl.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0 &&
            acl.DiscretionaryAcl is { Count: 2 }, "maintenance-acl");
        foreach (GenericAce ace in acl.DiscretionaryAcl!)
            Check(ace is CommonAce rule && rule.AceQualifier == AceQualifier.AccessAllowed &&
                (rule.SecurityIdentifier.Value is "S-1-5-18" or "S-1-5-32-544") &&
                rule.AccessMask == (int)FileSystemRights.FullControl &&
                rule.AceFlags == (AceFlags.ContainerInherit | AceFlags.ObjectInherit), "maintenance-acl");
    }

    // A separate synthetic workspace. Never change an existing directory or ACL.
    internal static string ControlRoot(string name, SecurityIdentifier reader)
    {
        Check(System.Text.RegularExpressions.Regex.IsMatch(name, @"\A[a-z0-9-]{1,32}\z"));
        using var parent = new Tree(ProgramRoot, false);
        var root = new DirectoryInfo(Path.Combine(ProgramRoot, "RunPorter-Control-" + name));
        Check(!root.Exists, "control-exists");
        root.Create(OwnerAcl(reader));
        using var folder = new Tree(root.FullName, false);
        CheckInstallation(folder);
        return root.FullName;
    }

    // Advisory only. Deny ACEs, per-file ACLs and actual token memberships
    // must still be checked by the builder itself after provisioning.
    static string BroadAccess(SafeFileHandle handle)
    {
        var acl = Security(handle);
        if (acl.DiscretionaryAcl == null) return "unknown";
        string result = "not-observed";
        foreach (GenericAce entry in acl.DiscretionaryAcl)
        {
            if (entry is not CommonAce ace || ace.IsCallback) return "unknown";
            if (ace.AceQualifier != AceQualifier.AccessAllowed ||
                ace.SecurityIdentifier.Value is not ("S-1-1-0" or "S-1-5-11" or "S-1-5-32-545" or "S-1-5-32-546") ||
                (ace.AccessMask & unchecked((int)0x90000001)) == 0) continue;
            if ((ace.AceFlags & AceFlags.Inherited) != 0) return "inherited";
            result = "explicit";
        }
        return result;
    }

    internal static object WorkspaceAcl(string root)
    {
        using var tree = new Tree(root, false);
        string probe;
        try {
            using var file = tree.StateFile("Probe.cs", StateAccess.Inspect);
            SingleFile(file);
            probe = BroadAccess(file);
        }
        catch (InvalidDataException e) when (e.Message == "missing") { probe = "absent"; }
        catch (Exception) { probe = "unknown"; }
        return new { directory = BroadAccess(tree.Handles[^1]), probe };
    }
}
