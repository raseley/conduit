/**
 * What the wizard and the status window show, through the functions `app.js`
 * calls. Expected copy is spelled out here, never imported from `view.ts`, so a
 * changed caption fails. `app.js` itself needs a DOM and is not compiled, so one
 * suite reads it, and `index.html`, as text to check that the names they share
 * with each other and with `view.ts` still match, and the last one runs it on a
 * small stand-in for the page, to check that each decision reaches its element
 * and each click its call.
 */

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConduitBridge, StatusSnapshot } from "../ipc-contract.js";
import {
  initialWizardSnapshot,
  WIZARD_STEPS,
  type StepStatus,
  type WizardServer,
  type WizardSnapshot,
  type WizardStep,
} from "../wizard-machine.js";
import * as viewModule from "./view.js";
import {
  COPY_DIAGNOSTICS_LABEL,
  createPrimaryAction,
  nextToggles,
  signInRun,
  statusView,
  wizardView,
  type SignInButton,
  type WizardInputs,
  type WizardToggles,
} from "./view.js";

const ONE: WizardServer = { id: "111", name: "Rust Base", iconUrl: "https://cdn.example/1.png" };
const TWO: WizardServer = { id: "222", name: "Other" };

/** The wizard on `current`, with that step in `status` and every earlier one done. */
function makeWizard(
  current: WizardStep,
  status: StepStatus = "active",
  overrides: Partial<WizardSnapshot> = {},
): WizardSnapshot {
  const base = initialWizardSnapshot();
  const at = WIZARD_STEPS.indexOf(current);
  for (const [i, step] of WIZARD_STEPS.entries()) {
    base.steps[step] = i < at ? "done" : i === at ? status : "pending";
  }
  return { ...base, current, ...overrides };
}

function makeToggles(overrides: Partial<WizardToggles> = {}): WizardToggles {
  return { manualServer: false, inviteElsewhere: false, ...overrides };
}

const CLOSED = makeToggles();
const MANUAL = makeToggles({ manualServer: true });
const ELSEWHERE = makeToggles({ inviteElsewhere: true });
const FALLBACK = { channels: { kind: "fallback", reason: "failed" } } as const;

describe("wizard: the primary button", () => {
  const offeredOne = { alreadyInvited: true, serverChoices: [ONE] };
  const offeredTwo = { alreadyInvited: true, serverChoices: [ONE, TWO] };

  it.each<[string, WizardSnapshot, WizardToggles, string]>([
    ["bot", makeWizard("bot"), CLOSED, "Check token ▸"],
    ["bot, failed", makeWizard("bot", "error"), CLOSED, "Check token ▸"],
    ["intents", makeWizard("intents"), CLOSED, "I've enabled it ▸"],
    ["intents, failed", makeWizard("intents", "error"), CLOSED, "Check again ▸"],
    ["invite", makeWizard("invite"), CLOSED, "I've invited the bot ▸"],
    ["invite, failed", makeWizard("invite", "error"), CLOSED, "Try again ▸"],
    ["invite, manual entry", makeWizard("invite"), MANUAL, "Save & continue ▸"],
    ["invite, manual entry failed", makeWizard("invite", "error"), MANUAL, "Save & continue ▸"],
    ["invite, one offered", makeWizard("invite", "active", offeredOne), CLOSED, "Continue ▸"],
    [
      "invite, several offered",
      makeWizard("invite", "active", offeredTwo),
      CLOSED,
      "Search again ▸",
    ],
    [
      "invite, several found after inviting",
      makeWizard("invite", "active", { serverChoices: [ONE, TWO] }),
      CLOSED,
      "Search again ▸",
    ],
    [
      "invite, offer set aside",
      makeWizard("invite", "active", offeredOne),
      ELSEWHERE,
      "I've invited the bot ▸",
    ],
    [
      "invite, channels not created",
      makeWizard("invite", "active", FALLBACK),
      CLOSED,
      "Continue without them ▸",
    ],
    [
      "invite, channels not created after a manual entry",
      makeWizard("invite", "active", FALLBACK),
      MANUAL,
      "Continue without them ▸",
    ],
    ["steam", makeWizard("steam"), CLOSED, "Connect Steam ▸"],
    ["steam, failed", makeWizard("steam", "error"), CLOSED, "Connect Steam ▸"],
    ["pair", makeWizard("pair"), CLOSED, "Retry pairing ▸"],
    ["pair, failed", makeWizard("pair", "error"), CLOSED, "Try again ▸"],
    ["finish", makeWizard("finish"), CLOSED, "Done ▸"],
    // The manual entry belongs to the invite step alone.
    ["steam, manual entry left open", makeWizard("steam"), MANUAL, "Connect Steam ▸"],
  ])("%s", (_name, snapshot, toggles, label) => {
    expect(wizardView(snapshot, toggles).primaryLabel).toBe(label);
  });

  it("Done: ready, then busy while the app comes online, then ready after a failure", () => {
    const shown = (status: StepStatus) => {
      const { primaryLabel, busy } = wizardView(makeWizard("finish", status), CLOSED);
      return { primaryLabel, busy };
    };
    expect(shown("active")).toEqual({ primaryLabel: "Done ▸", busy: false });
    expect(shown("busy")).toEqual({ primaryLabel: "Done ▸", busy: true });
    expect(shown("error")).toEqual({ primaryLabel: "Done ▸", busy: false });
  });

  it("is busy only for the current step", () => {
    const s = makeWizard("invite");
    s.steps.bot = "busy";
    expect(wizardView(s, CLOSED).busy).toBe(false);
  });
});

/** A bridge that records its calls; each `finishWizard` waits for the test to settle it. */
function makeBridge() {
  const calls: unknown[][] = [];
  const finishes: { resolve: () => void; reject: (err: unknown) => void }[] = [];
  const next = makeWizard("steam");
  const record =
    <T>(name: string, result: T) =>
    (...args: unknown[]): Promise<T> => {
      calls.push([name, ...args]);
      return Promise.resolve(result);
    };
  const api = {
    submitDiscordToken: record("submitDiscordToken", { ok: true }),
    checkIntents: record("checkIntents", next),
    detectServer: record("detectServer", next),
    selectServer: record("selectServer", { ok: true }),
    submitServerId: record("submitServerId", { ok: true }),
    setupChannels: record("setupChannels", next),
    connectSteam: record("connectSteam", next),
    beginPairing: record("beginPairing", { paired: true }),
    finishWizard: () => {
      calls.push(["finishWizard"]);
      return new Promise<void>((resolve, reject) => finishes.push({ resolve, reject }));
    },
  } as unknown as ConduitBridge;
  return { api, calls, finishes, next };
}

describe("wizard: what a click on the primary button runs", () => {
  const INPUTS: WizardInputs = { token: "tok", serverId: "999", createChannels: true };

  it.each<[string, WizardSnapshot, WizardToggles, unknown[], "renders" | "waits for the push"]>([
    ["bot", makeWizard("bot"), CLOSED, ["submitDiscordToken", "tok"], "waits for the push"],
    ["intents", makeWizard("intents"), CLOSED, ["checkIntents"], "renders"],
    ["invite", makeWizard("invite"), CLOSED, ["detectServer", true], "renders"],
    [
      "invite, one offered",
      makeWizard("invite", "active", { alreadyInvited: true, serverChoices: [ONE] }),
      CLOSED,
      ["selectServer", "111", true],
      "waits for the push",
    ],
    [
      "invite, several offered",
      makeWizard("invite", "active", { alreadyInvited: true, serverChoices: [ONE, TWO] }),
      CLOSED,
      ["detectServer", true],
      "renders",
    ],
    [
      "invite, offer set aside",
      makeWizard("invite", "active", { alreadyInvited: true, serverChoices: [ONE] }),
      ELSEWHERE,
      ["detectServer", true],
      "renders",
    ],
    [
      "invite, manual entry",
      makeWizard("invite"),
      MANUAL,
      ["submitServerId", "999", true],
      "waits for the push",
    ],
    [
      "invite, channels not created after a manual entry",
      makeWizard("invite", "active", FALLBACK),
      MANUAL,
      ["setupChannels", false],
      "renders",
    ],
    ["steam", makeWizard("steam"), CLOSED, ["connectSteam"], "renders"],
    ["pair", makeWizard("pair", "error"), CLOSED, ["beginPairing"], "waits for the push"],
  ])("%s", async (_name, snapshot, toggles, call, then) => {
    const { api, calls, next } = makeBridge();
    const result = await createPrimaryAction(api)(snapshot, toggles, INPUTS);
    expect(calls).toEqual([call]);
    expect(result).toBe(then === "renders" ? next : undefined);
  });

  it("passes the unticked channels box on", async () => {
    const { api, calls } = makeBridge();
    const run = createPrimaryAction(api);
    const inputs = { ...INPUTS, createChannels: false };
    await run(makeWizard("invite"), CLOSED, inputs);
    await run(makeWizard("invite"), MANUAL, inputs);
    await run(
      makeWizard("invite", "active", { alreadyInvited: true, serverChoices: [ONE] }),
      CLOSED,
      inputs,
    );
    expect(calls).toEqual([
      ["detectServer", false],
      ["submitServerId", "999", false],
      ["selectServer", "111", false],
    ]);
  });

  it("Done: a second click while a finish is in flight does nothing; a later one works", async () => {
    const { api, calls, finishes } = makeBridge();
    const run = createPrimaryAction(api);
    // The same snapshot for both clicks: the busy one has not arrived yet.
    const finish = makeWizard("finish");
    const first = run(finish, CLOSED, INPUTS);
    void run(finish, CLOSED, INPUTS);
    expect(calls).toEqual([["finishWizard"]]);
    finishes[0]!.resolve();
    await first;
    void run(finish, CLOSED, INPUTS);
    expect(calls).toEqual([["finishWizard"], ["finishWizard"]]);
  });

  it("Done: works again after a finish that failed", async () => {
    const { api, calls, finishes } = makeBridge();
    const run = createPrimaryAction(api);
    const finish = makeWizard("finish");
    const first = run(finish, CLOSED, INPUTS);
    finishes[0]!.reject(new TypeError("offline"));
    await expect(first).rejects.toThrow("offline");
    void run(finish, CLOSED, INPUTS);
    expect(calls).toHaveLength(2);
  });
});

describe("wizard: rail, pane and message", () => {
  it("marks finished steps done and the current one active", () => {
    const view = wizardView(makeWizard("invite"), CLOSED);
    expect(view.pane).toBe("invite");
    expect(view.rail).toEqual({
      bot: "done",
      intents: "done",
      invite: "active",
      steam: undefined,
      pair: undefined,
      finish: undefined,
    });
  });

  it.each<StepStatus>(["busy", "error"])("keeps a %s step marked active", (status) => {
    expect(wizardView(makeWizard("steam", status), CLOSED).rail.steam).toBe("active");
  });

  it("shows a failed step's message as an error, any other as a notice", () => {
    const failed = wizardView(makeWizard("steam", "error", { message: "Refused." }), CLOSED);
    expect(failed).toMatchObject({ message: "Refused.", messageIsNotice: false });
    const note = wizardView(makeWizard("steam", "active", { message: "Cancelled." }), CLOSED);
    expect(note).toMatchObject({ message: "Cancelled.", messageIsNotice: true });
    expect(wizardView(makeWizard("steam"), CLOSED).message).toBe("");
  });

  it("names the bot and the chosen server once known", () => {
    const before = wizardView(makeWizard("bot"), CLOSED);
    expect(before.botConfirm).toBeUndefined();
    expect(before.serverConfirm).toBeUndefined();
    const known = { botName: "MyBot", server: ONE };
    const after = wizardView(makeWizard("steam", "active", known), CLOSED);
    expect(after.botConfirm).toEqual({ prefix: "Connected to ", name: "MyBot", suffix: " ✓" });
    expect(after.serverConfirm).toEqual({
      prefix: "Controlling ",
      name: "Rust Base",
      suffix: " ✓",
      iconUrl: "https://cdn.example/1.png",
    });
  });

  it("names a server entered by ID by that ID", () => {
    const view = wizardView(makeWizard("steam", "active", { server: { id: "333" } }), CLOSED);
    expect(view.serverConfirm?.name).toBe("server 333");
  });
});

describe("wizard: the invite step", () => {
  /** Which of the pane's blocks show, and its changing copy. */
  function layout(overrides: Partial<WizardSnapshot>, toggles = CLOSED) {
    const v = wizardView(makeWizard("invite", "active", overrides), toggles);
    const blocks = {
      instructions: v.showInviteInstructions,
      then: v.showInviteThen,
      found: v.foundServer !== undefined,
      elsewhere: v.showInviteElsewhere,
      picker: v.showPicker,
      manualEntry: v.showManualEntry,
      manualToggle: v.showManualToggle,
      createChannels: v.showCreateChannels,
      retryChannels: v.showRetryChannels,
    };
    return {
      title: v.inviteTitle,
      shown: Object.entries(blocks).flatMap(([name, on]) => (on ? [name] : [])),
    };
  }

  const INSTRUCTIONS = {
    title: "Invite the bot to your server",
    shown: ["instructions", "then", "manualToggle", "createChannels"],
  };

  it("shows the instructions for a new bot, with its invite link", () => {
    expect(layout({})).toEqual(INSTRUCTIONS);
    const inviteUrl = "https://discord.com/oauth2/authorize?client_id=1";
    expect(wizardView(makeWizard("invite", "active", { inviteUrl }), CLOSED).inviteUrl).toBe(
      inviteUrl,
    );
  });

  it("offers the one server the bot is already in", () => {
    const offer = { alreadyInvited: true, serverChoices: [ONE] };
    expect(layout(offer)).toEqual({
      title: "Choose the server to control",
      shown: ["found", "elsewhere", "createChannels"],
    });
    expect(wizardView(makeWizard("invite", "active", offer), CLOSED).foundServer).toEqual({
      prefix: "Conduit's bot is already in ",
      name: "Rust Base",
      suffix: ".",
      iconUrl: "https://cdn.example/1.png",
    });
  });

  it("offers a picker when the bot is already in several", () => {
    const offer = { alreadyInvited: true, serverChoices: [ONE, { id: "333" }] };
    expect(layout(offer)).toEqual({
      title: "Choose the server to control",
      shown: ["elsewhere", "picker", "createChannels"],
    });
    const view = wizardView(makeWizard("invite", "active", offer), CLOSED);
    expect(view.pickerCaption).toBe(
      "Conduit's bot is already in more than one server. Pick the one to control:",
    );
    expect(view.choices).toEqual([
      { id: "111", label: "Rust Base", iconUrl: "https://cdn.example/1.png" },
      { id: "333", label: "333" },
    ]);
  });

  it("adds the picker to the instructions when several are found after inviting", () => {
    const found = { serverChoices: [ONE, TWO] };
    expect(layout(found)).toEqual({
      title: "Invite the bot to your server",
      shown: ["instructions", "then", "picker", "manualToggle", "createChannels"],
    });
    const view = wizardView(makeWizard("invite", "active", found), CLOSED);
    expect(view.pickerCaption).toBe("The bot is in more than one server. Pick the one to control:");
    expect(view.choices.map((c) => c.label)).toEqual(["Rust Base", "Other"]);
  });

  it("the manual Server ID entry replaces an offer or a picker", () => {
    const manual = {
      title: "Invite the bot to your server",
      shown: ["instructions", "then", "manualEntry", "manualToggle", "createChannels"],
    };
    expect(layout({}, MANUAL)).toEqual(manual);
    expect(layout({ serverChoices: [ONE, TWO] }, MANUAL)).toEqual(manual);
    expect(layout({ alreadyInvited: true, serverChoices: [ONE, TWO] }, MANUAL)).toEqual(manual);
  });

  it("the toggle link names the way back", () => {
    const label = (toggles: WizardToggles) =>
      wizardView(makeWizard("invite"), toggles).manualToggleLabel;
    expect(label(CLOSED)).toBe("Enter the Server ID manually instead");
    expect(label(MANUAL)).toBe("Find my server automatically instead");
  });

  it("a channel fallback leaves only the instructions and a retry", () => {
    const fallback = {
      title: "Invite the bot to your server",
      shown: ["instructions", "retryChannels"],
    };
    expect(layout(FALLBACK)).toEqual(fallback);
    expect(layout({ ...FALLBACK, serverChoices: [ONE, TWO] }, MANUAL)).toEqual(fallback);
  });

  it("inviting it elsewhere brings the instructions back and sets the offer aside", () => {
    const offer = { alreadyInvited: true, serverChoices: [ONE, TWO] };
    expect(layout(offer, ELSEWHERE)).toEqual(INSTRUCTIONS);
    expect(wizardView(makeWizard("invite", "active", offer), ELSEWHERE).choices).toEqual([]);
  });

  describe("the local toggles", () => {
    const OPEN = makeToggles({ manualServer: true, inviteElsewhere: true });
    const invite = makeWizard("invite", "active", { alreadyInvited: true, serverChoices: [ONE] });

    it("stay while the step and its offer do", () => {
      expect(nextToggles(invite, invite, OPEN)).toEqual(OPEN);
      expect(nextToggles(null, invite, OPEN)).toEqual(OPEN);
      expect(nextToggles(invite, invite, CLOSED)).toEqual(CLOSED);
    });

    it("close when the step changes", () => {
      expect(nextToggles(makeWizard("intents"), invite, OPEN)).toEqual(CLOSED);
      expect(nextToggles(invite, makeWizard("steam"), OPEN)).toEqual(CLOSED);
    });

    it("inviting elsewhere ends with the offer; the manual entry stays open", () => {
      expect(nextToggles(invite, makeWizard("invite", "busy"), OPEN)).toEqual(MANUAL);
    });
  });
});

describe("wizard: the steam, pair and finish steps", () => {
  it("offers diagnostics only for a Steam failure that retrying won't fix", () => {
    const shown = (step: WizardStep, status: StepStatus, offerDiagnostics?: boolean) =>
      wizardView(makeWizard(step, status, { offerDiagnostics }), CLOSED).showDiagnostics;
    expect(shown("steam", "error", true)).toBe(true);
    expect(shown("steam", "error")).toBe(false);
    expect(shown("steam", "active", true)).toBe(false);
    expect(shown("pair", "error", true)).toBe(false);
  });

  it("the diagnostics button says when it has copied", () => {
    expect(COPY_DIAGNOSTICS_LABEL).toEqual({ idle: "Copy diagnostics", copied: "Copied ✓" });
  });

  it("shows the pairing caption the main process derived", () => {
    const pairCaption = "Listening — pair in-game now…";
    expect(wizardView(makeWizard("pair", "busy", { pairCaption }), CLOSED).pairCaption).toBe(
      pairCaption,
    );
  });

  it("shows the finish copy with its bold parts, once there is one", () => {
    expect(wizardView(makeWizard("pair"), CLOSED).finish).toBeUndefined();
    const finish = { caption: "Almost done.", steps: ["Type **/conduit** there", "**Pick** it"] };
    expect(wizardView(makeWizard("finish", "active", { finish }), CLOSED).finish).toEqual({
      caption: "Almost done.",
      steps: [
        [
          { text: "Type ", strong: false },
          { text: "/conduit", strong: true },
          { text: " there", strong: false },
        ],
        [
          { text: "Pick", strong: true },
          { text: " it", strong: false },
        ],
      ],
    });
  });
});

function makeStatus(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    overall: "online",
    overallCaption: "all systems go",
    rows: [{ id: "discord", level: "online", label: "Discord", caption: "connected" }],
    tokenCaption: "Steam token renews in 9 days",
    ...overrides,
  };
}

function makeButton(overrides: Partial<SignInButton> = {}): SignInButton {
  return { label: "Sign in with Steam again", running: false, outcome: "", ...overrides };
}

describe("status window", () => {
  const PUSH_IMPACT =
    "New pairings, death notices and the alarm backup are paused. Switches and alarms still work.";

  it("shows the captions and one row per source", () => {
    const view = statusView(
      makeStatus({
        overall: "down",
        overallCaption: "Push notifications: can't reach Google",
        rows: [
          { id: "a", level: "online", label: "Rust Base", caption: "connected · 14:21" },
          { id: "b", level: "idle", label: "Discord", caption: "reconnecting…" },
          { id: "c", level: "down", label: "Push", shortLabel: "P", caption: "can't reach Google" },
        ],
      }),
      makeButton(),
    );
    expect(view).toEqual({
      overall: "down",
      overallCaption: "Push notifications: can't reach Google",
      tokenCaption: "Steam token renews in 9 days",
      signInLabel: "Sign in with Steam again",
      showSignIn: false,
      pushImpact: undefined,
      showRenewal: false,
      rows: [
        { level: "online", label: "Rust Base", caption: "connected · 14:21" },
        { level: "idle", label: "Discord", caption: "reconnecting…" },
        { level: "down", label: "Push", caption: "can't reach Google" },
      ],
      emptyText: undefined,
    });
  });

  it("says how to begin when there are no rows", () => {
    const view = statusView(makeStatus({ rows: [] }), makeButton());
    expect(view.rows).toEqual([]);
    expect(view.emptyText).toBe("No servers paired yet — pair one in-game to begin.");
  });

  // Push text exactly while push is rejected; a Steam sign-in that is needed as
  // well takes the button, since the game servers need it.
  it.each<[StatusSnapshot["pushAction"], boolean, boolean, string | undefined, string]>([
    [undefined, false, false, undefined, "Sign in with Steam again"],
    [undefined, true, true, undefined, "Sign in with Steam again"],
    ["retry", false, true, PUSH_IMPACT, "Retry push notifications now"],
    ["retry", true, true, PUSH_IMPACT, "Sign in with Steam again"],
    ["steam", false, true, PUSH_IMPACT, "Sign in with Steam again"],
    ["steam", true, true, PUSH_IMPACT, "Sign in with Steam again"],
  ])(
    "pushAction %s, Steam sign-in needed: %s",
    (pushAction, steamSignInNeeded, shown, pushImpact, label) => {
      const view = statusView(makeStatus({ pushAction, steamSignInNeeded }), makeButton());
      expect(view.showSignIn).toBe(shown);
      expect(view.showRenewal).toBe(shown);
      expect(view.pushImpact).toBe(pushImpact);
      expect(view.signInLabel).toBe(label);
    },
  );

  it("a red push row without an action shows no push text", () => {
    const view = statusView(
      makeStatus({
        overall: "down",
        rows: [{ id: "push", level: "down", label: "Push", caption: "can't reach Google" }],
      }),
      makeButton(),
    );
    expect(view.pushImpact).toBeUndefined();
    expect(view.showSignIn).toBe(false);
  });

  it("keeps the button's label while its run is in flight, then follows the snapshot", () => {
    const label = "Retry push notifications now";
    const steam = makeStatus({ pushAction: "steam" });
    expect(statusView(steam, makeButton({ label, running: true })).signInLabel).toBe(label);
    expect(statusView(steam, makeButton({ label })).signInLabel).toBe("Sign in with Steam again");
  });

  it("keeps the box up for a run's outcome after the button has gone", () => {
    const view = statusView(makeStatus(), makeButton({ outcome: "Signed in." }));
    expect(view.showRenewal).toBe(true);
    expect(view.showSignIn).toBe(false);
    expect(view.pushImpact).toBeUndefined();
  });

  it("a click runs what the button says, with its progress line", () => {
    expect(signInRun("Retry push notifications now")).toEqual({
      action: "retry",
      progress: "Registering with Google again…",
    });
    expect(signInRun("Sign in with Steam again")).toEqual({
      action: "signIn",
      progress: "Waiting for Steam sign-in…",
    });
  });
});

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
/** The page without its comments, so a commented-out element counts as missing. */
const html = read("./index.html")
  .split("<!--")
  .map((part, i) => (i === 0 ? part : part.split("-->").slice(1).join("-->")))
  .join("");

describe("app.js against index.html and view.ts", () => {
  const app = read("./app.js");
  const matches = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => m[1]!);

  it("index.html holds every element app.js looks up, each id once", () => {
    const ids = matches(app, /document\.getElementById\("([\w-]+)"\)/g);
    const attributes = matches(app, /document\.querySelector(?:All)?\("\[(data-[\w-]+)\]"\)/g);
    // Every lookup is in a form read above, so none escapes the check.
    expect(ids.length + attributes.length).toBe(
      matches(app, /document\.(getElement|querySelector)/g).length,
    );
    expect(ids).not.toHaveLength(0);
    expect(attributes).not.toHaveLength(0);

    const htmlIds = matches(html, /\sid="([\w-]+)"/g);
    expect(new Set(htmlIds).size).toBe(htmlIds.length);
    expect(ids.filter((id) => !htmlIds.includes(id))).toEqual([]);
    const htmlAttributes = matches(html, /\s(data-[\w-]+)/g);
    expect(attributes.filter((name) => !htmlAttributes.includes(name))).toEqual([]);
  });

  it.each(["data-step", "data-pane", "data-error"])("index.html has one %s per step", (name) => {
    expect(matches(html, new RegExp(`\\s${name}="(\\w+)"`, "g"))).toEqual([...WIZARD_STEPS]);
  });

  it("app.js imports only what view.ts exports", () => {
    const names = /import \{([^}]+)\} from "\.\/view\.js"/.exec(app)![1]!.match(/\w+/g)!;
    expect(names.filter((name) => !(name in viewModule))).toEqual([]);
  });

  // The browser would have to fetch it, and with it all it imports: one Node
  // module among those leaves both windows blank.
  it("view.ts imports types only", () => {
    const imports = matches(read("./view.ts"), /^(import\b.*)$/gm);
    expect(imports).not.toHaveLength(0);
    expect(imports.filter((line) => !line.startsWith("import type "))).toEqual([]);
  });

  // app.js is not type-checked: a misspelt field would read as undefined.
  it("app.js reads every field of the two views, and no other", () => {
    const [wizardHalf, statusHalf] = app.split("function initStatus()");
    const fieldsRead = (text: string) => [...new Set(matches(text, /\bview\.(\w+)/g))].sort();
    const wizard = wizardView(makeWizard("bot"), CLOSED);
    const status = statusView(makeStatus(), makeButton());
    // Skip the header comment and the import, whose file names read as fields.
    const code = wizardHalf!.slice(wizardHalf!.indexOf("function initWizard()"));
    expect(fieldsRead(code)).toEqual(Object.keys(wizard).sort());
    expect(fieldsRead(statusHalf!)).toEqual(Object.keys(status).sort());
  });
});

/** The little of a DOM element that app.js uses. */
class FakeElement {
  textContent = "";
  className: string;
  disabled = false;
  value = "";
  checked = false;
  private children: (FakeElement | string)[] = [];
  private readonly clicks: ((event: object) => unknown)[] = [];

  constructor(private readonly attributes = new Map<string, string>()) {
    this.className = attributes.get("class") ?? "";
  }

  readonly classList = {
    contains: (name: string) => this.className.split(" ").includes(name),
    toggle: (name: string, on: unknown) => {
      const others = this.className.split(" ").filter((c) => c !== name);
      this.className = (on ? [...others, name] : others).join(" ");
    },
    add: (name: string) => this.classList.toggle(name, true),
    remove: (...names: string[]) => names.forEach((name) => this.classList.toggle(name, false)),
  };

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  addEventListener(_type: "click", listener: (event: object) => unknown): void {
    this.clicks.push(listener);
  }
  /** As in a browser, a disabled button gets no click. */
  click(): void {
    if (!this.disabled) for (const listener of this.clicks) void listener({ preventDefault() {} });
  }
  focus(): void {}
  append(...nodes: (FakeElement | string)[]): void {
    this.children.push(...nodes);
  }
  appendChild(node: FakeElement): void {
    this.append(node);
  }
  replaceChildren(): void {
    this.children = [];
  }
  /** The elements app.js built inside this one. */
  get built(): FakeElement[] {
    return this.children.filter((child) => child instanceof FakeElement);
  }
  /** The text of what app.js built inside this one. */
  get builtText(): string {
    return this.children
      .map((child) => (typeof child === "string" ? child : child.textContent + child.builtText))
      .join("");
  }
}

/** Run app.js on index.html's elements (a flat list: no nesting) and the given bridge. */
async function loadApp(bridge: Partial<ConduitBridge>) {
  const elements = [...html.matchAll(/<\w+((?:\s+[\w-]+(?:="[^"]*")?)+)\s*\/?>/g)].map(
    ([, attributes]) =>
      new FakeElement(
        new Map(
          [...attributes!.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((m) => [m[1]!, m[2] ?? ""]),
        ),
      ),
  );
  const byId = (id: string) => elements.find((el) => el.getAttribute("id") === id)!;
  const all = (selector: string) =>
    elements.filter((el) => el.getAttribute(selector.slice(1, -1)) !== null);
  vi.stubGlobal("window", { conduit: bridge });
  vi.stubGlobal("document", {
    body: new FakeElement(),
    getElementById: byId,
    querySelector: (selector: string) => all(selector)[0],
    querySelectorAll: all,
    createElement: () => new FakeElement(),
  });
  // app.js starts as it is imported, so each test needs a fresh copy. The path is
  // in a variable because app.js has no types for tsc to find.
  vi.resetModules();
  const path = "./app.js";
  await import(path);
  return {
    byId,
    all,
    one: (attribute: string) => all(`[${attribute}]`)[0]!,
    isShown: (el: FakeElement) => !el.classList.contains("hidden"),
  };
}

/** app.js as the wizard, opened on `first`; `push` sends it a snapshot. */
async function loadWizard(bridge: Partial<ConduitBridge>, first: WizardSnapshot) {
  let push!: (s: WizardSnapshot) => void;
  const page = await loadApp({
    ...bridge,
    surface: "wizard",
    getWizardState: async () => first,
    onWizardState: (listener) => {
      push = listener;
      return () => {};
    },
  });
  const primary = page.byId("wizard-primary");
  const label = wizardView(first, CLOSED).primaryLabel;
  await vi.waitFor(() => expect(primary.textContent).toBe(label));
  return { ...page, primary, push };
}

/** app.js as the status window, opened on `first`; `push` sends it a snapshot. */
async function loadStatus(bridge: Partial<ConduitBridge>, first: StatusSnapshot) {
  let push!: (s: StatusSnapshot) => void;
  const page = await loadApp({
    ...bridge,
    surface: "status",
    getStatus: async () => first,
    onStatus: (listener) => {
      push = listener;
      return () => {};
    },
  });
  const caption = page.byId("overall-cap");
  await vi.waitFor(() => expect(caption.textContent).toBe(first.overallCaption));
  return { ...page, push };
}

describe("app.js on the page", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("Done: one finish per double click, then disabled with the spinner while busy", async () => {
    const { api, calls } = makeBridge();
    const page = await loadWizard(api, makeWizard("finish"));
    const { byId, all, isShown, push, primary: done } = page;
    const shown = () => ({
      label: done.textContent,
      disabled: done.disabled,
      spinner: isShown(byId("wizard-spinner")),
    });
    expect([isShown(byId("wizard")), isShown(byId("status"))]).toEqual([true, false]);
    const panes = all("[data-pane]").filter(isShown);
    expect(panes.map((el) => el.getAttribute("data-pane"))).toEqual(["finish"]);
    expect(shown()).toEqual({ label: "Done ▸", disabled: false, spinner: false });

    // The busy snapshot has not arrived yet, so Done is still enabled.
    done.click();
    done.click();
    expect(calls).toEqual([["finishWizard"]]);

    push(makeWizard("finish", "busy"));
    expect(shown()).toEqual({ label: "Done ▸", disabled: true, spinner: true });
    push(makeWizard("finish", "error"));
    expect(shown()).toEqual({ label: "Done ▸", disabled: false, spinner: false });
  });

  it("the push-rejected text shows only while push is rejected", async () => {
    const { byId, isShown, push } = await loadStatus({}, makeStatus({ pushAction: "retry" }));
    const text = byId("push-impact");
    const box = byId("steam-renewal");
    const button = byId("renew-steam");
    expect(text.textContent).toBe(
      "New pairings, death notices and the alarm backup are paused. Switches and alarms still work.",
    );
    expect([isShown(byId("status")), isShown(byId("wizard"))]).toEqual([true, false]);
    expect([text, box, button].map(isShown)).toEqual([true, true, true]);
    expect(button.textContent).toBe("Retry push notifications now");

    push(makeStatus());
    expect([text, box, button].map(isShown)).toEqual([false, false, false]);
    expect(text.textContent).toBe("");

    // A Steam sign-in alone opens the box and its button, not the push text.
    push(makeStatus({ steamSignInNeeded: true }));
    expect([text, box, button].map(isShown)).toEqual([false, true, true]);
  });

  it("status window: each caption is in its place, one row per source", async () => {
    const { byId, push } = await loadStatus({}, makeStatus());
    push(
      makeStatus({
        overall: "down",
        overallCaption: "Discord: not running",
        rows: [
          { id: "a", level: "online", label: "Rust Base", caption: "connected" },
          { id: "b", level: "down", label: "Discord", caption: "not running" },
        ],
      }),
    );
    expect(byId("overall-dot").className).toBe("dot down");
    expect(byId("overall-cap").textContent).toBe("Discord: not running");
    expect(byId("token-caption").textContent).toBe("Steam token renews in 9 days");
    const rows = byId("rows").built.map((row) =>
      row.built.map((el) => [el.className, el.textContent]),
    );
    expect(rows).toEqual([
      [
        ["dot online", ""],
        ["label", "Rust Base"],
        ["cap", "connected"],
      ],
      [
        ["dot down", ""],
        ["label", "Discord"],
        ["cap", "not running"],
      ],
    ]);

    push(makeStatus({ rows: [] }));
    expect(byId("rows").builtText).toBe("No servers paired yet — pair one in-game to begin.");
  });

  it("status window: a retry keeps its label while it runs, and its outcome stays up", async () => {
    const runs: string[] = [];
    let settle!: (result: { ok: boolean; message: string }) => void;
    const bridge: Partial<ConduitBridge> = {
      renewSteamSignIn: (action) => {
        runs.push(action ?? "");
        return new Promise((resolve) => (settle = resolve));
      },
    };
    const page = await loadStatus(bridge, makeStatus({ pushAction: "retry" }));
    const { byId, isShown, push } = page;
    const button = byId("renew-steam");
    const line = byId("renew-steam-result");

    button.click();
    button.click();
    expect(runs).toEqual(["retry"]);
    expect(line.textContent).toBe("Registering with Google again…");
    push(makeStatus({ pushAction: "steam" }));
    expect([button.textContent, button.disabled]).toEqual(["Retry push notifications now", true]);

    settle({ ok: true, message: "Push notifications are back." });
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    push(makeStatus());
    expect(line.textContent).toBe("Push notifications are back.");
    expect([byId("steam-renewal"), button].map(isShown)).toEqual([true, false]);
  });

  it.each(["steam-diagnostics", "copy-diagnostics"])(
    "%s says it has copied, for a moment, once it has",
    async (id) => {
      let copied!: () => void;
      const bridge: Partial<ConduitBridge> = {
        copyDiagnostics: () => new Promise((resolve) => (copied = () => resolve(""))),
      };
      const { byId } =
        id === "copy-diagnostics"
          ? await loadStatus(bridge, makeStatus())
          : await loadWizard(bridge, makeWizard("steam", "error", { offerDiagnostics: true }));
      vi.useFakeTimers();
      const button = byId(id);

      button.click();
      expect(button.textContent).not.toBe("Copied ✓");
      copied();
      await vi.advanceTimersByTimeAsync(1499);
      expect(button.textContent).toBe("Copied ✓");
      await vi.advanceTimersByTimeAsync(1);
      expect(button.textContent).toBe("Copy diagnostics");
    },
  );

  it("wizard: a click sends what was entered, and shows what came back", async () => {
    const { api, calls } = makeBridge();
    const { byId, one, isShown, primary, push } = await loadWizard(api, makeWizard("bot"));
    byId("discord-token").value = "tok";
    byId("server-id").value = "999";
    byId("create-channels").checked = true;
    primary.click();

    push(makeWizard("invite"));
    byId("manual-server-toggle").click();
    expect(isShown(one("data-manual-server"))).toBe(true);
    expect(primary.textContent).toBe("Save & continue ▸");
    primary.click();

    byId("manual-server-toggle").click();
    expect(isShown(one("data-manual-server"))).toBe(false);
    byId("create-channels").checked = false;
    primary.click();
    expect(calls).toEqual([
      ["submitDiscordToken", "tok"],
      ["submitServerId", "999", true],
      ["detectServer", false],
    ]);
    // The snapshot detectServer resolves to is on the Steam step.
    await vi.waitFor(() => expect(primary.textContent).toBe("Connect Steam ▸"));
  });

  it("wizard: the rail and the message follow the step", async () => {
    const { all, push } = await loadWizard({}, makeWizard("bot"));
    const rail = () =>
      all("[data-step]").map((el) =>
        ["active", "done"].filter((mark) => el.classList.contains(mark)).join(),
      );
    const messages = () =>
      all("[data-error]")
        .filter((el) => el.textContent !== "")
        .map((el) => [
          el.getAttribute("data-error"),
          el.textContent,
          el.classList.contains("notice") ? "notice" : "error",
        ]);

    push(makeWizard("intents", "error", { message: "Still off." }));
    expect(rail()).toEqual(["done", "active", "", "", "", ""]);
    expect(messages()).toEqual([["intents", "Still off.", "error"]]);
    push(makeWizard("steam", "active", { message: "Cancelled." }));
    expect(rail()).toEqual(["done", "done", "done", "active", "", ""]);
    expect(messages()).toEqual([["steam", "Cancelled.", "notice"]]);
  });

  it("wizard: the invite step shows its blocks and passes the server picked", async () => {
    const { api, calls } = makeBridge();
    const { byId, one, isShown, push } = await loadWizard(api, makeWizard("invite"));
    const shown = () =>
      Object.entries({
        instructions: one("data-invite-instructions"),
        then: one("data-invite-then"),
        found: one("data-server-found"),
        elsewhere: one("data-invite-elsewhere"),
        picker: one("data-server-picker"),
        manualEntry: one("data-manual-server"),
        manualToggle: byId("manual-server-toggle"),
        createChannels: one("data-create-channels"),
        retryChannels: byId("retry-channels"),
      }).flatMap(([name, el]) => (isShown(el) ? [name] : []));
    const title = one("data-invite-title");

    push(makeWizard("invite", "active", { inviteUrl: "https://discord.com/invite-me" }));
    expect(byId("invite-link").getAttribute("data-link")).toBe("https://discord.com/invite-me");
    expect(title.textContent).toBe("Invite the bot to your server");
    expect(shown()).toEqual(["instructions", "then", "manualToggle", "createChannels"]);

    push(makeWizard("invite", "active", { alreadyInvited: true, serverChoices: [ONE] }));
    expect(title.textContent).toBe("Choose the server to control");
    expect(shown()).toEqual(["found", "elsewhere", "createChannels"]);
    expect(one("data-found-server").builtText).toBe("Conduit's bot is already in Rust Base.");
    byId("invite-elsewhere").click();
    expect(shown()).toEqual(["instructions", "then", "manualToggle", "createChannels"]);

    push(makeWizard("invite", "active", FALLBACK));
    expect(shown()).toEqual(["instructions", "retryChannels"]);

    push(makeWizard("invite", "active", { serverChoices: [ONE, TWO] }));
    expect(one("data-picker-caption").textContent).toBe(
      "The bot is in more than one server. Pick the one to control:",
    );
    const choices = one("data-server-choices").built;
    expect(shown()).toContain("picker");
    expect(choices.map((choice) => choice.builtText)).toEqual(["Rust Base", "Other"]);
    byId("create-channels").checked = true;
    choices[1]!.click();
    byId("retry-channels").click();
    expect(calls).toEqual([
      ["selectServer", "222", true],
      ["setupChannels", true],
    ]);

    const buttons = () => [byId("retry-channels"), ...one("data-server-choices").built];
    expect(buttons().map((el) => el.disabled)).toEqual([false, false, false]);
    push(makeWizard("invite", "busy", { serverChoices: [ONE, TWO] }));
    expect(buttons().map((el) => el.disabled)).toEqual([true, true, true]);
  });

  it("wizard: the later steps show the names, the pairing caption and what is left", async () => {
    const { byId, one, isShown, push } = await loadWizard({}, makeWizard("bot"));
    push(makeWizard("intents", "active", { botName: "MyBot" }));
    expect(one("data-bot-name").builtText).toBe("Connected to MyBot ✓");
    push(makeWizard("steam", "error", { server: ONE, offerDiagnostics: true }));
    expect(one("data-server-confirm").builtText).toBe("Controlling Rust Base ✓");
    expect(isShown(byId("steam-diagnostics"))).toBe(true);
    push(makeWizard("pair", "busy", { pairCaption: "Listening — pair in-game now…" }));
    expect(one("data-pair-status").textContent).toBe("Listening — pair in-game now…");
    expect(isShown(byId("steam-diagnostics"))).toBe(false);
    const finish = { caption: "Almost done.", steps: ["Type **/conduit** there", "Pick it"] };
    push(makeWizard("finish", "active", { finish }));
    expect(one("data-finish-status").textContent).toBe("Almost done.");
    expect(one("data-finish-steps").built.map((li) => li.builtText)).toEqual([
      "Type /conduit there",
      "Pick it",
    ]);
  });
});
