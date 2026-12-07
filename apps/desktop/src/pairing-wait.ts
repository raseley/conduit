/**
 * The wizard's pair step: wait for the first server pairing through bot-core
 * and turn what happens into wizard events. Electron-free, so it unit-tests
 * with a fake bot-core; `main.ts` owns one and applies its events.
 */

import type { PairedServer, PushHealth } from "@conduit/bot-core";

import type { WizardEvent } from "./wizard-machine.js";

/** The part of bot-core a pairing wait uses. */
export interface PairingWaitCore {
  getPushHealth(): PushHealth;
  beginPairing(): Promise<{ paired: boolean }>;
  on(
    event: "serverPaired",
    listener: (server: PairedServer, info: { repaired: boolean }) => void,
  ): unknown;
  on(event: "pushHealthChanged", listener: (health: PushHealth) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
}

/** The logger a pairing wait reports through (the host's). */
export interface PairingWaitLog {
  info?(obj: unknown, msg?: string): void;
  warn?(obj: unknown, msg?: string): void;
}

/** One wait's listeners, so only that wait can detach them. */
interface Wait {
  /** bot-core's `beginPairing` has not settled yet. */
  inFlight: boolean;
  detach(): void;
}

/**
 * The pair step's wait. {@link arm} starts one (a no-op while one is in
 * flight); {@link cancel} ends it, for a reset. Each wait answers only for
 * itself: a wait a reset ended that settles later (its timeout, say, during a
 * newer wait) changes nothing.
 *
 * A wait that times out keeps listening for the pairing: Rust often takes
 * minutes to start and join, and bot-core still saves a pairing that arrives
 * after the timeout, so the wizard moves on when it does rather than sit on
 * "No pairing request arrived" with a server already paired.
 */
export class PairingWait {
  private current: Wait | undefined;

  constructor(
    private readonly core: PairingWaitCore,
    private readonly apply: (event: WizardEvent) => void,
    private readonly log: PairingWaitLog = {},
  ) {}

  /** Whether a wait is in flight (bot-core's wait has not settled). */
  get armed(): boolean {
    return this.current?.inFlight ?? false;
  }

  /**
   * Wait for the first server pairing: through bot-core, which arms the push
   * listener if the runtime has not. Idempotent while a wait is in flight, so a
   * stray re-trigger never stacks listeners. The pairing listeners are attached
   * before the wait begins, so a pairing that arrives at once is not missed.
   */
  arm(): void {
    if (this.armed) return;
    // A wait that timed out is still listening for a late pairing: this one
    // takes over.
    this.cancel();

    const onPush = (health: PushHealth): void => {
      this.apply({ type: "pair.push", listening: health.level === "listening" });
    };
    // Any pairing finishes the step, a re-pair of a server already held
    // included: the wizard asks for a pairing, and one arrived.
    const onPaired = (server: PairedServer, { repaired }: { repaired: boolean }): void => {
      wait.detach();
      this.log.info?.({ serverId: server.id, repaired }, "wizard: server paired");
      this.apply({ type: "pair.received", serverName: server.name });
    };
    const wait: Wait = {
      inFlight: true,
      detach: () => {
        wait.inFlight = false;
        this.core.off("serverPaired", onPaired);
        this.core.off("pushHealthChanged", onPush);
        if (this.current === wait) this.current = undefined;
      },
    };
    this.current = wait;
    // The caption follows bot-core's push health: a pairing can only arrive
    // once Conduit is listening to Google's push service.
    this.apply({ type: "pair.start", listening: this.core.getPushHealth().level === "listening" });
    this.core.on("serverPaired", onPaired);
    this.core.on("pushHealthChanged", onPush);

    this.core.beginPairing().then(
      ({ paired }) => {
        // A pairing that arrived is shown by serverPaired, once bot-core has
        // saved the server.
        if (paired || this.current !== wait || !wait.inFlight) return;
        // Timed out: the caption stops following push, but a late pairing
        // still advances the wizard.
        wait.inFlight = false;
        this.core.off("pushHealthChanged", onPush);
        this.apply({ type: "pair.timeout" });
        this.log.info?.({}, "wizard: no pairing request arrived in time");
      },
      (err: unknown) => {
        if (this.current !== wait) return;
        wait.detach();
        // No stored credentials, or credentials the push service cannot use:
        // the Steam step registers new ones.
        this.apply({ type: "pair.rejected" });
        this.log.warn?.({ err }, "wizard: beginPairing failed; back to the Steam step");
      },
    );
  }

  /** End the wait, and any late-pairing listener a timed-out one left (a reset). */
  cancel(): void {
    this.current?.detach();
    this.current = undefined;
  }
}
