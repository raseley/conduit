import { describe, it, expect } from "vitest";

import { FakeSecretBox } from "./secret-box.js";

describe("FakeSecretBox", () => {
  it("round-trips plaintext", async () => {
    const box = new FakeSecretBox();
    const secret = "STEAM_AUTH_TOKEN_SUPER_SECRET";
    const cipher = await box.encrypt(secret);
    expect(await box.decrypt(cipher)).toEqual({ plaintext: secret, shouldReEncrypt: false });
  });

  it("produces ciphertext that does not contain the plaintext", async () => {
    const box = new FakeSecretBox();
    const secret = "DISCORD_BOT_TOKEN_SECRET";
    const cipher = await box.encrypt(secret);
    expect(cipher.toString("utf8")).not.toContain(secret);
    expect(cipher.toString("latin1")).not.toContain(secret);
  });

  it("reports availability, and can be made unavailable", async () => {
    const box = new FakeSecretBox();
    expect(await box.isAvailable()).toBe(true);
    box.available = false;
    expect(await box.isAvailable()).toBe(false);
  });

  it("reports a rotated key when told to", async () => {
    const box = new FakeSecretBox();
    box.reEncrypt = true;
    const decrypted = await box.decrypt(await box.encrypt("x"));
    expect(decrypted).toEqual({ plaintext: "x", shouldReEncrypt: true });
  });
});
