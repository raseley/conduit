import { describe, expect, it } from "vitest";

import { COMPANION_REGISTER_URL, EXPO_PUSH_TOKEN_URL } from "../constants.js";
import { AuthError, ConnectionError } from "../errors.js";
import { createCompanionRegister } from "./companion.js";
import { createExpoExchange } from "./expo.js";
import { NET_REQUEST_TIMEOUT_MS, type FetchFn, type NetDeps } from "./fetch.js";

/**
 * A hand-driven deadline: `timeoutSignal` hands out a signal the test fires,
 * with the reason `AbortSignal.timeout` gives, and records the ms asked for.
 */
function fakeDeadline() {
  const asked: number[] = [];
  const controllers: AbortController[] = [];
  const timeoutSignal = (ms: number): AbortSignal => {
    asked.push(ms);
    const controller = new AbortController();
    controllers.push(controller);
    return controller.signal;
  };
  const fire = (): void => {
    for (const c of controllers) {
      c.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    }
  };
  return { asked, timeoutSignal, fire };
}

/** A fake fetch that records each call and never answers until its signal fires. */
function hangingFetch() {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetch: FetchFn = (input, init) => {
    calls.push({ url: String(input), init });
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  return { fetch, calls };
}

/** A fake fetch that answers at once with `response`. */
function answeringFetch(response: () => Response) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetch: FetchFn = async (input, init) => {
    calls.push({ url: String(input), init });
    return response();
  };
  return { fetch, calls };
}

/** A 200 whose body never finishes until the request's signal fires. */
function stalledBody(signal: AbortSignal): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"data":'));
      signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    },
  });
  return new Response(body, { status: 200 });
}

const companionInput = {
  expoPushToken: "ExponentPushToken[made-up]",
  steamAuthToken: "made-up-steam-token",
  deviceId: "1",
};

type Call = (deps: NetDeps) => Promise<unknown>;
const calls: [string, string, Call][] = [
  ["Expo exchange", EXPO_PUSH_TOKEN_URL, (deps) => createExpoExchange(deps)("device-token")],
  [
    "Companion registration",
    COMPANION_REGISTER_URL,
    (deps) => createCompanionRegister(deps)(companionInput),
  ],
];

describe.each(calls)("%s", (_name, url, call) => {
  it("uses the injected fetch with a 15 s deadline signal", async () => {
    const deadline = fakeDeadline();
    const hanging = hangingFetch();
    const pending = call({ fetch: hanging.fetch, timeoutSignal: deadline.timeoutSignal });
    await Promise.resolve();
    expect(deadline.asked).toEqual([NET_REQUEST_TIMEOUT_MS]);
    expect(NET_REQUEST_TIMEOUT_MS).toBe(15_000);
    expect(hanging.calls).toHaveLength(1);
    expect(hanging.calls[0]!.url).toBe(url);
    expect(hanging.calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
    deadline.fire();
    await expect(pending).rejects.toBeInstanceOf(ConnectionError);
  });

  it("a timeout becomes a ConnectionError that says so", async () => {
    const deadline = fakeDeadline();
    const hanging = hangingFetch();
    const pending = call({ fetch: hanging.fetch, timeoutSignal: deadline.timeoutSignal });
    deadline.fire();
    const err = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as Error).message).toContain(`within ${NET_REQUEST_TIMEOUT_MS} ms`);
    expect((err as Error).cause).toMatchObject({ name: "TimeoutError" });
  });

  it("a reply whose body stalls past the deadline is a ConnectionError too", async () => {
    const deadline = fakeDeadline();
    let signal: AbortSignal | undefined;
    const fetch: FetchFn = async (_input, init) => {
      signal = init!.signal!;
      return stalledBody(signal);
    };
    const pending = call({ fetch, timeoutSignal: deadline.timeoutSignal });
    await new Promise((resolve) => setImmediate(resolve));
    deadline.fire();
    const err = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as Error).message).toContain(`within ${NET_REQUEST_TIMEOUT_MS} ms`);
  });

  it("any other fetch failure is a ConnectionError", async () => {
    const fetch: FetchFn = async () => {
      throw new TypeError("fetch failed");
    };
    const err = await call({ fetch }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as Error).message).toMatch(/request failed$/);
  });
});

describe("createExpoExchange", () => {
  it("returns the Expo token from a good reply", async () => {
    const { fetch } = answeringFetch(() =>
      Response.json({ data: { expoPushToken: "ExponentPushToken[made-up]" } }),
    );
    await expect(createExpoExchange({ fetch })("device-token")).resolves.toBe(
      "ExponentPushToken[made-up]",
    );
  });
});

describe("createCompanionRegister", () => {
  it("returns the refreshed token from a good reply", async () => {
    const { fetch } = answeringFetch(() =>
      Response.json({ AuthToken: "made-up-fresh", ExpiresAt: "2026-12-01T00:00:00.000Z" }),
    );
    await expect(createCompanionRegister({ fetch })(companionInput)).resolves.toEqual({
      steamAuthToken: "made-up-fresh",
      steamTokenExpiresAt: "2026-12-01T00:00:00.000Z",
    });
  });

  it("still keeps the existing token on an empty 200", async () => {
    const { fetch } = answeringFetch(() => new Response("", { status: 200 }));
    const result = await createCompanionRegister({ fetch })(companionInput);
    expect(result.steamAuthToken).toBe(companionInput.steamAuthToken);
  });

  it("a 401 is still an AuthError", async () => {
    const { fetch } = answeringFetch(() => new Response("", { status: 401 }));
    await expect(createCompanionRegister({ fetch })(companionInput)).rejects.toBeInstanceOf(
      AuthError,
    );
  });
});
