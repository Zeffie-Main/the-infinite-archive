// Internal Windows runtime proof: contain only a newly created suspended process.
// Never adopts a PID, uses a process-name kill, or permits child breakaway.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace InfiniteArchive.RuntimeProof {
  public sealed class JobResult {
    public int ProcessId { get; set; }
    public uint ExitCode { get; set; }
    public bool AssignedBeforeResume { get; set; }
    public bool TimedOut { get; set; }
    public bool ForcedDescendants { get; set; }
    public bool ControllerLost { get; set; }
    public uint RemainingProcesses { get; set; }
  }
  public static class OwnedJob {
    private sealed class Lifetime {
      public IntPtr Job;
      public bool Disposed, ControllerLost;
    }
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
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits {
      public long processTime, jobTime;
      public uint flags;
      public UIntPtr minimumWorkingSet, maximumWorkingSet;
      public uint activeProcessLimit;
      public UIntPtr affinity;
      public uint priorityClass, schedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters {
      public ulong readOperations, writeOperations, otherOperations, readBytes, writeBytes, otherBytes;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits {
      public BasicLimits basic;
      public IoCounters io;
      public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting {
      public long userTime, kernelTime, periodUserTime, periodKernelTime;
      public uint pageFaults, totalProcesses, activeProcesses, terminatedProcesses;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out Accounting accounting, uint size, IntPtr returnedSize);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateProcessW(string application, StringBuilder commandLine,
      IntPtr processAttributes, IntPtr threadAttributes, [MarshalAs(UnmanagedType.Bool)] bool inheritHandles,
      uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInformation process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr handle);

    private static void Check(bool success, string stage) {
      if (!success) throw new Win32Exception(Marshal.GetLastWin32Error(), stage);
    }
    public static string QuoteArgument(string value) {
      if (value == null || value.IndexOf('\0') >= 0) throw new ArgumentException("Null argument refused");
      var result = new StringBuilder("\"");
      int slashes = 0;
      foreach (char character in value) {
        if (character == '\\') { slashes++; continue; }
        result.Append('\\', character == '"' ? slashes * 2 + 1 : slashes);
        result.Append(character);
        slashes = 0;
      }
      result.Append('\\', slashes * 2).Append('"');
      return result.ToString();
    }
    private static uint Active(IntPtr job) {
      Accounting accounting;
      Check(QueryInformationJobObject(job, 1, out accounting, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero), "query-job-accounting");
      return accounting.activeProcesses;
    }
    private static uint Drain(IntPtr job, int milliseconds) {
      var watch = Stopwatch.StartNew();
      uint active;
      while ((active = Active(job)) != 0 && watch.ElapsedMilliseconds < milliseconds) Thread.Sleep(25);
      return active;
    }
    public static JobResult Run(string executable, string[] arguments, string directory, string startedFile, string owner, int timeoutMilliseconds) {
      if (!Path.IsPathRooted(executable) || !Path.IsPathRooted(directory) || !Path.IsPathRooted(startedFile)) throw new ArgumentException("Absolute job paths required");
      if (Guid.ParseExact(owner, "D").ToString("D") != owner) throw new ArgumentException("Canonical owner UUID required");
      if (timeoutMilliseconds < 1000 || timeoutMilliseconds > 600000) throw new ArgumentException("Bounded job deadline required");
      var command = new StringBuilder(QuoteArgument(executable));
      foreach (string argument in arguments) command.Append(' ').Append(QuoteArgument(argument));
      if (command.Length >= 32767) throw new ArgumentException("Windows command line is too long");
      IntPtr job = IntPtr.Zero;
      Lifetime lifetime = null;
      var process = new ProcessInformation();
      bool created = false, resumed = false;
      try {
        job = CreateJobObjectW(IntPtr.Zero, null);
        Check(job != IntPtr.Zero, "create-job");
        lifetime = new Lifetime { Job = job };
        var limits = new ExtendedLimits();
        limits.basic.flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, no breakaway.
        Check(SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits))), "set-job-limits");
        var startup = new StartupInfo();
        startup.cb = Marshal.SizeOf(typeof(StartupInfo));
        created = CreateProcessW(executable, command, IntPtr.Zero, IntPtr.Zero, false, 0x08000004,
          IntPtr.Zero, directory, ref startup, out process);
        Check(created, "create-suspended-process");
        Check(AssignProcessToJobObject(job, process.process), "assign-suspended-process");
        var json = "{\"format\":\"archive-owned-job-start-v1\",\"owner\":\"" + owner + "\",\"pid\":" + process.processId + ",\"assignedBeforeResume\":true}";
        using (var file = new FileStream(startedFile, FileMode.CreateNew, FileAccess.Write, FileShare.Read)) {
          byte[] bytes = new UTF8Encoding(false).GetBytes(json);
          file.Write(bytes, 0, bytes.Length);
          file.Flush(true);
        }
        uint previousSuspendCount = ResumeThread(process.thread);
        Check(previousSuspendCount != UInt32.MaxValue, "resume-owned-process");
        if (previousSuspendCount != 1) throw new InvalidOperationException("New process was not suspended exactly once");
        resumed = true;
        var controllerWatch = new Thread(() => {
          // Only the creating Node controller holds the write end. Its crash or
          // explicit close causes EOF; no PID lookup/adoption is involved.
          try { Console.OpenStandardInput().ReadByte(); } catch { }
          lock (lifetime) {
            if (!lifetime.Disposed) {
              lifetime.ControllerLost = true;
              TerminateJobObject(lifetime.Job, 6);
            }
          }
        });
        controllerWatch.IsBackground = true;
        controllerWatch.Start();
        var result = new JobResult { ProcessId = process.processId, AssignedBeforeResume = true };
        uint wait = WaitForSingleObject(process.process, (uint)timeoutMilliseconds);
        if (wait == 0x102) {
          result.TimedOut = true;
          Check(TerminateJobObject(job, 3), "terminate-expired-job");
          Check(WaitForSingleObject(process.process, 5000) == 0, "wait-expired-root");
        } else Check(wait == 0, "wait-owned-root");
        uint code;
        Check(GetExitCodeProcess(process.process, out code), "read-owned-exit");
        result.ExitCode = code;
        if (Drain(job, 5000) != 0) {
          result.ForcedDescendants = true;
          Check(TerminateJobObject(job, 4), "terminate-undrained-descendants");
        }
        result.RemainingProcesses = Drain(job, 5000);
        lock (lifetime) result.ControllerLost = lifetime.ControllerLost;
        return result;
      } finally {
        // Before successful resume, terminate only our retained newly-created handle.
        // After resume, closing the non-inherited job handle contains its whole tree.
        if (created && !resumed && process.process != IntPtr.Zero) TerminateProcess(process.process, 5);
        if (created && process.thread != IntPtr.Zero) CloseHandle(process.thread);
        if (created && process.process != IntPtr.Zero) CloseHandle(process.process);
        if (lifetime != null) {
          lock (lifetime) { lifetime.Disposed = true; if (job != IntPtr.Zero) CloseHandle(job); }
        } else if (job != IntPtr.Zero) CloseHandle(job);
      }
    }
  }
}
