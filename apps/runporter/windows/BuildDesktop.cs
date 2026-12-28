using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using static Native;
using static Tree;

// USER32 can be loaded even by console-only compilers. A scheduled task has
// its own noninteractive logon station. Never modify its ACL or lend a child
// the builder's desktop, the input desktop, or an interactive station.
internal sealed unsafe class BuildDesktop : IDisposable
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern nint CreateDesktopW(string name, nint device, nint mode, uint flags, uint access, ref SecurityAttributes attr);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern nint OpenWindowStationW(string name, bool inherit, uint access);
    [DllImport("user32.dll")] static extern nint GetProcessWindowStation();
    [DllImport("user32.dll")]
    static extern bool GetUserObjectInformationW(nint handle, int index, void* data, uint size, out uint used);
    [DllImport("user32.dll")] static extern bool CloseWindowStation(nint station);
    [DllImport("user32.dll")] static extern nint GetThreadDesktop(uint id);
    [DllImport("user32.dll")] static extern bool SetThreadDesktop(nint desktop);
    [DllImport("user32.dll")] static extern bool CloseDesktop(nint desktop);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("advapi32.dll")]
    static extern bool GetTokenInformation(nint token, int info, void* data, uint size, out uint used);

    public nint Station { get; private set; }
    public nint Desktop { get; private set; }

    public BuildDesktop(SecurityIdentifier self, SecurityIdentifier container)
    {
        nint station = GetProcessWindowStation(), thread = GetThreadDesktop(GetCurrentThreadId());
        uint* flags = stackalloc uint[3];
        char* current = stackalloc char[256];
        // UOI_FLAGS, WSF_VISIBLE, UOI_NAME. Fail closed on interactive logons.
        Check(station != 0 && thread != 0 && GetUserObjectInformationW(station, 1, flags, 12, out var used) &&
            used == 12 && (flags[2] & 1) == 0, "batch-logon-required");
        Check(GetUserObjectInformationW(station, 2, current, 512, out used) &&
            used is > 2 and <= 512 && used % 2 == 0, "station-name");
        string label = new(current, 0, (int)used / 2 - 1);
        using var identity = WindowsIdentity.GetCurrent();
        // TOKEN_STATISTICS.AuthenticationId follows TokenId (two LUIDs).
        uint* stats = stackalloc uint[32];
        Check(identity.User == self && GetTokenInformation(identity.Token, 10, stats, 128, out used) &&
            used >= 16 && label.Equals($"Service-0x{stats[3]:x}-{stats[2]:x}$",
                StringComparison.OrdinalIgnoreCase), "batch-binding");

        // WINSTA_READATTRIBUTES only. No clipboard, screen, atoms, desktop
        // enumeration/creation or access to the existing default desktop.
        Station = OpenWindowStationW(label, true, 0x02);
        Check(Station != 0, "batch-station");
        try
        {
            // Only READOBJECTS, CREATEWINDOW, WRITEOBJECTS on this new desktop.
            const uint access = 0x83;
            var acl = new RawSecurityDescriptor(
                $"D:P(A;;GA;;;SY)(A;;GA;;;{self})(A;;0x83;;;{container})S:(ML;;NW;;;LW)");
            var binary = new byte[acl.BinaryLength];
            acl.GetBinaryForm(binary, 0);
            fixed (byte* bytes = binary)
            {
                var attr = new SecurityAttributes { Size = sizeof(SecurityAttributes), Descriptor = bytes, Inherit = 1 };
                Desktop = CreateDesktopW("RP" + Guid.NewGuid().ToString("N"), 0, 0, 0, access, ref attr);
            }
            Check(Desktop != 0, "batch-desktop");
            Check(SetThreadDesktop(thread), "batch-desktop-restore");
        }
        catch { Dispose(); throw; }
    }

    public void Dispose()
    {
        bool ok = Desktop == 0 || CloseDesktop(Desktop);
        if (Station != 0) ok &= CloseWindowStation(Station);
        Desktop = Station = 0;
        Check(ok, "batch-desktop-close");
    }
}
