param(
  [Parameter(Mandatory = $true)][string]$ScriptPath,
  [string]$Directory = (Get-Location).Path
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This launcher requires Windows.' }
$resolvedScript = (Resolve-Path -LiteralPath $ScriptPath).Path
if ($resolvedScript.Contains('"')) { throw 'Invalid script path.' }
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class IsolatedTestDesktop {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo {
    public int cb; public string reserved; public string desktop; public string title;
    public int x, y, xSize, ySize, xChars, yChars, fill, flags;
    public short show, reservedSize; public IntPtr reservedBytes, input, output, error;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags, uint access, IntPtr security);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcess(string app, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo process);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static int Run(string app, string command, string directory) {
    string name = "OpenCodeTests-" + Guid.NewGuid().ToString("N");
    IntPtr desktop = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
    if (desktop == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    ProcessInfo process = new ProcessInfo();
    try {
      var startup = new StartupInfo { cb = Marshal.SizeOf<StartupInfo>(), desktop = "WinSta0\\" + name, flags = 1, show = 0 };
      // The desktop is never switched or activated. Children inherit it; console
      // allocation is disabled for this launcher process as an extra measure.
      if (!CreateProcess(app, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, directory, ref startup, out process))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      Console.WriteLine("Isolated Windows desktop: " + name + "; PID " + process.pid);
      while (WaitForSingleObject(process.process, 1000) == 258) { }
      GetExitCodeProcess(process.process, out uint code);
      return (int)code;
    } finally {
      if (process.thread != IntPtr.Zero) CloseHandle(process.thread);
      if (process.process != IntPtr.Zero) CloseHandle(process.process);
      CloseDesktop(desktop);
    }
  }
}
'@
$pwsh = (Get-Process -Id $PID).Path
$env:OPENCODE_TEST_ISOLATED_DESKTOP = '1'
exit [IsolatedTestDesktop]::Run($pwsh, ('"' + $pwsh + '" -NoProfile -NonInteractive -File "' + $resolvedScript + '"'), $Directory)
