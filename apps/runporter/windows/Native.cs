using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using System.Text;
using System.Runtime.Versioning;
[assembly: SupportedOSPlatform("windows")]

internal static unsafe class Native
{
    [StructLayout(LayoutKind.Sequential)]
    internal struct Info
    {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Access, Write;
        public uint Volume, High, Low, Links, IdHigh, IdLow;
        public readonly string Id => $"{Volume}:{((ulong)IdHigh << 32) | IdLow}";
        public readonly long Length => ((long)High << 32) | Low;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct UnicodeName { public ushort Size, Capacity; public char* Buffer; }
    [StructLayout(LayoutKind.Sequential)]
    internal struct ObjectAttributes
    {
        public int Size;
        public IntPtr Root;
        public UnicodeName* Name;
        public uint Attributes;
        public IntPtr Security, Quality;
    }

    [DllImport("ntdll.dll")]
    internal static extern int NtCreateFile(out SafeFileHandle file, uint access,
        ref ObjectAttributes attributes, IntPtr* status, IntPtr allocation, uint flags,
        uint share, uint disposition, uint options, IntPtr extended, uint length);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    internal static extern SafeFileHandle CreateFileW(string name, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    internal static extern uint QueryDosDeviceW(string drive, StringBuilder name, uint count);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    internal static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder name, uint count, uint flags);
    [DllImport("kernel32.dll")]
    internal static extern bool GetFileInformationByHandle(SafeFileHandle file, out Info info);
    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, byte[] buffer, uint count);

    [StructLayout(LayoutKind.Sequential)]
    internal struct SecurityAttributes { public int Size; public byte* Descriptor; public int Inherit; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    internal static extern SafePipeHandle CreateNamedPipeW(string name, uint openMode, uint pipeMode,
        uint instances, uint output, uint input, uint timeout, ref SecurityAttributes security);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "CreateFileW", SetLastError = true)]
    internal static extern SafePipeHandle ConnectPipe(string name, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll")]
    internal static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);
    [DllImport("kernel32.dll")]
    internal static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint pid);
    [DllImport("advapi32.dll", SetLastError = true)]
    internal static extern bool GetTokenInformation(SafeAccessTokenHandle token, int kind,
        IntPtr buffer, int size, out int required);
    [DllImport("advapi32.dll")]
    internal static extern uint GetSecurityInfo(SafeFileHandle handle, int kind, uint flags,
        IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll")]
    internal static extern uint GetSecurityDescriptorLength(IntPtr descriptor);

    [StructLayout(LayoutKind.Sequential)]
    internal struct Blob { public int Size; public IntPtr Data; }
    [DllImport("crypt32.dll")]
    internal static extern bool CryptProtectData(ref Blob input, IntPtr label, IntPtr entropy, IntPtr reserved,
        IntPtr prompt, uint flags, out Blob output);
    [DllImport("crypt32.dll")]
    internal static extern bool CryptUnprotectData(ref Blob input, IntPtr label, IntPtr entropy, IntPtr reserved,
        IntPtr prompt, uint flags, out Blob output);
    [DllImport("kernel32.dll")]
    internal static extern IntPtr LocalFree(IntPtr memory);
}
