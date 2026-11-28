import { afterEach, describe, it, expect, vi } from "vitest";

import { ConnectionError } from "../errors.js";
import { CHECKIN_RESPONSES } from "../push/fixtures/checkin.js";
import { REGISTER3_ALWAYS_ERROR, REGISTRATION } from "../push/fixtures/register.js";
import type { HttpsRequest, HttpsRequestInit, HttpsResponse } from "../push/http.js";
import { createPushReceiverDriver, type AndroidFcmConfig } from "./pushReceiverDriver.js";
import type { RawPush } from "./pushReceiverDriver.js";

const config: AndroidFcmConfig = { ...REGISTRATION.config };

/** A fake upstream module: captures the Client's handler. */
function makeFakeModule() {
  let handler: ((stanza: unknown) => void) | undefined;
  const destroy = vi.fn();
  const connect = vi.fn(async () => {});

  class FakeClient {
    constructor(
      readonly androidId: string | number,
      readonly securityToken: string | number,
      readonly persistentIds: string[],
    ) {}
    on(event: string, cb: (stanza: unknown) => void): void {
      // Only the data handler drives the assertions; lifecycle ("connect"/
      // "disconnect") subscriptions are accepted and ignored.
      if (event === "ON_DATA_RECEIVED") handler = cb;
    }
    connect = connect;
    destroy = destroy;
  }

  const mod = { Client: FakeClient };

  return {
    load: () => mod as never,
    emit: (stanza: unknown) => handler?.(stanza),
    destroy,
    connect,
  };
}

/** A fake Google answering each registration call with the captured replies. */
function fakeGoogle(register3Reply: string = REGISTRATION.replies.register3) {
  const requests: HttpsRequestInit[] = [];
  const answer = (body: string | Uint8Array): HttpsResponse => ({
    status: 200,
    headers: {},
    body: typeof body === "string" ? new TextEncoder().encode(body) : body,
  });
  const httpsRequest: HttpsRequest = async (req) => {
    requests.push(req);
    if (req.url.endsWith("/installations")) return answer(REGISTRATION.replies.installation);
    if (req.url.endsWith("/checkin")) {
      return answer(Buffer.from(CHECKIN_RESPONSES[REGISTRATION.replies.checkin].hex, "hex"));
    }
    return answer(register3Reply);
  };
  return { httpsRequest, requests };
}

const fixedRandom = (): Uint8Array =>
  new Uint8Array(Buffer.from(REGISTRATION.fidRandomBytesHex, "hex"));

const neverLoad = (): never => {
  throw new Error("registration must not load push-receiver");
};

afterEach(() => {
  vi.useRealTimers();
});

describe("createPushReceiverDriver.register", () => {
  it("registers through fcm's own code, without loading push-receiver", async () => {
    const google = fakeGoogle();
    const driver = createPushReceiverDriver(neverLoad, undefined, {
      httpsRequest: google.httpsRequest,
      randomBytes: fixedRandom,
    });

    const raw = await driver.register(config);

    // Exactly the shape push-receiver's AndroidFCM.register returned.
    expect(raw).toEqual(REGISTRATION.result);
    expect(google.requests.map((r) => new URL(r.url).pathname)).toEqual([
      REGISTRATION.installation.path,
      REGISTRATION.checkin.path,
      REGISTRATION.register3.path,
    ]);
  });

  it("passes a typed registration failure through unchanged, register3 code included", async () => {
    vi.useFakeTimers();
    const google = fakeGoogle(REGISTER3_ALWAYS_ERROR.reply);
    const driver = createPushReceiverDriver(neverLoad, undefined, {
      httpsRequest: google.httpsRequest,
      randomBytes: fixedRandom,
    });

    const outcome = driver.register(config).catch((err: unknown) => err);
    await vi.runAllTimersAsync();
    const err = await outcome;

    expect(err).toBeInstanceOf(ConnectionError);
    expect(err).toMatchObject({ failure: "refused", code: "PHONE_REGISTRATION_ERROR" });
  });

  it("wraps any other failure in a ConnectionError", async () => {
    const google = fakeGoogle();
    const boom = new TypeError("boom");
    const driver = createPushReceiverDriver(neverLoad, undefined, {
      httpsRequest: google.httpsRequest,
      randomBytes: () => {
        throw boom;
      },
    });

    const err = await driver.register(config).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect(err).toMatchObject({ message: "FCM/GCM device registration failed", cause: boom });
  });
});

describe("createPushReceiverDriver.listen", () => {
  const creds = {
    fcm: { token: "fcm-token-1" },
    gcm: { androidId: "android-1", securityToken: "sec-1" },
  };

  it("folds a DataMessageStanza app_data list into a { data: { body } } envelope", async () => {
    const fake = makeFakeModule();
    const driver = createPushReceiverDriver(fake.load);
    const pushes: RawPush[] = [];

    await driver.listen(creds, [], (p) => pushes.push(p));

    fake.emit({
      persistentId: "p1",
      appData: [
        { key: "body", value: '{"type":"server"}' },
        { key: "from", value: "sender" },
      ],
    });

    expect(pushes).toEqual([
      {
        persistentId: "p1",
        notification: { data: { body: '{"type":"server"}', from: "sender" } },
      },
    ]);
  });

  it("logs raw push arrivals with the app_data key names but not their values", async () => {
    const fake = makeFakeModule();
    const log = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const driver = createPushReceiverDriver(fake.load, log);

    await driver.listen(creds, [], () => {});
    fake.emit({
      persistentId: "p1",
      appData: [
        { key: "body", value: '{"type":"server","playerToken":"SECRET"}' },
        { key: "from", value: "sender" },
      ],
    });

    expect(log.info).toHaveBeenCalledWith(
      { persistentId: "p1", appDataKeys: ["body", "from"] },
      "fcm: raw push received",
    );
    // The sensitive body value must never reach the log payload.
    const logged = JSON.stringify(log.info.mock.calls);
    expect(logged).not.toContain("SECRET");
  });

  it("suppresses replays of already-seen persistentIds", async () => {
    const fake = makeFakeModule();
    const driver = createPushReceiverDriver(fake.load);
    const pushes: RawPush[] = [];

    await driver.listen(creds, ["seen-1"], (p) => pushes.push(p));

    fake.emit({ persistentId: "seen-1", appData: [{ key: "body", value: "{}" }] });
    fake.emit({ persistentId: "fresh", appData: [{ key: "body", value: "{}" }] });
    fake.emit({ persistentId: "fresh", appData: [{ key: "body", value: "{}" }] });

    expect(pushes.map((p) => p.persistentId)).toEqual(["fresh"]);
  });

  it("destroy() tears down the underlying client", async () => {
    const fake = makeFakeModule();
    const driver = createPushReceiverDriver(fake.load);

    const conn = await driver.listen(creds, [], () => {});
    conn.destroy();

    expect(fake.destroy).toHaveBeenCalledTimes(1);
  });

  it("throws ConnectionError when the gcm blob lacks auth fields", async () => {
    const fake = makeFakeModule();
    const driver = createPushReceiverDriver(fake.load);

    await expect(driver.listen({ fcm: {}, gcm: {} }, [], () => {})).rejects.toMatchObject({
      message:
        "push-receiver credentials missing androidId/securityToken; cannot open the push connection",
    });
  });
});
