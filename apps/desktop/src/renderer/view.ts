/**
 * What the renderer shows, decided from the snapshots the main process sends.
 *
 * Every caption, label and "is this shown" rule of the two windows (bootstrap
 * wizard, tray status) lives here as plain functions returning plain objects, so
 * the tests run without a DOM; `app.js` looks the elements up, wires their events
 * and applies the result. `tsc` emits this file to `dist/renderer/view.js`, next
 * to the copied `app.js`, which imports it as `./view.js`.
 *
 * Imports are type-only: the browser loads the emitted file as it is, and the
 * main process's modules are not there for it to fetch.
 */

import type { ConduitBridge, StatusSnapshot, SteamSlotAction } from "../ipc-contract.js";
import type { WizardServer, WizardSnapshot, WizardStep } from "../wizard-machine.js";

/** The "Copy diagnostics" buttons of both windows. */
export const COPY_DIAGNOSTICS_LABEL = { idle: "Copy diagnostics", copied: "Copied ✓" };

/* ── Wizard ──────────────────────────────────────────────────────────────── */

/** The invite step's local view toggles: what the user opened, not wizard state. */
export interface WizardToggles {
  /** The manual Server ID entry is open. */
  manualServer: boolean;
  /**
   * The bot was already in a server, but the user wants to invite it to another
   * one: show the instructions in place of what Conduit found.
   */
  inviteElsewhere: boolean;
}

/** A confirmation line: "<prefix><strong>name</strong><suffix>", after the server's icon if any. */
export interface ConfirmLine {
  prefix: string;
  name: string;
  suffix: string;
  iconUrl?: string;
}

/** A server button of the picker. */
export interface ServerChoiceView {
  id: string;
  label: string;
  iconUrl?: string;
}

/** A piece of a finish step's text. */
export interface TextPart {
  text: string;
  strong: boolean;
}

/** Everything the wizard shows for one snapshot. */
export interface WizardView {
  /** The step whose pane is shown; `message` belongs to it. */
  pane: WizardStep;
  /** The rail mark of each step. */
  rail: Record<WizardStep, "active" | "done" | undefined>;
  /** The invite link's target; undefined leaves the link as it is. */
  inviteUrl: string | undefined;
  /** The inline message, empty for none. */
  message: string;
  /** The message is a neutral note, not an error. */
  messageIsNotice: boolean;
  /** The bot the token belongs to. */
  botConfirm: ConfirmLine | undefined;
  /** The server Conduit will control. */
  serverConfirm: ConfirmLine | undefined;
  inviteTitle: string;
  showInviteInstructions: boolean;
  showInviteThen: boolean;
  /** The one server the bot was already in, to confirm with Continue. */
  foundServer: ConfirmLine | undefined;
  showInviteElsewhere: boolean;
  showPicker: boolean;
  pickerCaption: string;
  choices: ServerChoiceView[];
  showManualEntry: boolean;
  showManualToggle: boolean;
  manualToggleLabel: string;
  showCreateChannels: boolean;
  showRetryChannels: boolean;
  showDiagnostics: boolean;
  pairCaption: string;
  /** The finish step's copy; undefined until pairing has landed. */
  finish: { caption: string; steps: TextPart[][] } | undefined;
  primaryLabel: string;
  /** Work is in flight: the step's buttons are disabled and the spinner shows. */
  busy: boolean;
}

const PRIMARY_LABEL: Record<WizardStep, string> = {
  bot: "Check token ▸",
  intents: "I've enabled it ▸",
  invite: "I've invited the bot ▸",
  steam: "Connect Steam ▸",
  pair: "Retry pairing ▸",
  finish: "Done ▸",
};

/** The toggles to render `next` with: a new step, or a new offer, closes what was open. */
export function nextToggles(
  previous: WizardSnapshot | null,
  next: WizardSnapshot,
  toggles: WizardToggles,
): WizardToggles {
  const stepChanged = previous !== null && previous.current !== next.current;
  return {
    manualServer: toggles.manualServer && !stepChanged,
    inviteElsewhere: toggles.inviteElsewhere && !stepChanged && Boolean(next.alreadyInvited),
  };
}

/** Conduit couldn't create its channels: offer a retry or a way on without them. */
function channelFallback(s: WizardSnapshot): boolean {
  return s.current === "invite" && s.channels?.kind === "fallback";
}

/**
 * The invite step's layout when the bot was already in a server as it opened:
 * "found" (one server, confirmed with Continue) or "picker" (several).
 * Undefined otherwise, and the step shows the invite instructions.
 */
function offeredLayout(s: WizardSnapshot, toggles: WizardToggles): "found" | "picker" | undefined {
  if (
    s.current !== "invite" ||
    !s.alreadyInvited ||
    toggles.inviteElsewhere ||
    toggles.manualServer
  ) {
    return undefined;
  }
  return s.serverChoices?.length === 1 ? "found" : "picker";
}

function primaryLabel(s: WizardSnapshot, toggles: WizardToggles): string {
  const status = s.steps[s.current];
  if (s.current === "invite") {
    if (channelFallback(s)) return "Continue without them ▸";
    if (toggles.manualServer) return "Save & continue ▸";
    const offered = offeredLayout(s, toggles);
    if (offered === "found") return "Continue ▸";
    if (offered === "picker" || (s.serverChoices?.length && !s.alreadyInvited)) {
      return "Search again ▸";
    }
    if (status === "error") return "Try again ▸";
  }
  if (s.current === "intents" && status === "error") return "Check again ▸";
  if (s.current === "pair" && status === "error") return "Try again ▸";
  return PRIMARY_LABEL[s.current];
}

function railMark(status: WizardSnapshot["steps"][WizardStep]): "active" | "done" | undefined {
  if (status === "active" || status === "busy" || status === "error") return "active";
  return status === "done" ? "done" : undefined;
}

function confirmServer(prefix: string, server: WizardServer, suffix: string): ConfirmLine {
  return {
    prefix,
    name: server.name ?? `server ${server.id}`,
    suffix,
    iconUrl: server.iconUrl,
  };
}

/** Split `**bold**` spans out of `text`. */
function markedParts(text: string): TextPart[] {
  return text
    .split("**")
    .map((part, i) => ({ text: part, strong: i % 2 === 1 }))
    .filter((part) => part.text !== "");
}

/** What the wizard shows for `s`. */
export function wizardView(s: WizardSnapshot, toggles: WizardToggles): WizardView {
  const { manualServer } = toggles;
  const failed = s.steps[s.current] === "error";
  // Invite step: the server(s) the bot was already in, or the instructions;
  // then the picker + manual entry, or the channel fallback's choices.
  const fallback = channelFallback(s);
  const offered = offeredLayout(s, toggles);
  const [only] = s.serverChoices ?? [];
  // Inviting elsewhere sets the earlier offer aside: "I've invited the bot"
  // looks again and lists every server.
  const choices = s.alreadyInvited && !offered ? [] : (s.serverChoices ?? []);
  return {
    pane: s.current,
    rail: {
      bot: railMark(s.steps.bot),
      intents: railMark(s.steps.intents),
      invite: railMark(s.steps.invite),
      steam: railMark(s.steps.steam),
      pair: railMark(s.steps.pair),
      finish: railMark(s.steps.finish),
    },
    // Built from the Application ID the token check returned.
    inviteUrl: s.inviteUrl,
    // An error when the step failed, otherwise a neutral note.
    message: s.message ?? "",
    messageIsNotice: !failed,
    botConfirm: s.botName ? { prefix: "Connected to ", name: s.botName, suffix: " ✓" } : undefined,
    serverConfirm: s.server ? confirmServer("Controlling ", s.server, " ✓") : undefined,
    inviteTitle: offered ? "Choose the server to control" : "Invite the bot to your server",
    showInviteInstructions: !offered,
    showInviteThen: !offered && !fallback,
    foundServer:
      offered === "found" && only
        ? confirmServer("Conduit's bot is already in ", only, ".")
        : undefined,
    showInviteElsewhere: Boolean(offered),
    showPicker: choices.length > 0 && !manualServer && !fallback && offered !== "found",
    pickerCaption:
      offered === "picker"
        ? "Conduit's bot is already in more than one server. Pick the one to control:"
        : "The bot is in more than one server. Pick the one to control:",
    choices: choices.map(({ id, name, iconUrl }) => ({ id, label: name ?? id, iconUrl })),
    showManualEntry: manualServer && !fallback,
    showManualToggle: !fallback && !offered,
    manualToggleLabel: manualServer
      ? "Find my server automatically instead"
      : "Enter the Server ID manually instead",
    showCreateChannels: !fallback,
    showRetryChannels: fallback,
    // Steam step: offer diagnostics when retrying won't help.
    showDiagnostics: s.current === "steam" && failed && Boolean(s.offerDiagnostics),
    // Derived in the main process (wizard-machine.ts pairCaption) from the push
    // health, so it says "Listening" only once a pairing can actually arrive.
    pairCaption: s.pairCaption,
    // Which steps remain depends on whether Conduit made its channels.
    finish: s.finish && {
      caption: s.finish.caption,
      steps: s.finish.steps.map(markedParts),
    },
    primaryLabel: primaryLabel(s, toggles),
    busy: s.steps[s.current] === "busy",
  };
}

/** What the user had entered as the primary button was clicked. */
export interface WizardInputs {
  token: string;
  serverId: string;
  createChannels: boolean;
}

/**
 * The primary button's click: it runs the current step's action and resolves to
 * the snapshot to render, if the action returned one. Create it once per window,
 * since it remembers whether a finish is in flight.
 */
export function createPrimaryAction(
  api: ConduitBridge,
): (
  s: WizardSnapshot,
  toggles: WizardToggles,
  inputs: WizardInputs,
) => Promise<WizardSnapshot | undefined> {
  // Set while a finish is in flight. The busy state that disables Done takes a
  // round trip through the main process to arrive, so a fast double click is
  // stopped here first.
  let finishing = false;

  return async (s, toggles, { token, serverId, createChannels }) => {
    switch (s.current) {
      // For the validate-and-store steps the error (if any) arrives via the
      // wizard-state push, so we don't need to act on the returned result here.
      case "bot":
        await api.submitDiscordToken(token);
        return undefined;
      case "intents":
        return api.checkIntents();
      case "invite": {
        if (channelFallback(s)) return api.setupChannels(false);
        const [only] = s.serverChoices ?? [];
        if (offeredLayout(s, toggles) === "found" && only) {
          await api.selectServer(only.id, createChannels);
          return undefined;
        }
        if (toggles.manualServer) {
          await api.submitServerId(serverId, createChannels);
          return undefined;
        }
        return api.detectServer(createChannels);
      }
      case "steam":
        return api.connectSteam();
      case "pair":
        // Pairing is armed automatically; this button re-arms after an error
        // (Try again, after no pairing arrived in time).
        await api.beginPairing();
        return undefined;
      case "finish":
        if (finishing) return undefined;
        finishing = true;
        try {
          await api.finishWizard();
        } finally {
          finishing = false;
        }
        return undefined;
    }
  };
}

/* ── Tray status window ────────────────────────────────────────────────────── */

const SIGN_IN_LABEL = "Sign in with Steam again";
const RETRY_LABEL = "Retry push notifications now";

/** The sign-in button as it is in the window now. */
export interface SignInButton {
  label: string;
  /** A run started from it is in flight. */
  running: boolean;
  /** The progress or outcome line under it, empty before the first run. */
  outcome: string;
}

/** Everything the status window shows for one snapshot. */
export interface StatusView {
  overall: StatusSnapshot["overall"];
  overallCaption: string;
  tokenCaption: string;
  signInLabel: string;
  showSignIn: boolean;
  /** What a rejected push registration affects; undefined while it is not rejected. */
  pushImpact: string | undefined;
  /** The box around the button, the push text and the outcome line. */
  showRenewal: boolean;
  rows: { level: StatusSnapshot["overall"]; label: string; caption: string }[];
  /** Shown in place of the rows when there are none. */
  emptyText: string | undefined;
}

/** What the status window shows for `snap`, given the sign-in button's own state. */
export function statusView(snap: StatusSnapshot, button: SignInButton): StatusView {
  // The button shows only while a renewal is needed, or while Google rejects
  // the push registration (then it re-registers: "Retry push notifications now", or the
  // Steam sign-in when that is the fix). A Steam sign-in that is needed as
  // well comes first: the game servers need it, and "Retry push notifications now" stays in
  // the tray menu. Fixing it from the tray menu clears the need too, and must
  // take the button away. The outcome line of a run started here stays up
  // after the button has gone.
  const needed = Boolean(snap.steamSignInNeeded || snap.pushAction);
  const wanted =
    snap.pushAction === "retry" && !snap.steamSignInNeeded ? RETRY_LABEL : SIGN_IN_LABEL;
  return {
    overall: snap.overall,
    // Names the worst row, e.g. "Push notifications: can't reach Google".
    overallCaption: snap.overallCaption,
    tokenCaption: snap.tokenCaption,
    signInLabel: button.running ? button.label : wanted,
    showSignIn: needed,
    // While push is rejected, say plainly what is and isn't affected, so nobody
    // takes the red row for raid alarms being down (only their backup is).
    pushImpact: snap.pushAction
      ? "New pairings, death notices and the alarm backup are paused. Switches and alarms still work."
      : undefined,
    showRenewal: needed || button.outcome !== "",
    rows: snap.rows.map(({ level, label, caption }) => ({ level, label, caption })),
    emptyText: snap.rows.length ? undefined : "No servers paired yet — pair one in-game to begin.",
  };
}

/** What a click on the sign-in button runs, and the line shown meanwhile, by its label. */
export function signInRun(label: string): { action: SteamSlotAction; progress: string } {
  return label === RETRY_LABEL
    ? { action: "retry", progress: "Registering with Google again…" }
    : { action: "signIn", progress: "Waiting for Steam sign-in…" };
}
