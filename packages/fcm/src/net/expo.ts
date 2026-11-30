/**
 * Expo push-token exchange.
 *
 * Trades the raw FCM device token for an `ExponentPushToken[…]`, which is what
 * the Companion API expects. Exposed as an injectable function so tests mock it
 * without real network; {@link createExpoExchange} takes the `fetch` seam.
 */

import { EXPO_APP_ID, EXPO_EXPERIENCE_ID, EXPO_PUSH_TOKEN_URL } from "../constants.js";
import { ConnectionError } from "../errors.js";
import {
  isJsonObject,
  isTimeout,
  NET_REQUEST_TIMEOUT_MS,
  readJsonBody,
  resolveNetDeps,
  type NetDeps,
} from "./fetch.js";

/** The single network seam for the Expo exchange; default uses global fetch. */
export type ExpoExchangeFn = (deviceToken: string) => Promise<string>;

/**
 * Build the Expo exchange over `fetch`. Each request has a 15 s deadline,
 * reading the reply included; running out surfaces as a {@link ConnectionError}.
 */
export function createExpoExchange(deps: NetDeps = {}): ExpoExchangeFn {
  const net = resolveNetDeps(deps);
  return async (deviceToken) => {
    const signal = net.timeoutSignal(NET_REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await net.fetch(EXPO_PUSH_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: crypto.randomUUID(),
          experienceId: EXPO_EXPERIENCE_ID,
          appId: EXPO_APP_ID,
          deviceToken,
          type: "fcm",
          development: false,
        }),
        signal,
      });
    } catch (cause) {
      if (isTimeout(cause, signal)) {
        throw new ConnectionError(
          `Expo push-token exchange got no response within ${NET_REQUEST_TIMEOUT_MS} ms`,
          { cause },
        );
      }
      throw new ConnectionError("Expo push-token exchange request failed", {
        cause,
      });
    }

    if (!res.ok) {
      throw new ConnectionError(`Expo push-token exchange returned HTTP ${res.status}`);
    }

    const body = await readJsonBody(res, signal, "Expo push-token exchange");
    const data = isJsonObject(body) ? body.data : undefined;
    const token = isJsonObject(data) ? data.expoPushToken : undefined;
    if (typeof token !== "string" || token === "") {
      throw new ConnectionError("Expo push-token exchange response missing expoPushToken");
    }
    return token;
  };
}

/** Default implementation over Node's global `fetch`. */
export const exchangeExpoPushToken: ExpoExchangeFn = createExpoExchange();
