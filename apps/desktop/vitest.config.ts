import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

/**
 * Desktop unit-test config. Aliases `electron` to a stub (see
 * `test/electron-stub.ts`) so modules that import `electron` can be collected by
 * vitest without the (absent) Electron binary throwing at import time. Most of the
 * stub is inert; its `Tray`, `Menu` and `nativeImage` also record what they are
 * given, which `tray.test.ts` reads. A real Electron runtime smoke test is a later
 * milestone.
 *
 * Tests live in src/. The build also compiles them into dist/, which vitest does not
 * skip by default, so discovery is limited to src/ to keep them from running twice.
 */
export default defineConfig({
  resolve: {
    alias: {
      electron: fileURLToPath(new URL("./test/electron-stub.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
