# Start an app-owned supervisor without inheriting the caller's console or pipes.
# CreateNoWindow alone prevents a console window, but .NET Framework's
# Process.Start can still inherit a captured launcher's stdout/stderr handles.
# The supervisor redirects its own command to the existing service log.
function Start-LauncherServiceProcess([string]$encodedCommand, [string]$workingDirectory) {
  if (-not ('InfiniteArchive.DetachedProcess' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace InfiniteArchive {
  public static class DetachedProcess {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo {
      public int cb;
      public string reserved, desktop, title;
      public int x, y, xSize, ySize, xCountChars, yCountChars, fillAttribute, flags;
      public short showWindow, reservedSize;
      public IntPtr reservedBytes, stdInput, stdOutput, stdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation {
      public IntPtr process, thread;
      public int processId, threadId;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateProcessW(string application, StringBuilder commandLine,
      IntPtr processAttributes, IntPtr threadAttributes,
      [MarshalAs(UnmanagedType.Bool)] bool inheritHandles, uint creationFlags,
      IntPtr environment, string directory, ref StartupInfo startup, out ProcessInformation process);
    [DllImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr handle);

    public static int Start(string executable, string encodedCommand, string directory) {
      // Only a known executable and a Base64 payload enter this command line.
      var command = new StringBuilder("\"" + executable + "\" -NoProfile -EncodedCommand " + encodedCommand);
      var startup = new StartupInfo();
      startup.cb = Marshal.SizeOf(typeof(StartupInfo));
      ProcessInformation info;
      if (!CreateProcessW(executable, command, IntPtr.Zero, IntPtr.Zero, false,
          0x08000000, IntPtr.Zero, directory, ref startup, out info)) {
        throw new Win32Exception(Marshal.GetLastWin32Error());
      }
      try { return info.processId; }
      finally { CloseHandle(info.thread); CloseHandle(info.process); }
    }
  }
}
'@
  }
  $executable = Join-Path ([Environment]::GetFolderPath('System')) 'WindowsPowerShell\v1.0\powershell.exe'
  # The readiness loop observes the PID independently, including early exits.
  return [pscustomobject]@{ Id = [InfiniteArchive.DetachedProcess]::Start($executable, $encodedCommand, $workingDirectory) }
}
