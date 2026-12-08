import * as path from "node:path";

import { describe, it, expect } from "vitest";

import {
  DATA_DIR_ENV,
  DATA_DIR_OVERRIDDEN_LOG,
  dataDirOverride,
  instanceName,
  invalidDataDirMessage,
  leaveStartOnLoginAlone,
  prepareDataDir,
  unusableDataDirMessage,
  type DataDirHost,
  type DataDirPathApi,
} from "./data-dir.js";

// Both path flavours are named explicitly, never the host's own, so the same
// cases hold on a Windows PC and on the Linux machine that runs CI.
const win = path.win32;
const posix = path.posix;

/** An environment holding `value` in the variable (absent when undefined). */
function envWith(value?: string): Record<string, string | undefined> {
  return value === undefined ? {} : { [DATA_DIR_ENV]: value };
}

/** The override for `value`, run from source unless `isPackaged` says otherwise. */
function overrideFor(value: string | undefined, pathApi: DataDirPathApi, isPackaged = false) {
  return dataDirOverride(envWith(value), isPackaged, pathApi);
}

describe("dataDirOverride", () => {
  it("is none when the variable is unset or empty", () => {
    expect(overrideFor(undefined, win)).toEqual({ kind: "none" });
    expect(overrideFor("", win)).toEqual({ kind: "none" });
    expect(overrideFor(undefined, posix)).toEqual({ kind: "none" });
    expect(overrideFor("", posix)).toEqual({ kind: "none" });
  });

  it("ignores the variable in the packaged app, whatever it holds", () => {
    for (const value of ["C:\\ConduitTest", "relative\\folder", "C:folder", "   ", "\\folder"]) {
      expect(overrideFor(value, win, true)).toEqual({ kind: "none" });
    }
    expect(overrideFor("/tmp/conduit-test", posix, true)).toEqual({ kind: "none" });
    expect(overrideFor("not/a/full/path", posix, true)).toEqual({ kind: "none" });
  });

  it("accepts a full Windows path with a drive", () => {
    expect(overrideFor("C:\\Users\\jane\\AppData\\Local\\ConduitTest", win)).toEqual({
      kind: "override",
      dir: "C:\\Users\\jane\\AppData\\Local\\ConduitTest",
    });
  });

  it("accepts a folder on a network share", () => {
    expect(overrideFor("\\\\nas\\share\\ConduitTest", win)).toEqual({
      kind: "override",
      dir: "\\\\nas\\share\\ConduitTest",
    });
  });

  it("accepts a full POSIX path", () => {
    expect(overrideFor("/tmp/conduit-test", posix)).toEqual({
      kind: "override",
      dir: "/tmp/conduit-test",
    });
  });

  it("normalises separators, parent steps and a trailing separator", () => {
    expect(overrideFor("C:/Temp/other/../ConduitTest/", win)).toEqual({
      kind: "override",
      dir: "C:\\Temp\\ConduitTest",
    });
    expect(overrideFor("/tmp/other/../conduit-test/", posix)).toEqual({
      kind: "override",
      dir: "/tmp/conduit-test",
    });
  });

  it("keeps a space inside the path", () => {
    expect(overrideFor("C:\\Users\\Jane Doe\\Conduit Test", win)).toEqual({
      kind: "override",
      dir: "C:\\Users\\Jane Doe\\Conduit Test",
    });
  });

  it("refuses a value of only spaces", () => {
    expect(overrideFor("   ", win)).toEqual({ kind: "invalid", value: "   ", reason: "blank" });
    expect(overrideFor(" \t", posix)).toEqual({ kind: "invalid", value: " \t", reason: "blank" });
  });

  it("refuses a relative path", () => {
    for (const value of ["ConduitTest", "data\\test", ".\\test", "..\\test"]) {
      expect(overrideFor(value, win)).toEqual({ kind: "invalid", value, reason: "notAbsolute" });
    }
    for (const value of ["conduit-test", "./test", "../test", "~/conduit-test"]) {
      expect(overrideFor(value, posix)).toEqual({ kind: "invalid", value, reason: "notAbsolute" });
    }
  });

  // `C:test` is the folder `test` under drive C's current folder, not `C:\test`.
  it("refuses a Windows path relative to a drive's current folder", () => {
    for (const value of ["C:test", "C:", "D:data\\test"]) {
      expect(overrideFor(value, win)).toEqual({ kind: "invalid", value, reason: "notAbsolute" });
    }
  });

  // `path.win32` calls these absolute, but they mean "on the current drive".
  it("refuses a rooted Windows path that names no drive", () => {
    for (const value of ["\\ConduitTest", "/ConduitTest", "\\"]) {
      expect(overrideFor(value, win)).toEqual({ kind: "invalid", value, reason: "noDrive" });
    }
  });

  it("does not trim: a leading space makes the value not a full path", () => {
    expect(overrideFor(" C:\\ConduitTest", win)).toEqual({
      kind: "invalid",
      value: " C:\\ConduitTest",
      reason: "notAbsolute",
    });
    expect(overrideFor(" /tmp/conduit-test", posix)).toEqual({
      kind: "invalid",
      value: " /tmp/conduit-test",
      reason: "notAbsolute",
    });
  });

  it("refuses a Windows path when the host's paths are POSIX", () => {
    expect(overrideFor("C:\\ConduitTest", posix)).toEqual({
      kind: "invalid",
      value: "C:\\ConduitTest",
      reason: "notAbsolute",
    });
  });

  it("reads only its own variable", () => {
    expect(dataDirOverride({ APPDATA: "C:\\Users\\jane\\AppData\\Roaming" }, false, win)).toEqual({
      kind: "none",
    });
  });
});

/** A host that records the calls made on it, in order. */
function fakeHost(overrides: Partial<DataDirHost> = {}) {
  const calls: string[] = [];
  const host: DataDirHost = {
    env: envWith("C:\\ConduitTest"),
    isPackaged: false,
    mkdir: (dir) => void calls.push(`mkdir ${dir}`),
    setUserData: (dir) => void calls.push(`setUserData ${dir}`),
    pathApi: win,
    ...overrides,
  };
  return { host, calls };
}

describe("prepareDataDir", () => {
  it("creates the folder before handing it to Electron", () => {
    const { host, calls } = fakeHost();

    expect(prepareDataDir(host)).toEqual({ kind: "overridden", dir: "C:\\ConduitTest" });
    expect(calls).toEqual(["mkdir C:\\ConduitTest", "setUserData C:\\ConduitTest"]);
  });

  it("hands on the normalised folder", () => {
    const { host, calls } = fakeHost({ env: envWith("C:/Temp/../ConduitTest/") });

    expect(prepareDataDir(host)).toEqual({ kind: "overridden", dir: "C:\\ConduitTest" });
    expect(calls).toEqual(["mkdir C:\\ConduitTest", "setUserData C:\\ConduitTest"]);
  });

  it("changes nothing when the variable is unset", () => {
    const { host, calls } = fakeHost({ env: envWith() });

    expect(prepareDataDir(host)).toEqual({ kind: "default" });
    expect(calls).toEqual([]);
  });

  it("changes nothing in the packaged app, even for a value it would refuse from source", () => {
    for (const value of ["C:\\ConduitTest", "not a path", "   "]) {
      const { host, calls } = fakeHost({ env: envWith(value), isPackaged: true });

      expect(prepareDataDir(host)).toEqual({ kind: "default" });
      expect(calls).toEqual([]);
    }
  });

  it("refuses an invalid value without touching any folder", () => {
    const { host, calls } = fakeHost({ env: envWith("C:test") });

    expect(prepareDataDir(host)).toEqual({
      kind: "refused",
      message: invalidDataDirMessage("C:test", "notAbsolute"),
    });
    expect(calls).toEqual([]);
  });

  it("refuses when the folder cannot be created, and never hands it to Electron", () => {
    const failure = new Error("EACCES: permission denied, mkdir 'C:\\ConduitTest'");
    const { host, calls } = fakeHost({
      mkdir: () => {
        throw failure;
      },
    });

    expect(prepareDataDir(host)).toEqual({
      kind: "refused",
      message: unusableDataDirMessage("C:\\ConduitTest", failure),
    });
    expect(calls).toEqual([]);
  });

  it("refuses when Electron will not take the folder", () => {
    const failure = new Error("Path must be absolute");
    const { host, calls } = fakeHost({
      setUserData: () => {
        throw failure;
      },
    });

    expect(prepareDataDir(host)).toEqual({
      kind: "refused",
      message: unusableDataDirMessage("C:\\ConduitTest", failure),
    });
    expect(calls).toEqual(["mkdir C:\\ConduitTest"]);
  });

  it("uses the host's own path rules when none are given", () => {
    const dir = path.resolve("conduit-test-data");
    const { host, calls } = fakeHost({ env: envWith(dir), pathApi: undefined });

    expect(prepareDataDir(host)).toEqual({ kind: "overridden", dir });
    expect(calls).toEqual([`mkdir ${dir}`, `setUserData ${dir}`]);
  });
});

describe("the error box copy", () => {
  const closing =
    "Conduit did not start. It never falls back to the normal data folder while " +
    "CONDUIT_DATA_DIR is set.";
  const fix =
    "Set it to a full folder path (on Windows, one that starts with a drive, such as " +
    "C:\\ConduitTest), or clear it to use the normal data folder.";

  it("names the value that is not a full path, and how to fix it", () => {
    expect(invalidDataDirMessage("data\\test", "notAbsolute")).toBe(
      `CONDUIT_DATA_DIR is set to "data\\test", which is not a full folder path.\n\n` +
        `${fix}\n\n${closing}`,
    );
  });

  it("says when the value names no drive", () => {
    expect(invalidDataDirMessage("\\test", "noDrive")).toBe(
      `CONDUIT_DATA_DIR is set to "\\test", which names no drive.\n\n${fix}\n\n${closing}`,
    );
  });

  it("says when the value is only spaces", () => {
    expect(invalidDataDirMessage("  ", "blank")).toBe(
      `CONDUIT_DATA_DIR is set, but holds only spaces.\n\n${fix}\n\n${closing}`,
    );
  });

  it("names the folder that could not be used, and why", () => {
    expect(
      unusableDataDirMessage("X:\\ConduitTest", new Error("ENOENT: no such file or directory")),
    ).toBe(
      `Conduit could not use the folder that CONDUIT_DATA_DIR names, "X:\\ConduitTest".\n\n` +
        `ENOENT: no such file or directory\n\n${closing}`,
    );
  });

  it("shows a failure that is not an Error as text", () => {
    expect(unusableDataDirMessage("X:\\ConduitTest", "refused")).toContain("\n\nrefused\n\n");
  });
});

describe("instanceName", () => {
  it("is the app's name on the normal data folder", () => {
    expect(instanceName(false)).toBe("Conduit");
  });

  it("marks a test instance, without its folder", () => {
    expect(instanceName(true)).toBe("Conduit (test)");
  });
});

describe("leaveStartOnLoginAlone", () => {
  it("only writes a log line, for either preference", () => {
    const lines: { obj: unknown; msg?: string }[] = [];
    const seam = leaveStartOnLoginAlone({ info: (obj, msg) => void lines.push({ obj, msg }) });

    seam(false);
    seam(true);

    const msg =
      "start-on-login: Windows entry left alone, the data folder is overridden by " +
      "CONDUIT_DATA_DIR";
    expect(lines).toEqual([
      { obj: { enabled: false }, msg },
      { obj: { enabled: true }, msg },
    ]);
  });
});

describe("DATA_DIR_OVERRIDDEN_LOG", () => {
  it("says the folder is overridden and start-on-login is left alone", () => {
    expect(DATA_DIR_OVERRIDDEN_LOG).toBe(
      "data folder overridden by CONDUIT_DATA_DIR (run from source): start-on-login is left alone",
    );
  });
});
