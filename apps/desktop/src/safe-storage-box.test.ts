import { afterEach, describe, it, expect, vi } from "vitest";
// The test alias points this at test/electron-stub.ts.
import { safeStorage } from "electron";

import { SafeStorageSecretBox } from "./safe-storage-box.js";

describe("SafeStorageSecretBox", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("decrypts through decryptStringAsync and passes on whether to encrypt again", async () => {
    const decrypt = vi
      .spyOn(safeStorage, "decryptStringAsync")
      .mockResolvedValue({ result: "secret text", shouldReEncrypt: true });
    const cipher = Buffer.from("cipher");

    expect(await new SafeStorageSecretBox().decrypt(cipher)).toEqual({
      plaintext: "secret text",
      shouldReEncrypt: true,
    });
    expect(decrypt).toHaveBeenCalledWith(cipher);
  });

  it("encrypts through encryptStringAsync", async () => {
    const encrypt = vi
      .spyOn(safeStorage, "encryptStringAsync")
      .mockResolvedValue(Buffer.from("encrypted"));

    expect(await new SafeStorageSecretBox().encrypt("plain")).toEqual(Buffer.from("encrypted"));
    expect(encrypt).toHaveBeenCalledWith("plain");
  });

  it("asks isAsyncEncryptionAvailable whether encryption is available", async () => {
    const available = vi.spyOn(safeStorage, "isAsyncEncryptionAvailable").mockResolvedValue(true);

    expect(await new SafeStorageSecretBox().isAvailable()).toBe(true);
    expect(available).toHaveBeenCalledOnce();
  });
});
