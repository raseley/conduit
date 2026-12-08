/**
 * {@link SecretBox} — the encryption seam for credentials at rest (spec §11.6).
 *
 * The desktop app must encrypt {@link StoredCredentials} with Electron
 * `safeStorage` (DPAPI on Windows) and never write them in plaintext. But
 * `safeStorage` only exists at Electron runtime, which the unit tests cannot
 * load. So the {@link PersistentStateStore} depends on this tiny interface
 * instead of on `safeStorage` directly: the real glue (`SafeStorageSecretBox`,
 * in `safe-storage-box.ts`) wraps `safeStorage`; tests inject {@link FakeSecretBox}.
 *
 * Every method is async, as Electron's `safeStorage` is since its synchronous
 * methods were deprecated (Electron 45).
 *
 * This keeps the store (and its credential-encryption logic) fully unit-testable
 * without an Electron binary, while the production path still goes through DPAPI.
 */

/** What {@link SecretBox.decrypt} gives back. */
export interface DecryptedSecret {
  /** The decrypted UTF-8 text. */
  plaintext: string;
  /**
   * The box would encrypt this differently now (the key was rotated, or a new
   * key at a different security level is available): the store should write it
   * again. The old bytes still decrypt.
   */
  shouldReEncrypt: boolean;
}

/**
 * Symmetric, OS-backed encryption of small secret blobs. `encrypt` returns
 * opaque ciphertext bytes; `decrypt` reverses it. Implementations need not be
 * portable across machines (DPAPI is machine/user-bound by design).
 */
export interface SecretBox {
  /**
   * Whether encryption is available now (safeStorage can be unavailable).
   * Electron's async encryptor starts on the first call after app ready.
   */
  isAvailable(): Promise<boolean>;
  /** Encrypt UTF-8 plaintext to opaque ciphertext bytes. Rejects if encryption fails. */
  encrypt(plaintext: string): Promise<Buffer>;
  /**
   * Decrypt bytes from {@link encrypt} (or from the old synchronous
   * `safeStorage.encryptString`) back to UTF-8 plaintext. Rejects if it cannot.
   */
  decrypt(ciphertext: Buffer): Promise<DecryptedSecret>;
}

/**
 * A test/dev {@link SecretBox} that does NOT use the OS keystore. It applies a
 * reversible, NON-secure obfuscation (XOR + a tag) so that:
 *   - round-tripping works without Electron, and
 *   - the on-disk bytes provably differ from the plaintext (tests assert the raw
 *     token never appears in the file).
 *
 * It is explicitly NOT cryptographically secure and must never ship; production
 * uses {@link SafeStorageSecretBox}. The leading tag lets the store detect when
 * a file was written by the fake vs. the real box and refuse to mix them.
 *
 * Every method is async, as the real box's are. Tests flip {@link available}
 * and {@link reEncrypt} to play an unavailable store or a rotated key.
 */
export class FakeSecretBox implements SecretBox {
  static readonly TAG = "CONDUIT-FAKE-BOX\0";

  /** What {@link isAvailable} resolves to. */
  available = true;
  /** What {@link decrypt} reports as `shouldReEncrypt`. */
  reEncrypt = false;

  constructor(private readonly key: number = 0x5a) {}

  async isAvailable(): Promise<boolean> {
    return this.available;
  }

  async encrypt(plaintext: string): Promise<Buffer> {
    const body = Buffer.from(plaintext, "utf8");
    for (let i = 0; i < body.length; i++) {
      body[i] = body[i]! ^ this.key;
    }
    return Buffer.concat([Buffer.from(FakeSecretBox.TAG, "utf8"), body]);
  }

  async decrypt(ciphertext: Buffer): Promise<DecryptedSecret> {
    const tag = Buffer.from(FakeSecretBox.TAG, "utf8");
    const body = Buffer.from(ciphertext.subarray(tag.length));
    for (let i = 0; i < body.length; i++) {
      body[i] = body[i]! ^ this.key;
    }
    return { plaintext: body.toString("utf8"), shouldReEncrypt: this.reEncrypt };
  }
}
