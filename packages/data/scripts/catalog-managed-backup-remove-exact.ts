// Exact ordinary-user removal of persisted managed-backup members.
//
// The caller owns durable intent, pin guards, retry and reporting. This helper
// only removes the exact persisted file or empty directory it can prove is
// still the recorded object. It never changes an ACL or escalates.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { lstat, open, rmdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";

export const exactRemovalFormat = "mtg-tool-managed-remove-exact-v1" as const;

const memberLimit = 10_000;
const childOutputLimit = 8 * 1024 * 1024;
const decimalPattern = /^(?:0|[1-9]\d*)$/u;
const sha256Pattern = /^[a-f0-9]{64}$/u;
const refusalReasons = new Set<string>([
  "invalid-input",
  "path-escape",
  "replaced",
  "hardlink",
  "reparse",
  "content-changed",
  "named-stream",
  "busy",
  "readonly",
  "denied",
  "not-empty",
  "unsupported",
  "native-error",
]);

export interface ExactRemovalIdentity {
  dev: string;
  ino: string;
  birthtimeNs: string;
}

export type ExactRemovalMemberType = "file" | "directory";

export interface ExactRemovalMember {
  relativePath: string;
  type: ExactRemovalMemberType;
  identity: ExactRemovalIdentity;
  /** Required for a file: exact persisted byte size as a decimal string. */
  size?: string;
  /** Required for a file: exact persisted lowercase SHA-256. */
  sha256?: string;
}

export interface ExactRemovalRequest {
  /**
   * The exact chosen backup folder; members are relative to it. Every ancestor
   * directory beneath the root must also be present as a persisted directory
   * member so its identity can be bound before its children are opened.
   */
  root: string;
  rootIdentity: ExactRemovalIdentity;
  members: ExactRemovalMember[];
}

/**
 * Refusal qualification: `reparse` is an observed reparse point at the root,
 * an ancestor, or the member (a symbolic link on POSIX). On Windows, opens
 * are handle-relative: each component is
 * opened relative to the already-held parent, never by an absolute path, and
 * FILE_OPEN_REPARSE_POINT opens a reparse point for inspection instead of
 * following it. OBJ_DONT_REPARSE is also set; Microsoft's public NtCreateFile
 * page does not reconcile that flag, so the documented guarantee is the
 * directory-relative open plus refusal of an observed reparse. `replaced`
 * includes a changed member and a changed persisted ancestor-directory
 * identity. `absent` is unproven (it may be an earlier removal), never a
 * removal claim. `named-stream` means the held target exposes a data stream
 * other than the unnamed `::$DATA` stream; `content-changed` also covers an
 * unreadable or malformed stream query. `busy`, `denied`, `readonly`,
 * `not-empty` and `unsupported` are the corresponding native refusals.
 */
export type ExactRemovalRefusalReason =
  | "invalid-input"
  | "path-escape"
  | "replaced"
  | "hardlink"
  | "reparse"
  | "content-changed"
  | "named-stream"
  | "busy"
  | "readonly"
  | "denied"
  | "not-empty"
  | "unsupported"
  | "native-error";

export type ExactRemovalOutcome =
  | { relativePath: string; type: ExactRemovalMemberType; status: "removed" }
  | { relativePath: string; type: ExactRemovalMemberType; status: "absent"; proven: false }
  | {
      relativePath: string;
      type: ExactRemovalMemberType;
      status: "refused";
      reason: ExactRemovalRefusalReason;
      detail: string;
    };

export interface ExactRemovalResult {
  root: string;
  /**
   * Processed members only, children before parents. Earlier outcomes survive a
   * refusal. A thrown global error (including a subprocess timeout, or a
   * malformed or lost response) does not prove that no earlier member was
   * removed, so the caller must resume from its durable per-member intent.
   */
  outcomes: ExactRemovalOutcome[];
}

export type ExactRemovalErrorCode = "invalid-input" | "unsupported" | "root-changed" | "native-error";
export class ExactRemovalError extends Error {
  constructor(
    readonly code: ExactRemovalErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ExactRemovalError";
  }
}

interface NormalizedMember {
  relativePath: string;
  type: ExactRemovalMemberType;
  identity: ExactRemovalIdentity;
  size: string;
  sha256: string;
}

function invalid(message: string): never {
  throw new ExactRemovalError("invalid-input", message);
}

function assertIdentity(value: unknown, label: string): ExactRemovalIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value))
    invalid(`Exact-removal ${label} identity is missing`);
  const record = value as Record<string, unknown>;
  const dev = record.dev;
  const ino = record.ino;
  const birthtimeNs = record.birthtimeNs;
  if (typeof dev !== "string" || !decimalPattern.test(dev))
    invalid(`Exact-removal ${label} dev is not canonical decimal`);
  if (typeof ino !== "string" || !decimalPattern.test(ino))
    invalid(`Exact-removal ${label} ino is not canonical decimal`);
  if (typeof birthtimeNs !== "string" || !decimalPattern.test(birthtimeNs))
    invalid(`Exact-removal ${label} birthtimeNs is not canonical decimal`);
  return { dev, ino, birthtimeNs };
}

function normalizeRoot(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0"))
    invalid("Exact-removal root must be a non-empty local path");
  if (/^[\\/]{2}/u.test(value)) invalid("Exact-removal root must not be a UNC or device path");
  if (process.platform === "win32") {
    if (!/^[A-Za-z]:[\\/]/u.test(value)) invalid("Exact-removal root must be an absolute local drive path");
    if (value.slice(2).includes(":")) invalid("Exact-removal root must not contain a stream separator");
  } else if (!isAbsolute(value)) invalid("Exact-removal root must be absolute");
  const absolute = resolve(value);
  if (absolute === parse(absolute).root) invalid("Exact-removal root cannot be a volume root");
  return absolute;
}

const reservedName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

function normalizeMember(value: unknown, index: number): NormalizedMember {
  if (!value || typeof value !== "object" || Array.isArray(value))
    invalid(`Exact-removal member ${index} is not an object`);
  const record = value as Record<string, unknown>;
  const rawPath = record.relativePath;
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0"))
    invalid(`Exact-removal member ${index} has no relative path`);
  const path = rawPath.replaceAll("/", "\\");
  if (path.startsWith("\\") || /^[A-Za-z]:/u.test(path) || path.includes(":"))
    invalid(`Exact-removal member path is not relative: ${rawPath}`);
  const segments = path.split("\\");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..")
      invalid(`Exact-removal member path is not canonical: ${rawPath}`);
    const control = [...segment].some((character) => (character.codePointAt(0) ?? 0) < 32);
    if (segment.length > 255) invalid(`Exact-removal member path has an overlong segment: ${rawPath}`);
    if (/[. ]$/u.test(segment) || control) invalid(`Exact-removal member path has an unsafe segment: ${rawPath}`);
    if (reservedName.test(segment)) invalid(`Exact-removal member path is a reserved name: ${rawPath}`);
  }
  const type = record.type;
  if (type !== "file" && type !== "directory") invalid(`Exact-removal member ${index} has an unknown type`);
  const identity = assertIdentity(record.identity, `member ${index}`);
  if (type === "file") {
    if (typeof record.size !== "string" || !decimalPattern.test(record.size))
      invalid(`Exact-removal file ${rawPath} has no canonical decimal size`);
    if (typeof record.sha256 !== "string" || !sha256Pattern.test(record.sha256))
      invalid(`Exact-removal file ${rawPath} has no lowercase SHA-256`);
    return { relativePath: segments.join("\\"), type, identity, size: record.size, sha256: record.sha256 };
  }
  if ((record.size !== undefined && record.size !== null) || (record.sha256 !== undefined && record.sha256 !== null))
    invalid(`Exact-removal directory ${rawPath} must not carry file content fields`);
  return { relativePath: segments.join("\\"), type, identity, size: "", sha256: "" };
}

function normalizeMembers(value: unknown): NormalizedMember[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > memberLimit)
    invalid(`Exact-removal members must be a bounded non-empty list (maximum ${memberLimit})`);
  const members = value.map(normalizeMember);
  const seen = new Set<string>();
  for (const member of members) {
    const key = member.relativePath.toLowerCase();
    if (seen.has(key)) invalid(`Exact-removal member is duplicated: ${member.relativePath}`);
    seen.add(key);
  }
  const directoryKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const directories = new Set(
    members.filter((member) => member.type === "directory").map((member) => directoryKey(member.relativePath)),
  );
  for (const member of members) {
    const segments = member.relativePath.split("\\");
    let ancestor = "";
    for (const segment of segments.slice(0, -1)) {
      ancestor = ancestor ? `${ancestor}\\${segment}` : segment;
      if (!directories.has(directoryKey(ancestor)))
        invalid(`Exact-removal ancestor must be a persisted directory member: ${ancestor}`);
    }
  }
  return members.sort((left, right) => {
    const depth = right.relativePath.split("\\").length - left.relativePath.split("\\").length;
    return depth || (left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0);
  });
}

// The native helper is too large for a command line, so a tiny loader reads one
// base64 JSON envelope (script plus structured request) from stdin and invokes it.
const loaderScript = String.raw`$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
  $raw = [Console]::In.ReadToEnd()
  if ([String]::IsNullOrWhiteSpace($raw)) { throw 'native-error: Missing exact-removal input' }
  $payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($raw.Trim())) | ConvertFrom-Json
  $request = $payload.request
  & ([ScriptBlock]::Create([string]$payload.script))
} catch {
  $message = $_.Exception.Message
  if ($message.Length -gt 1000) { $message = $message.Substring(0, 1000) }
  [Console]::Error.WriteLine($message)
  exit 1
}`;

const windowsScript = String.raw`$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
  $null = Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class ManagedBackupExactRemove {
  const uint DeleteAccess = 0x00010000u;
  const uint FileReadData = 0x00000001u;
  const uint FileListDirectory = 0x00000001u;
  const uint ReadAttributes = 0x00000080u;
  const uint ShareReadWrite = 0x00000003u;
  const uint OpenExisting = 3u;
  const uint BackupSemantics = 0x02000000u;
  const uint OpenReparsePoint = 0x00200000u;
  const uint FileOpenReparsePoint = 0x00200000u;
  const uint FileTraverse = 0x00000020u;
  const uint Synchronize = 0x00100000u;
  const uint FileDirectoryFile = 0x00000001u;
  const uint FileNonDirectoryFile = 0x00000040u;
  const uint FileSynchronousIoNonAlert = 0x00000020u;
  const uint FileOpen = 1u;
  const uint ObjCaseInsensitive = 0x00000040u;
  const uint ObjDontReparse = 0x00001000u;
  const uint AttributeReparsePoint = 0x00000400u;
  const uint AttributeDirectory = 0x00000010u;
  const uint AttributeReadOnly = 0x00000001u;
  const int DispositionInfoExClass = 21;
  const int FileStreamInfoClass = 7;
  const uint DispositionDelete = 1u;
  const uint DispositionPosix = 2u;
  const uint MaxStreamInfoBytes = 1024u * 1024u;
  const int ErrorHandleEof = 38;
  const int ErrorMoreData = 234;
  const int StatusObjectNameNotFound = unchecked((int)0xC0000034);
  const int StatusObjectPathNotFound = unchecked((int)0xC000003A);
  const int StatusAccessDenied = unchecked((int)0xC0000022);
  const int StatusSharingViolation = unchecked((int)0xC0000043);
  const int StatusDeletePending = unchecked((int)0xC0000056);
  const int StatusFileIsADirectory = unchecked((int)0xC00000BA);
  const int StatusNotADirectory = unchecked((int)0xC0000103);
  const int StatusNotSupported = unchecked((int)0xC00000BB);
  const int StatusInvalidParameter = unchecked((int)0xC000000D);
  const int StatusObjectNameInvalid = unchecked((int)0xC0000033);
  const int StatusObjectPathSyntaxBad = unchecked((int)0xC000003B);
  const int StatusReparsePointEncountered = unchecked((int)0xC000050B);
  const int ErrorFileNotFound = 2;
  const int ErrorPathNotFound = 3;
  const int ErrorAccessDenied = 5;
  const int ErrorSharingViolation = 32;
  const int ErrorInvalidFunction = 1;
  const int ErrorNotSupported = 50;
  const int ErrorInvalidParameter = 87;
  const int ErrorDirNotEmpty = 145;
  const ulong FileTimeEpoch = 116444736000000000UL;

  [StructLayout(LayoutKind.Sequential)]
  struct ByHandleFileInformation {
    public uint FileAttributes;
    public uint CreationTimeLow;
    public uint CreationTimeHigh;
    public uint LastAccessTimeLow;
    public uint LastAccessTimeHigh;
    public uint LastWriteTimeLow;
    public uint LastWriteTimeHigh;
    public uint VolumeSerialNumber;
    public uint FileSizeHigh;
    public uint FileSizeLow;
    public uint NumberOfLinks;
    public uint FileIndexHigh;
    public uint FileIndexLow;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct FileDispositionInfoEx {
    public uint Flags;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct UnicodeString {
    public ushort Length;
    public ushort MaximumLength;
    public IntPtr Buffer;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct ObjectAttributes {
    public uint Length;
    public IntPtr RootDirectory;
    public IntPtr ObjectName;
    public uint Attributes;
    public IntPtr SecurityDescriptor;
    public IntPtr SecurityQualityOfService;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IoStatusBlock {
    public int Status;
    public IntPtr Information;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr attributes, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle handle, out ByHandleFileInformation information);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int informationClass, IntPtr information, uint size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle handle, int informationClass, ref FileDispositionInfoEx information, uint size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool ReadFile(SafeFileHandle handle, byte[] buffer, uint bytesToRead, out uint bytesRead, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("ntdll.dll")]
  static extern int NtCreateFile(out IntPtr fileHandle, uint desiredAccess, ref ObjectAttributes objectAttributes,
    out IoStatusBlock ioStatusBlock, IntPtr allocationSize, uint fileAttributes, uint shareAccess,
    uint createDisposition, uint createOptions, IntPtr eaBuffer, uint eaLenght);
  [DllImport("ntdll.dll")]
  static extern int RtlNtStatusToDosError(int status);

  sealed class NativeFailure : Exception {
    public readonly int Code;
    public NativeFailure(int code) : base("Win32 error " + code.ToString(CultureInfo.InvariantCulture)) { Code = code; }
  }

  sealed class NtFailure : Exception {
    public readonly int Status;
    public NtFailure(int status) : base("NTSTATUS 0x" + status.ToString("X8", CultureInfo.InvariantCulture)) { Status = status; }
  }

  sealed class MemberRefusal : Exception {
    public readonly string Reason;
    public MemberRefusal(string reason, string detail) : base(detail) { Reason = reason; }
  }

  sealed class DirectoryIdentity {
    public readonly ulong Dev;
    public readonly ulong Ino;
    public readonly ulong Birth;
    public DirectoryIdentity(ulong dev, ulong ino, ulong birth) { Dev = dev; Ino = ino; Birth = birth; }
  }

  sealed class Outcome {
    public string Status;
    public string Reason;
    public string Detail;
  }

  public static string[] Remove(string rootValue, string rootDev, string rootIno, string rootBirth,
      string[] relativePaths, int[] kinds, string[] devs, string[] inos, string[] births, string[] sizes, string[] hashes) {
    if (relativePaths == null || relativePaths.Length == 0)
      throw new InvalidOperationException("invalid-input: No members were supplied");
    if (kinds == null || devs == null || inos == null || births == null || sizes == null || hashes == null ||
        kinds.Length != relativePaths.Length || devs.Length != relativePaths.Length || inos.Length != relativePaths.Length ||
        births.Length != relativePaths.Length || sizes.Length != relativePaths.Length || hashes.Length != relativePaths.Length)
      throw new InvalidOperationException("invalid-input: Member fields are not aligned");
    string root;
    try { root = Path.GetFullPath(rootValue); }
    catch (Exception error) { throw new InvalidOperationException("invalid-input: Root path is invalid: " + error.Message); }
    string volume = Path.GetPathRoot(root);
    if (String.IsNullOrEmpty(volume) || volume.StartsWith("\\\\", StringComparison.Ordinal))
      throw new InvalidOperationException("invalid-input: Root must be a local drive path");
    if (root.Length > volume.Length) root = root.TrimEnd('\\', '/');
    if (root.Length == volume.Length)
      throw new InvalidOperationException("invalid-input: Root cannot be a volume root");

    string[] normalized = new string[relativePaths.Length];
    ulong[] devValues = new ulong[relativePaths.Length];
    ulong[] inoValues = new ulong[relativePaths.Length];
    ulong[] birthValues = new ulong[relativePaths.Length];
    ulong[] sizeValues = new ulong[relativePaths.Length];
    HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    for (int i = 0; i < relativePaths.Length; i++) {
      normalized[i] = NormalizeRelative(relativePaths[i]);
      if (!seen.Add(normalized[i]))
        throw new InvalidOperationException("invalid-input: Duplicate member path " + normalized[i]);
      if (kinds[i] != 0 && kinds[i] != 1)
        throw new InvalidOperationException("invalid-input: Unknown member type for " + normalized[i]);
      devValues[i] = ParseDecimal(devs[i], "member dev");
      inoValues[i] = ParseDecimal(inos[i], "member ino");
      birthValues[i] = ParseDecimal(births[i], "member birthtimeNs");
      if (kinds[i] == 0) {
        sizeValues[i] = ParseDecimal(sizes[i], "member size");
        if (!IsLowerSha256(hashes[i]))
          throw new InvalidOperationException("invalid-input: Member SHA-256 is malformed for " + normalized[i]);
      }
    }
    HashSet<string> processed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    for (int i = 0; i < normalized.Length; i++) {
      for (string parent = ParentOf(normalized[i]); parent.Length > 0; parent = ParentOf(parent)) {
        if (processed.Contains(parent))
          throw new InvalidOperationException("invalid-input: A parent member precedes its child " + normalized[i]);
      }
      processed.Add(normalized[i]);
    }

    ulong expectedDev = ParseDecimal(rootDev, "root dev");
    ulong expectedIno = ParseDecimal(rootIno, "root ino");
    ulong expectedBirth = ParseDecimal(rootBirth, "root birthtimeNs");

    Dictionary<string, DirectoryIdentity> directories = new Dictionary<string, DirectoryIdentity>(StringComparer.OrdinalIgnoreCase);
    for (int i = 0; i < normalized.Length; i++) {
      if (kinds[i] == 1) directories[normalized[i]] = new DirectoryIdentity(devValues[i], inoValues[i], birthValues[i]);
    }
    for (int i = 0; i < normalized.Length; i++) {
      string ancestor = "";
      string[] memberParts = normalized[i].Split('\\');
      for (int j = 0; j < memberParts.Length - 1; j++) {
        ancestor = ancestor.Length == 0 ? memberParts[j] : ancestor + "\\" + memberParts[j];
        if (!directories.ContainsKey(ancestor))
          throw new InvalidOperationException("invalid-input: Ancestor directory must be a persisted directory member: " + ancestor);
      }
    }

    List<SafeFileHandle> rootChain = new List<SafeFileHandle>();
    try {
      SafeFileHandle volumeHandle;
      try { volumeHandle = OpenVolumeRoot(volume); }
      catch (NativeFailure failure) {
        throw new InvalidOperationException("root-changed: Volume root cannot be opened (" + failure.Code.ToString(CultureInfo.InvariantCulture) + ")");
      }
      rootChain.Add(volumeHandle);
      SafeFileHandle rootHandle = volumeHandle;
      string[] rootParts = root.Substring(volume.Length).Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
      for (int i = 0; i < rootParts.Length; i++) {
        rootHandle = OpenRootComponent(rootHandle, rootParts[i]);
        rootChain.Add(rootHandle);
      }
      ByHandleFileInformation rootInfo;
      try { rootInfo = Read(rootHandle); }
      catch (NativeFailure failure) {
        throw new InvalidOperationException("root-changed: Root cannot be inspected (" + failure.Code.ToString(CultureInfo.InvariantCulture) + ")");
      }
      if (Volume(rootInfo) != expectedDev || Index(rootInfo) != expectedIno || Birth(rootInfo) != expectedBirth)
        throw new InvalidOperationException("root-changed: Root identity changed");

      List<string> lines = new List<string>();
      for (int i = 0; i < normalized.Length; i++) {
        Outcome outcome;
        try {
          outcome = RemoveOne(rootHandle, rootChain, normalized[i], kinds[i], devValues[i], inoValues[i], birthValues[i], sizeValues[i], hashes[i], directories);
        } catch (MemberRefusal refusal) {
          outcome = Refused(refusal.Reason, refusal.Message);
        } catch (NtFailure failure) {
          outcome = IsNotFound(failure.Status) ? Absent() : Refused(ReasonForNt(failure.Status), failure.Message);
        } catch (NativeFailure failure) {
          outcome = (failure.Code == ErrorFileNotFound || failure.Code == ErrorPathNotFound) ? Absent() : Refused(ReasonFor(failure.Code), failure.Message);
        } catch (Exception error) {
          outcome = Refused("native-error", error.Message);
        }
        lines.Add(i.ToString(CultureInfo.InvariantCulture) + "\t" + outcome.Status + "\t" + outcome.Reason + "\t" + Clean(outcome.Detail));
        if (outcome.Status == "refused") break;
      }
      return lines.ToArray();
    } finally {
      for (int i = rootChain.Count - 1; i >= 0; i--) rootChain[i].Dispose();
    }
  }

  static SafeFileHandle OpenVolumeRoot(string path) {
    SafeFileHandle handle = CreateFileW(path, ReadAttributes | FileTraverse | Synchronize, ShareReadWrite, IntPtr.Zero, OpenExisting, BackupSemantics | OpenReparsePoint, IntPtr.Zero);
    if (handle.IsInvalid) {
      int code = Marshal.GetLastWin32Error();
      handle.Dispose();
      throw new NativeFailure(code);
    }
    try {
      ByHandleFileInformation info = Read(handle);
      if ((info.FileAttributes & AttributeReparsePoint) != 0)
        throw new InvalidOperationException("root-changed: Volume root is a reparse point");
      if ((info.FileAttributes & AttributeDirectory) == 0)
        throw new InvalidOperationException("root-changed: Volume root is not a directory");
      return handle;
    } catch {
      handle.Dispose();
      throw;
    }
  }

  static SafeFileHandle OpenRootComponent(SafeFileHandle parent, string name) {
    try {
      return OpenPlainRelativeDirectory(parent, name);
    } catch (MemberRefusal refusal) {
      throw new InvalidOperationException("root-changed: " + refusal.Reason + ": " + refusal.Message);
    } catch (NtFailure failure) {
      throw new InvalidOperationException("root-changed: " + ReasonForNt(failure.Status) + " opening " + name);
    }
  }

  static SafeFileHandle OpenPlainRelativeDirectory(SafeFileHandle parent, string name) {
    SafeFileHandle handle = NtOpenRelative(parent, name, ReadAttributes | FileTraverse | Synchronize, ShareReadWrite, true);
    try {
      ByHandleFileInformation info = Read(handle);
      if ((info.FileAttributes & AttributeReparsePoint) != 0)
        throw new MemberRefusal("reparse", "Ancestor is a reparse point: " + name);
      if ((info.FileAttributes & AttributeDirectory) == 0)
        throw new MemberRefusal("replaced", "Ancestor is not a directory: " + name);
      return handle;
    } catch {
      handle.Dispose();
      throw;
    }
  }

  static SafeFileHandle NtOpenRelative(SafeFileHandle parent, string name, uint access, uint share, bool directory) {
    // Microsoft documents RootDirectory-relative resolution but not atomic containment
    // under every concurrent namespace change; observed reparse changes are rechecked.
    if (name.Length == 0 || name.Length > 255)
      throw new MemberRefusal("invalid-input", "Member component is not a valid Windows name: " + name);
    UnicodeString unicode = new UnicodeString();
    unicode.Length = (ushort)(name.Length * 2);
    unicode.MaximumLength = (ushort)(unicode.Length + 2);
    unicode.Buffer = Marshal.StringToHGlobalUni(name);
    IntPtr namePointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeString)));
    try {
      Marshal.StructureToPtr(unicode, namePointer, false);
      ObjectAttributes attributes = new ObjectAttributes();
      attributes.Length = (uint)Marshal.SizeOf(typeof(ObjectAttributes));
      attributes.RootDirectory = parent.DangerousGetHandle();
      attributes.ObjectName = namePointer;
      attributes.Attributes = ObjCaseInsensitive | ObjDontReparse;
      IoStatusBlock ioStatus;
      IntPtr handle;
      uint options = FileOpenReparsePoint | FileSynchronousIoNonAlert | (directory ? FileDirectoryFile : FileNonDirectoryFile);
      int status = NtCreateFile(out handle, access, ref attributes, out ioStatus, IntPtr.Zero, 0u, share, FileOpen, options, IntPtr.Zero, 0u);
      if (status < 0) {
        if (handle != IntPtr.Zero) CloseHandle(handle);
        throw new NtFailure(status);
      }
      return new SafeFileHandle(handle, true);
    } finally {
      Marshal.FreeHGlobal(unicode.Buffer);
      Marshal.FreeHGlobal(namePointer);
    }
  }

  static Outcome RemoveOne(SafeFileHandle rootHandle, List<SafeFileHandle> rootChain, string relative, int kind, ulong dev, ulong ino, ulong birth, ulong size, string hash, Dictionary<string, DirectoryIdentity> directories) {
    string[] parts = relative.Split('\\');
    List<SafeFileHandle> chain = new List<SafeFileHandle>();
    try {
      SafeFileHandle current = rootHandle;
      string ancestor = "";
      for (int i = 0; i < parts.Length - 1; i++) {
        ancestor = ancestor.Length == 0 ? parts[i] : ancestor + "\\" + parts[i];
        SafeFileHandle next = OpenPlainRelativeDirectory(current, parts[i]);
        chain.Add(next);
        DirectoryIdentity expected;
        if (!directories.TryGetValue(ancestor, out expected))
          throw new MemberRefusal("invalid-input", "Ancestor directory identity is not persisted: " + ancestor);
        ByHandleFileInformation info = Read(next);
        if (Volume(info) != expected.Dev || Index(info) != expected.Ino || Birth(info) != expected.Birth)
          throw new MemberRefusal("replaced", "Ancestor directory identity changed: " + ancestor);
        current = next;
      }
      uint finalRead = kind == 1 ? FileListDirectory : FileReadData;
      SafeFileHandle handle = NtOpenRelative(current, parts[parts.Length - 1], DeleteAccess | finalRead | ReadAttributes | Synchronize, 0u, kind == 1);
      using (handle) {
        ByHandleFileInformation info = Read(handle);
        if ((info.FileAttributes & AttributeReparsePoint) != 0)
          throw new MemberRefusal("reparse", "Member is a reparse point: " + relative);
        bool directory = (info.FileAttributes & AttributeDirectory) != 0;
        if ((kind == 1) != directory)
          throw new MemberRefusal("replaced", "Member type changed: " + relative);
        if ((info.FileAttributes & AttributeReadOnly) != 0)
          throw new MemberRefusal("readonly", "Member is read-only: " + relative);
        if (kind == 0 && info.NumberOfLinks != 1)
          throw new MemberRefusal("hardlink", "Member has " + info.NumberOfLinks.ToString(CultureInfo.InvariantCulture) + " hardlinks: " + relative);
        if (Volume(info) != dev || Index(info) != ino || Birth(info) != birth)
          throw new MemberRefusal("replaced", "Member identity changed: " + relative);
        if (kind == 0) {
          if (Size(info) != size)
            throw new MemberRefusal("content-changed", "Member size changed: " + relative);
          if (Hash(handle) != hash)
            throw new MemberRefusal("content-changed", "Member content changed: " + relative);
        }
        AssertNoNamedStreams(handle, kind == 1, relative);
        ByHandleFileInformation final = Read(handle);
        if ((final.FileAttributes & AttributeReparsePoint) != 0)
          throw new MemberRefusal("reparse", "Member became a reparse point while held: " + relative);
        if (kind == 0 && final.NumberOfLinks != 1)
          throw new MemberRefusal("hardlink", "Member link count changed while held: " + relative);
        if (Volume(final) != dev || Index(final) != ino || Birth(final) != birth ||
            (kind == 0 && Size(final) != size))
          throw new MemberRefusal("content-changed", "Member changed while held: " + relative);
        AssertPlainAncestors(rootChain, chain, relative);
        FileDispositionInfoEx disposition = new FileDispositionInfoEx();
        disposition.Flags = DispositionDelete | DispositionPosix;
        if (!SetFileInformationByHandle(handle, DispositionInfoExClass, ref disposition, (uint)Marshal.SizeOf(typeof(FileDispositionInfoEx)))) {
          int code = Marshal.GetLastWin32Error();
          if (code == ErrorDirNotEmpty)
            throw new MemberRefusal("not-empty", "Directory is not empty: " + relative);
          throw new NativeFailure(code);
        }
        return Removed();
      }
    } finally {
      for (int i = chain.Count - 1; i >= 0; i--) chain[i].Dispose();
    }
  }

  static void AssertNoNamedStreams(SafeFileHandle handle, bool directory, string relative) {
    uint bufferSize = 65536;
    while (true) {
      IntPtr buffer = Marshal.AllocHGlobal((int)bufferSize);
      try {
        if (!GetFileInformationByHandleEx(handle, FileStreamInfoClass, buffer, bufferSize)) {
          int code = Marshal.GetLastWin32Error();
          if (code == ErrorHandleEof) {
            if (directory) return;
            throw new MemberRefusal("content-changed", "File stream information is unreadable: " + relative);
          }
          if (code == ErrorMoreData) {
            if (bufferSize >= MaxStreamInfoBytes)
              throw new MemberRefusal("content-changed", "File stream information exceeds the bounded query: " + relative);
            bufferSize *= 2;
            continue;
          }
          throw new MemberRefusal("content-changed", "File stream information is unreadable (" + code.ToString(CultureInfo.InvariantCulture) + "): " + relative);
        }
        int offset = 0;
        while (true) {
          if ((long)offset + 24 > bufferSize)
            throw new MemberRefusal("content-changed", "File stream information is malformed: " + relative);
          int next = Marshal.ReadInt32(buffer, offset);
          int nameLength = Marshal.ReadInt32(buffer, offset + 4);
          if (nameLength < 0 || (nameLength & 1) != 0 || (long)offset + 24 + nameLength > bufferSize)
            throw new MemberRefusal("content-changed", "File stream information is malformed: " + relative);
          string name = Marshal.PtrToStringUni(IntPtr.Add(buffer, offset + 24), nameLength / 2);
          if (name != "::$DATA")
            throw new MemberRefusal("named-stream", "Named data stream is not authorized (" + name + "): " + relative);
          if (next == 0) return;
          if (next < 24 + nameLength || (long)offset + next >= bufferSize)
            throw new MemberRefusal("content-changed", "File stream information is malformed: " + relative);
          offset += next;
        }
      } finally {
        Marshal.FreeHGlobal(buffer);
      }
    }
  }

  static void AssertPlainAncestors(List<SafeFileHandle> rootChain, List<SafeFileHandle> chain, string relative) {
    for (int i = 0; i < rootChain.Count; i++) {
      ByHandleFileInformation info = Read(rootChain[i]);
      if ((info.FileAttributes & AttributeReparsePoint) != 0)
        throw new MemberRefusal("reparse", "Root ancestor became a reparse point while held: " + relative);
    }
    for (int i = 0; i < chain.Count; i++) {
      ByHandleFileInformation info = Read(chain[i]);
      if ((info.FileAttributes & AttributeReparsePoint) != 0)
        throw new MemberRefusal("reparse", "Ancestor became a reparse point while held: " + relative);
    }
  }

  static bool IsNotFound(int status) {
    return status == StatusObjectNameNotFound || status == StatusObjectPathNotFound;
  }

  static string ReasonForNt(int status) {
    if (status == StatusAccessDenied) return "denied";
    if (status == StatusSharingViolation || status == StatusDeletePending) return "busy";
    if (status == StatusFileIsADirectory || status == StatusNotADirectory) return "replaced";
    if (status == StatusReparsePointEncountered) return "reparse";
    if (status == StatusNotSupported || status == StatusInvalidParameter) return "unsupported";
    if (status == StatusObjectNameInvalid || status == StatusObjectPathSyntaxBad) return "invalid-input";
    return ReasonFor(RtlNtStatusToDosError(status));
  }

  static ByHandleFileInformation Read(SafeFileHandle handle) {
    ByHandleFileInformation info;
    if (!GetFileInformationByHandle(handle, out info)) throw new NativeFailure(Marshal.GetLastWin32Error());
    return info;
  }

  static string Hash(SafeFileHandle handle) {
    byte[] buffer = new byte[65536];
    using (IncrementalHash sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256)) {
      while (true) {
        uint read;
        if (!ReadFile(handle, buffer, (uint)buffer.Length, out read, IntPtr.Zero))
          throw new NativeFailure(Marshal.GetLastWin32Error());
        if (read == 0) break;
        sha.AppendData(buffer, 0, (int)read);
      }
      byte[] digest = sha.GetHashAndReset();
      StringBuilder text = new StringBuilder(64);
      for (int i = 0; i < digest.Length; i++) text.Append(digest[i].ToString("x2", CultureInfo.InvariantCulture));
      return text.ToString();
    }
  }

  static string NormalizeRelative(string value) {
    if (String.IsNullOrEmpty(value)) throw new InvalidOperationException("invalid-input: Empty member path");
    if (value.IndexOf('\0') >= 0) throw new InvalidOperationException("invalid-input: NUL in member path");
    string path = value.Replace('/', '\\');
    if (path.StartsWith("\\", StringComparison.Ordinal) || (path.Length >= 2 && path[1] == ':'))
      throw new InvalidOperationException("invalid-input: Member path is not relative: " + value);
    string[] parts = path.Split('\\');
    for (int i = 0; i < parts.Length; i++) {
      string part = parts[i];
      if (part.Length == 0 || part == "." || part == "..")
        throw new InvalidOperationException("invalid-input: Member path is not canonical: " + value);
      if (part.IndexOf(':') >= 0)
        throw new InvalidOperationException("invalid-input: Member path has a stream or drive separator: " + value);
      char last = part[part.Length - 1];
      if (last == ' ' || last == '.')
        throw new InvalidOperationException("invalid-input: Member path segment ends in a dot or space: " + value);
      for (int j = 0; j < part.Length; j++)
        if (part[j] < 32) throw new InvalidOperationException("invalid-input: Member path has a control character: " + value);
      string stem = part;
      int dot = stem.IndexOf('.');
      if (dot >= 0) stem = stem.Substring(0, dot);
      string upper = stem.ToUpperInvariant();
      if (upper == "CON" || upper == "PRN" || upper == "AUX" || upper == "NUL" ||
          (upper.Length == 4 && (upper.StartsWith("COM") || upper.StartsWith("LPT")) && upper[3] >= '1' && upper[3] <= '9'))
        throw new InvalidOperationException("invalid-input: Member path is a reserved device name: " + value);
    }
    return String.Join("\\", parts);
  }

  static string ParentOf(string path) {
    int index = path.LastIndexOf('\\');
    return index < 0 ? String.Empty : path.Substring(0, index);
  }

  static ulong ParseDecimal(string value, string label) {
    ulong parsed;
    if (!UInt64.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out parsed) ||
        parsed.ToString(CultureInfo.InvariantCulture) != value)
      throw new InvalidOperationException("invalid-input: " + label + " is not canonical decimal");
    return parsed;
  }

  static bool IsLowerSha256(string value) {
    if (value == null || value.Length != 64) return false;
    for (int i = 0; i < value.Length; i++) {
      char c = value[i];
      if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
    }
    return true;
  }

  static ulong Volume(ByHandleFileInformation info) { return info.VolumeSerialNumber; }
  static ulong Index(ByHandleFileInformation info) { return ((ulong)info.FileIndexHigh << 32) | info.FileIndexLow; }
  static ulong Size(ByHandleFileInformation info) { return ((ulong)info.FileSizeHigh << 32) | info.FileSizeLow; }
  static ulong Birth(ByHandleFileInformation info) {
    ulong ticks = ((ulong)info.CreationTimeHigh << 32) | info.CreationTimeLow;
    if (ticks < FileTimeEpoch) throw new MemberRefusal("unsupported", "Member creation time precedes 1970");
    return (ticks - FileTimeEpoch) * 100UL;
  }

  static Outcome Removed() { Outcome o = new Outcome(); o.Status = "removed"; o.Reason = ""; o.Detail = ""; return o; }
  static Outcome Absent() { Outcome o = new Outcome(); o.Status = "absent"; o.Reason = ""; o.Detail = ""; return o; }
  static Outcome Refused(string reason, string detail) { Outcome o = new Outcome(); o.Status = "refused"; o.Reason = reason; o.Detail = detail; return o; }

  static string ReasonFor(int code) {
    if (code == ErrorAccessDenied) return "denied";
    if (code == ErrorSharingViolation) return "busy";
    if (code == ErrorDirNotEmpty) return "not-empty";
    if (code == ErrorInvalidFunction || code == ErrorNotSupported || code == ErrorInvalidParameter) return "unsupported";
    return "native-error";
  }

  static string Clean(string value) {
    if (value == null) return "";
    StringBuilder text = new StringBuilder(value.Length);
    for (int i = 0; i < value.Length; i++) {
      char c = value[i];
      text.Append(c == '\t' || c == '\r' || c == '\n' ? ' ' : c);
    }
    if (text.Length > 300) text.Length = 300;
    return text.ToString();
  }
}
'@
  $members = @($request.members)
  $paths = [string[]]@($members | ForEach-Object { [string]$_.relativePath })
  $kinds = [int[]]@($members | ForEach-Object { if ([string]$_.type -eq 'directory') { 1 } else { 0 } })
  $devs = [string[]]@($members | ForEach-Object { [string]$_.identity.dev })
  $inos = [string[]]@($members | ForEach-Object { [string]$_.identity.ino })
  $births = [string[]]@($members | ForEach-Object { [string]$_.identity.birthtimeNs })
  $sizes = [string[]]@($members | ForEach-Object { if ([string]$_.type -eq 'file') { [string]$_.size } else { '' } })
  $hashes = [string[]]@($members | ForEach-Object { if ([string]$_.type -eq 'file') { [string]$_.sha256 } else { '' } })
  $lines = [ManagedBackupExactRemove]::Remove([string]$request.root, [string]$request.rootIdentity.dev, [string]$request.rootIdentity.ino, [string]$request.rootIdentity.birthtimeNs, $paths, $kinds, $devs, $inos, $births, $sizes, $hashes)
  $outcomes = @()
  foreach ($line in $lines) {
    $parts = $line -split ([char]9), 4
    $index = [int]$parts[0]
    if ($index -lt 0 -or $index -ge $members.Count) { throw 'native-error: Native outcome index is out of range' }
    $member = $members[$index]
    $outcome = [ordered]@{ relativePath = [string]$member.relativePath; type = [string]$member.type; status = [string]$parts[1] }
    if ($parts[1] -eq 'absent') { $outcome.proven = $false }
    elseif ($parts[1] -eq 'refused') { $outcome.reason = [string]$parts[2]; $outcome.detail = [string]$parts[3] }
    $outcomes += $outcome
  }
  $response = [ordered]@{ format = 'mtg-tool-managed-remove-exact-v1'; outcomes = @($outcomes) }
  [Console]::Out.Write(($response | ConvertTo-Json -Compress -Depth 6))
} catch {
  $message = $_.Exception.Message
  if ($message.Length -gt 1000) { $message = $message.Substring(0, 1000) }
  [Console]::Error.WriteLine($message)
  exit 1
}`;

function parseOutcomes(value: unknown, members: NormalizedMember[]): ExactRemovalOutcome[] {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ExactRemovalError("native-error", "Exact-removal helper returned no readable response");
  const body = value as Record<string, unknown>;
  if (body.format !== exactRemovalFormat)
    throw new ExactRemovalError("native-error", "Exact-removal helper returned an unexpected response format");
  const list = Array.isArray(body.outcomes) ? body.outcomes : body.outcomes ? [body.outcomes] : [];
  if (list.length === 0 || list.length > members.length)
    throw new ExactRemovalError("native-error", "Exact-removal helper returned an impossible outcome count");
  const outcomes: ExactRemovalOutcome[] = [];
  let refused = false;
  for (const [index, value] of list.entries()) {
    const member = members[index];
    if (!member) throw new ExactRemovalError("native-error", "Exact-removal helper returned too many outcomes");
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new ExactRemovalError("native-error", "Exact-removal helper returned a non-object outcome");
    const record = value as Record<string, unknown>;
    if (record.relativePath !== member.relativePath || record.type !== member.type)
      throw new ExactRemovalError("native-error", "Exact-removal helper outcomes are out of order");
    if (refused) throw new ExactRemovalError("native-error", "Exact-removal helper continued after a refusal");
    if (record.status === "removed") {
      outcomes.push({ relativePath: member.relativePath, type: member.type, status: "removed" });
    } else if (record.status === "absent") {
      if (record.proven !== false)
        throw new ExactRemovalError("native-error", "Exact-removal helper claimed a proven absence");
      outcomes.push({ relativePath: member.relativePath, type: member.type, status: "absent", proven: false });
    } else if (record.status === "refused") {
      const reason = record.reason;
      if (typeof reason !== "string" || !refusalReasons.has(reason))
        throw new ExactRemovalError("native-error", "Exact-removal helper returned an unknown refusal");
      outcomes.push({
        relativePath: member.relativePath,
        type: member.type,
        status: "refused",
        reason: reason as ExactRemovalRefusalReason,
        detail: typeof record.detail === "string" ? record.detail : "",
      });
      refused = true;
    } else {
      throw new ExactRemovalError("native-error", "Exact-removal helper returned an unknown outcome");
    }
  }
  if (list.length < members.length && outcomes.at(-1)?.status !== "refused")
    throw new ExactRemovalError("native-error", "Exact-removal helper stopped without a refusal");
  return outcomes;
}

function runNative(request: ExactRemovalRequest): unknown {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) if (key.toLowerCase() === "psmodulepath") delete environment[key];
  const script = Buffer.from(loaderScript, "utf16le").toString("base64");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", script], {
    input: Buffer.from(JSON.stringify({ script: windowsScript, request }), "utf8").toString("base64"),
    env: environment,
    windowsHide: true,
    timeout: 300_000,
    encoding: "utf8",
    maxBuffer: childOutputLimit,
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    throw new ExactRemovalError(
      code === "ENOENT" ? "unsupported" : "native-error",
      `Exact managed-backup removal could not start: ${result.error.message}`,
    );
  }
  const detail = (result.stderr || result.stdout || "").trim();
  if (result.status !== 0) {
    const known = /(invalid-input|unsupported|root-changed|native-error):\s*([\s\S]*)$/u.exec(detail);
    if (known?.[1] && known[2] !== undefined) throw new ExactRemovalError(known[1] as ExactRemovalErrorCode, known[2]);
    throw new ExactRemovalError(
      "native-error",
      detail || `Exact managed-backup removal exited ${String(result.status)}`,
    );
  }
  const line = result.stdout.trim().split(/\r?\n/u).filter(Boolean).pop();
  if (!line) throw new ExactRemovalError("native-error", "Exact-removal helper returned no readable summary");
  try {
    return JSON.parse(line);
  } catch {
    throw new ExactRemovalError("native-error", "Exact-removal helper returned malformed JSON");
  }
}

class PosixRefusal extends Error {
  constructor(readonly reason: ExactRemovalRefusalReason, detail: string) {
    super(detail);
  }
}

function samePosixIdentity(info: BigIntStats, recorded: ExactRemovalIdentity): boolean {
  return String(info.dev) === recorded.dev && String(info.ino) === recorded.ino &&
    String(info.birthtimeNs) === recorded.birthtimeNs;
}

function changedIdentityDetail(path: string, info: BigIntStats, recorded: ExactRemovalIdentity): string {
  return `Identity changed: ${path} (birthtimeNs recorded ${recorded.birthtimeNs}, observed ${info.birthtimeNs})`;
}

function refusePosixLink(path: string, info: BigIntStats): void {
  if (info.isSymbolicLink()) throw new PosixRefusal("reparse", `Symbolic link: ${path}`);
}

function assertPosixFile(path: string, info: BigIntStats, member: NormalizedMember): void {
  refusePosixLink(path, info);
  if (!info.isFile()) throw new PosixRefusal("replaced", `Expected a regular file: ${path}`);
  if (!samePosixIdentity(info, member.identity))
    throw new PosixRefusal("replaced", changedIdentityDetail(path, info, member.identity));
  if (info.nlink !== 1n) throw new PosixRefusal("hardlink", `Expected one link: ${path}`);
  if (String(info.size) !== member.size) throw new PosixRefusal("content-changed", `Size changed: ${path}`);
}

const posixRefusalReasons = new Map<string, ExactRemovalRefusalReason>([
  ["EACCES", "denied"], ["EPERM", "denied"], ["EBUSY", "busy"], ["ELOOP", "reparse"],
  ["ENOTEMPTY", "not-empty"], ["EEXIST", "not-empty"],
]);

async function runPosix(root: string, rootIdentity: ExactRemovalIdentity, members: NormalizedMember[]) {
  const rootParents: string[] = [];
  for (let path = dirname(root); ; path = dirname(path)) {
    rootParents.unshift(path);
    if (dirname(path) === path) break;
  }
  const directories = new Map(members.filter(({ type }) => type === "directory")
    .map((member) => [member.relativePath, member.identity]));
  async function checkRoot(): Promise<void> {
    for (const path of rootParents) {
      const info = await lstat(path, { bigint: true });
      refusePosixLink(path, info);
      if (!info.isDirectory()) throw new PosixRefusal("replaced", `Expected a directory: ${path}`);
    }
    const info = await lstat(root, { bigint: true });
    refusePosixLink(root, info);
    if (!info.isDirectory() || !samePosixIdentity(info, rootIdentity))
      throw new PosixRefusal("replaced", changedIdentityDetail(root, info, rootIdentity));
  }
  async function checkParents(segments: string[]): Promise<void> {
    try {
      await checkRoot();
    } catch (error) {
      // As on Windows: a root that is gone (an unmounted drive) must never read as absent members.
      throw new ExactRemovalError("root-changed", error instanceof Error ? error.message : String(error));
    }
    for (let depth = 1; depth < segments.length; depth += 1) {
      const parts = segments.slice(0, depth);
      const path = join(root, ...parts);
      const recorded = directories.get(parts.join("\\"));
      // normalizeMembers requires an exact persisted directory for each ancestor.
      if (!recorded) invalid(`Missing persisted ancestor: ${path}`);
      const info = await lstat(path, { bigint: true });
      refusePosixLink(path, info);
      if (!info.isDirectory() || !samePosixIdentity(info, recorded))
        throw new PosixRefusal("replaced", changedIdentityDetail(path, info, recorded));
    }
  }

  const outcomes: ExactRemovalOutcome[] = [];
  for (const member of members) {
    const { relativePath, type } = member;
    const segments = relativePath.split("\\");
    const path = join(root, ...segments);
    try {
      await checkParents(segments);
      if (type === "directory") {
        const info = await lstat(path, { bigint: true });
        refusePosixLink(path, info);
        if (!info.isDirectory() || !samePosixIdentity(info, member.identity))
          throw new PosixRefusal("replaced", changedIdentityDetail(path, info, member.identity));
        await rmdir(path);
      } else {
        const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const before = await handle.stat({ bigint: true });
          assertPosixFile(path, before, member);
          const hash = createHash("sha256");
          for await (const bytes of handle.createReadStream({ autoClose: false })) hash.update(bytes);
          if (hash.digest("hex") !== member.sha256)
            throw new PosixRefusal("content-changed", `SHA-256 changed: ${path}`);
          await checkParents(segments);
          const final = await lstat(path, { bigint: true });
          assertPosixFile(path, final, member);
          // Both stats must match the persisted identity. The final stat also
          // detects changes to the held file during or after the hash pass.
          if (before.mtimeNs !== final.mtimeNs || before.ctimeNs !== final.ctimeNs)
            throw new PosixRefusal("content-changed", `File changed during verification: ${path}`);
          await unlink(path);
        } finally {
          await handle.close();
        }
      }
      outcomes.push({ relativePath, type, status: "removed" });
    } catch (error) {
      if (error instanceof ExactRemovalError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        outcomes.push({ relativePath, type, status: "absent", proven: false });
        continue;
      }
      const reason = error instanceof PosixRefusal ? error.reason : posixRefusalReasons.get(code ?? "") ?? "native-error";
      outcomes.push({ relativePath, type, status: "refused", reason, detail: error instanceof Error ? error.message : String(error) });
      break;
    }
  }
  return { format: exactRemovalFormat, outcomes };
}

/**
 * Remove exact persisted members beneath `root`. Every ancestor directory
 * beneath the root must be a persisted directory member. On Windows, traversal
 * opens each component relative to the already-held parent handle and never
 * re-resolves an already-held ancestor by absolute path, so a replaced name or
 * observed reparse refuses before a later lookup. A thrown global error may
 * follow partial removal; the caller must treat it as unknown progress.
 *
 * The named-stream check is a point-in-time observation of the exact held
 * target. Windows maintains sharing modes per stream, so a named stream created
 * after that check remains a residual race; no atomic stream exclusion is
 * claimed.
 *
 * Linux and macOS compare the captured dev, ino and birthtimeNs exactly, even
 * when birthtimeNs is zero or changes on the filesystem. Node has no unlink
 * relative to an open folder, so a swap between the last check and unlink is
 * still possible. Directory removal has the same check-to-rmdir gap.
 */
export async function removeExactManagedBackupMembers(request: ExactRemovalRequest): Promise<ExactRemovalResult> {
  if (process.platform !== "win32" && process.platform !== "linux" && process.platform !== "darwin")
    throw new ExactRemovalError("unsupported", "Exact managed-backup removal is supported on Windows, Linux and macOS");
  if (!request || typeof request !== "object" || Array.isArray(request))
    invalid("Exact-removal request must be an object");
  const root = normalizeRoot(request.root);
  const rootIdentity = assertIdentity(request.rootIdentity, "root");
  const members = normalizeMembers(request.members);
  if (process.platform !== "win32") {
    const response = await runPosix(root, rootIdentity, members);
    return { root, outcomes: parseOutcomes(response, members) };
  }
  const response = runNative({
    root,
    rootIdentity,
    members: members.map((member) => ({
      relativePath: member.relativePath,
      type: member.type,
      identity: member.identity,
      ...(member.type === "file" ? { size: member.size, sha256: member.sha256 } : {}),
    })),
  });
  return { root, outcomes: parseOutcomes(response, members) };
}
