/**
 * Facepunch Companion API registration.
 *
 * POSTs the Expo push token + Steam auth token to `/api/push/register`. The API
 * returns a refreshed Steam auth token (~2-week life) — the same call serves
 * both first-time registration and {@link FcmService.refresh}. Injectable so
 * tests mock it; {@link createCompanionRegister} takes the `fetch` seam.
 */

import { COMPANION_PUSH_KIND, COMPANION_REGISTER_URL, STEAM_TOKEN_TTL_MS } from "../constants.js";
import { AuthError, ConnectionError } from "../errors.js";
import {
  isJsonObject,
  isTimeout,
  NET_REQUEST_TIMEOUT_MS,
  readJsonBody,
  resolveNetDeps,
  type NetDeps,
} from "./fetch.js";

/** Inputs to a Companion push-register call. */
export interface CompanionRegisterInput {
  /** Expo push token from the Expo exchange. */
  expoPushToken: string;
  /** Current Steam auth token captured from the Facepunch login / prior creds. */
  steamAuthToken: string;
  /** Stable device id (the FCM/GCM androidId, or any stable per-install id). */
  deviceId: string;
}

/** What the Companion API hands back: a refreshed token + its expiry. */
export interface CompanionRegisterResult {
  /** Refreshed Steam auth token. */
  steamAuthToken: string;
  /** ISO-8601 expiry (server-provided, else now + ~2 weeks). */
  steamTokenExpiresAt: string;
}

/** The single network seam for Companion registration. */
export type CompanionRegisterFn = (
  input: CompanionRegisterInput,
) => Promise<CompanionRegisterResult>;

/**
 * Build the Companion registration over `fetch`. Each request has a 15 s
 * deadline, reading the reply included; running out surfaces as a
 * {@link ConnectionError}.
 */
export function createCompanionRegister(deps: NetDeps = {}): CompanionRegisterFn {
  const net = resolveNetDeps(deps);
  return async ({ expoPushToken, steamAuthToken, deviceId }) => {
    const signal = net.timeoutSignal(NET_REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await net.fetch(COMPANION_REGISTER_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          AuthToken: steamAuthToken,
          DeviceId: deviceId,
          PushKind: COMPANION_PUSH_KIND,
          PushToken: expoPushToken,
        }),
        signal,
      });
    } catch (cause) {
      if (isTimeout(cause, signal)) {
        throw new ConnectionError(
          `Companion API registration got no response within ${NET_REQUEST_TIMEOUT_MS} ms`,
          { cause },
        );
      }
      throw new ConnectionError("Companion API registration request failed", {
        cause,
      });
    }

    if (res.status === 401 || res.status === 403) {
      throw new AuthError(`Companion API rejected the Steam auth token (HTTP ${res.status})`);
    }
    if (!res.ok) {
      throw new ConnectionError(`Companion API registration returned HTTP ${res.status}`);
    }

    const reply = await readJsonBody(res, signal, "Companion API registration");
    // The API sometimes just 200s with no body (or a non-object one): then the
    // existing token remains valid. It may echo a refreshed token in either of
    // two casings; one that is there but not a non-empty string is refused
    // rather than saved as the Steam token.
    const body = isJsonObject(reply) ? reply : {};
    const tokenRaw = body.AuthToken ?? body.authToken;
    let refreshed = steamAuthToken;
    if (tokenRaw !== undefined && tokenRaw !== null) {
      if (!isNonEmptyString(tokenRaw)) {
        throw new ConnectionError("Companion API registration reply held a malformed auth token");
      }
      refreshed = tokenRaw;
    }

    // Only a string is read as the expiry (`Date.parse` would coerce a number
    // and read it as a year); anything else falls back to now + ~2 weeks.
    const expiresRaw = body.ExpiresAt ?? body.expiresAt;
    const steamTokenExpiresAt =
      isNonEmptyString(expiresRaw) && !Number.isNaN(Date.parse(expiresRaw))
        ? new Date(expiresRaw).toISOString()
        : new Date(Date.now() + STEAM_TOKEN_TTL_MS).toISOString();

    return { steamAuthToken: refreshed, steamTokenExpiresAt };
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** Default implementation over Node's global `fetch`. */
export const registerWithCompanionApi: CompanionRegisterFn = createCompanionRegister();
