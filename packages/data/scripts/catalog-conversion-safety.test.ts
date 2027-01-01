import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { InsufficientConversionCapacityError } from "../src/conversion-capacity.js";
import {
  absoluteLocalConversionPath,
  capacityForConversion,
  guardWindowsDirectory,
  openPosixComponentDirectories,
  probeConversionCapacity,
  sealWindowsFile,
  sealWindowsOwnedOutputFile,
  unsealOwnedWindowsDirectory,
  unsealOwnedWindowsFile,
  windowsAclIdentity,
  windowsAclRuleLines,
  windowsAclRulePlan,
  windowsOwnerSidHelper,
} from "./catalog-conversion-safety.js";

const reserve = 256n * 1024n * 1024n;
let root: string | undefined;

afterEach(async () => {
  if (!root) return;
  const child = relative(resolve(tmpdir()), resolve(root));
  expect(child.startsWith("mtg-capacity-test-")).toBe(true);
  expect(child.includes(sep)).toBe(false);
  await rm(root, { recursive: true, force: true });
  root = undefined;
});

describe("windows ACL seal rule plan", () => {
  it("keeps every seal and guard rule for the object owner as well as the running identity", () => {
    for (const mode of ["seal", "seal-output", "guard-directory"] as const)
      for (const rule of windowsAclRulePlan(mode))
        expect(rule.identities).toEqual(["current", "owner"]);

    expect(windowsAclRulePlan("seal")).toEqual([
      { identities: ["current", "owner"], rights: "ReadAndExecute", type: "Allow" },
    ]);
    expect(windowsAclRulePlan("seal-output")).toEqual([
      { identities: ["current", "owner"], rights: "ReadAndExecute, Delete", type: "Allow" },
    ]);
    expect(windowsAclRulePlan("guard-directory")).toEqual([
      {
        identities: ["current", "owner"],
        rights: "Modify",
        type: "Allow",
        inheritance: "ContainerInherit,ObjectInherit",
        propagation: "None",
      },
      { identities: ["current", "owner"], rights: "DeleteSubdirectoriesAndFiles", type: "Deny" },
    ]);
  });

  it("renders the owner rules from the plan with Allow and the mode's rights", () => {
    const sealOwner = windowsAclRuleLines("seal", "owner");
    expect(sealOwner).toContain("$taskOwnerSid");
    expect(sealOwner).toContain("'ReadAndExecute'");
    expect(sealOwner).toContain("'Allow'");
    expect(sealOwner).not.toContain("Delete");

    const outputOwner = windowsAclRuleLines("seal-output", "owner");
    expect(outputOwner).toContain("$taskOwnerSid");
    expect(outputOwner).toContain("'ReadAndExecute, Delete'");
    expect(outputOwner).toContain("'Allow'");

    const guardOwner = windowsAclRuleLines("guard-directory", "owner");
    expect(guardOwner).toContain("$taskOwnerSid,'Modify','ContainerInherit,ObjectInherit','None','Allow'");
    expect(guardOwner).toContain("$taskOwnerSid,'DeleteSubdirectoriesAndFiles','Deny'");

    expect(windowsAclRuleLines("seal", "current")).toContain("$taskSid");
    expect(windowsAclRuleLines("seal", "current")).not.toContain("$taskOwnerSid");
  });

  it("classifies the owner through a user account before granting anything", () => {
    expect(windowsOwnerSidHelper).toContain("UserPrincipal");
    expect(windowsOwnerSidHelper).toContain("FindByIdentity");
  });
});

describe("production default seal callers", () => {
  it("pairs every production default seal with a guarded parent directory", async () => {
    const scripts = dirname(fileURLToPath(import.meta.url));
    const producers: string[] = [];
    for (const entry of await readdir(scripts, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
      if (entry.name === "catalog-conversion-safety.ts") continue;
      if (/\bsealWindowsFile\(/u.test(await readFile(join(scripts, entry.name), "utf8"))) producers.push(entry.name);
    }
    // A new producer must be added here only after its seal is paired with a guard.
    expect(producers.sort()).toEqual([
      "catalog-production-bootstrap.ts",
      "catalog-production-conversion.ts",
    ]);
    for (const name of producers) {
      const source = await readFile(join(scripts, name), "utf8");
      // File-level check: the producer calls guardWindowsDirectory on the
      // components/destination directory that directly holds the sealed file.
      expect(source, `${name} must guard the directory that holds its default-sealed file`).toMatch(
        /\bguardWindowsDirectory\(/u,
      );
    }
  });
});

describe.skipIf(process.platform !== "win32")("sealed identity", () => {
  it("matches the permissions on disk when the parent folder has no auto-inherited flag", async () => {
    root = await mkdtemp(join(tmpdir(), "mtg-capacity-test-"));
    // Only the old SetFileSecurityW call can save a DACL without that flag.
    const script = `$t=Add-Type -PassThru -Namespace Mtg -Name Acl -MemberDefinition '[DllImport("advapi32.dll",CharSet=CharSet.Unicode)] public static extern bool SetFileSecurityW(string p,int i,byte[] d);';
      $d=New-Object Security.AccessControl.RawSecurityDescriptor 'D:(A;OICI;FA;;;WD)'; $b=New-Object byte[] $d.BinaryLength; $d.GetBinaryForm($b,0);
      if(-not $t::SetFileSecurityW($env:MTG_ACL_ROOT,4,$b)){exit 1}`;
    const environment: NodeJS.ProcessEnv = { ...process.env, MTG_ACL_ROOT: root };
    for (const key of Object.keys(environment)) if (key.toLowerCase() === "psmodulepath") delete environment[key];
    const prepared = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: environment,
      windowsHide: true,
      encoding: "utf8",
    });
    expect(prepared.status, prepared.stderr).toBe(0);
    const directory = join(root, "components");
    const component = join(directory, "component");
    const output = join(directory, "output");
    await mkdir(directory);
    await writeFile(component, "authored");
    await writeFile(output, "authored");
    expect(windowsAclIdentity(directory)).not.toContain("AI(");
    try {
      expect((await sealWindowsFile(component)).sddl).toBe(windowsAclIdentity(component));
      expect((await sealWindowsOwnedOutputFile(output)).sddl).toBe(windowsAclIdentity(output));
      expect(await guardWindowsDirectory(directory)).toBe(windowsAclIdentity(directory));
    } finally {
      for (const path of [component, output]) unsealOwnedWindowsFile(path);
      unsealOwnedWindowsDirectory(directory);
    }
  });
});

describe.skipIf(process.platform === "win32")("guarded card data folders", () => {
  it("accept a card update after a start while the card file stays read-only", async () => {
    root = await mkdtemp(join(tmpdir(), "mtg-capacity-test-"));
    const components = join(root, "components");
    const version = join(components, "version");
    const file = join(version, "catalog.sqlite");
    await mkdir(version, { recursive: true });
    await writeFile(file, "authored");
    await sealWindowsFile(file);
    await guardWindowsDirectory(version);
    await guardWindowsDirectory(components);
    expect(windowsAclIdentity(components)).toBe("posix:0500");
    await openPosixComponentDirectories(components);
    expect([components, version].map(windowsAclIdentity)).toEqual(["posix:0700", "posix:0700"]);
    await mkdir(join(components, "refresh"));
    await writeFile(`${file}.verified.json`, "{}");
    expect(windowsAclIdentity(file)).toBe("posix:0400");
  });
});

describe.skipIf(process.platform !== "win32")("native conversion capacity probe", () => {
  it("measures an authored destination, preserves the legacy success shape and refuses impossibly large input", async () => {
    root = await mkdtemp(join(tmpdir(), "mtg-capacity-test-"));
    const destination = join(root, `${basename(root)}.bundle`);
    const measured = await probeConversionCapacity(destination, 0);
    expect(measured.estimate).toBe("8x-input-plus-256MiB-not-a-reservation");
    expect(measured.requiredAdditionalBytes).toBe(String(reserve));
    expect(BigInt(measured.availableBytes) >= BigInt(measured.requiredAdditionalBytes)).toBe(true);
    expect(measured.sufficient).toBe(true);

    const success = await capacityForConversion(destination, 0);
    expect(success).toMatchObject({
      requiredAdditionalBytes: measured.requiredAdditionalBytes,
      sourceBytes: 0,
      estimate: measured.estimate,
    });
    expect(BigInt(success.availableBytes)).toBeGreaterThanOrEqual(reserve);
    expect("sufficient" in success).toBe(false);

    const sourceBytes = 1_000_000_000_000;
    const required = BigInt(sourceBytes) * 8n + reserve;
    let failure: InsufficientConversionCapacityError | undefined;
    try {
      await capacityForConversion(destination, sourceBytes);
    } catch (error) {
      failure = error as InsufficientConversionCapacityError;
    }
    expect(failure?.name).toBe("InsufficientConversionCapacityError");
    expect(failure?.code).toBe("insufficient-conversion-capacity");
    expect(failure?.capacity.requiredAdditionalBytes).toBe(String(required));
    expect(failure?.capacity.sufficient).toBe(false);
    expect(failure?.message).toContain(String(required));
    expect(failure?.message).toContain(failure!.capacity.availableBytes);
  });

  it("rejects relative, UNC, device and alternate-stream paths before resolve", () => {
    expect(() => absoluteLocalConversionPath("relative")).toThrow("absolute local drive");
    expect(() => absoluteLocalConversionPath("\\\\server\\share")).toThrow("local drive");
    expect(() => absoluteLocalConversionPath("\\\\.\\PhysicalDrive0")).toThrow("local drive");
    expect(() => absoluteLocalConversionPath("C:\\folder\\name:stream")).toThrow("Unsafe");
    expect(() => absoluteLocalConversionPath("C:\\folder\\CON")).toThrow("Unsafe");
    expect(() => absoluteLocalConversionPath("C:\\folder\\..\\other")).toThrow("Unsafe");
    expect(() => absoluteLocalConversionPath("C:\\folder\\name. ")).toThrow("Unsafe");
  });
});
