/**
 * {@link SafeStorageSecretBox} — the production {@link SecretBox} backed by
 * Electron `safeStorage` (DPAPI on Windows).
 *
 * This is the ONLY desktop module that calls `safeStorage`. It is thin glue: all
 * the store logic that uses it lives behind the electron-free {@link SecretBox}
 * seam (`secret-box.ts`) and is unit-tested with {@link FakeSecretBox}. We import
 * `safeStorage` from `electron`; that import typechecks against Electron's bundled
 * types without the binary, and is only ever evaluated inside the running app.
 *
 * It uses the async API (`isAsyncEncryptionAvailable`, `encryptStringAsync`,
 * `decryptStringAsync`): Electron 45 deprecated the synchronous methods. Data
 * the synchronous `encryptString` wrote decrypts with `decryptStringAsync`, so
 * an existing `credentials.bin` needs no migration. The async encryptor starts
 * on its first call after app ready, so the store must be built and loaded only
 * after `app.whenReady()`: `main.ts`'s `init()`, which builds it, runs after it.
 */

import { safeStorage } from "electron";

import type { DecryptedSecret, SecretBox } from "./secret-box.js";

/** Wraps Electron `safeStorage` (OS-backed; DPAPI on Windows) as a {@link SecretBox}. */
export class SafeStorageSecretBox implements SecretBox {
  isAvailable(): Promise<boolean> {
    return safeStorage.isAsyncEncryptionAvailable();
  }

  encrypt(plaintext: string): Promise<Buffer> {
    return safeStorage.encryptStringAsync(plaintext);
  }

  async decrypt(ciphertext: Buffer): Promise<DecryptedSecret> {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(ciphertext);
    return { plaintext: result, shouldReEncrypt };
  }
}
