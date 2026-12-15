/*
 * Conduit desktop renderer: the DOM half.
 *
 * Plain ESM JavaScript (not TypeScript): it runs in a DOM context and talks only
 * to the typed `window.conduit` bridge exposed by the preload. Keeping it as .js
 * means it is copied verbatim into the build and is not subject to the strict,
 * DOM-free main-process tsconfig. It looks the elements up, wires their events
 * and applies what `view.ts` decided; every caption, label and "is this shown"
 * rule lives there, typed and tested, and tsc compiles it to the `view.js`
 * imported here.
 *
 * One file drives both surfaces; `window.conduit.surface` selects which root to
 * show. Tokens/styling live in styles.css.
 */

import {
  COPY_DIAGNOSTICS_LABEL,
  createPrimaryAction,
  nextToggles,
  signInRun,
  statusView,
  wizardView,
} from "./view.js";

const api = window.conduit;

if (api?.surface === "status") {
  initStatus();
} else {
  initWizard();
}

/** Show or hide an element. */
function show(el, visible) {
  el.classList.toggle("hidden", !visible);
}

/** Wire a "Copy diagnostics" button, which says so for a moment once copied. */
function wireCopyDiagnostics(btn) {
  btn.addEventListener("click", async () => {
    await api.copyDiagnostics();
    btn.textContent = COPY_DIAGNOSTICS_LABEL.copied;
    setTimeout(() => (btn.textContent = COPY_DIAGNOSTICS_LABEL.idle), 1500);
  });
}

/* ── Wizard ──────────────────────────────────────────────────────────────── */
function initWizard() {
  const root = document.getElementById("wizard");
  root.classList.remove("hidden");

  const primary = document.getElementById("wizard-primary");
  const spinner = document.getElementById("wizard-spinner");
  const tokenInput = document.getElementById("discord-token");
  const serverIdInput = document.getElementById("server-id");
  const inviteLink = document.getElementById("invite-link");
  const manualToggle = document.getElementById("manual-server-toggle");
  const manualBlock = document.querySelector("[data-manual-server]");
  const picker = document.querySelector("[data-server-picker]");
  const choicesEl = document.querySelector("[data-server-choices]");
  const botNameEl = document.querySelector("[data-bot-name]");
  const serverConfirmEl = document.querySelector("[data-server-confirm]");
  const diagnosticsBtn = document.getElementById("steam-diagnostics");
  const createChannelsBox = document.getElementById("create-channels");
  const createChannelsLabel = document.querySelector("[data-create-channels]");
  const retryChannelsBtn = document.getElementById("retry-channels");
  const pairCap = document.querySelector("[data-pair-status]");
  const finishCap = document.querySelector("[data-finish-status]");
  const finishStepsEl = document.querySelector("[data-finish-steps]");
  const inviteTitleEl = document.querySelector("[data-invite-title]");
  const inviteInstructionsEl = document.querySelector("[data-invite-instructions]");
  const inviteThenEl = document.querySelector("[data-invite-then]");
  const serverFoundEl = document.querySelector("[data-server-found]");
  const foundServerEl = document.querySelector("[data-found-server]");
  const pickerCaptionEl = document.querySelector("[data-picker-caption]");
  const inviteElsewhereEl = document.querySelector("[data-invite-elsewhere]");
  const inviteElsewhereLink = document.getElementById("invite-elsewhere");

  // Open instructional/invite links externally (the renderer can't navigate).
  document.body.addEventListener("click", (e) => {
    const a = e.target.closest("a[data-link]");
    if (!a) return;
    e.preventDefault();
    const url = a.getAttribute("data-link");
    if (url) api.openExternal(url);
  });

  let state = null;
  let toggles = { manualServer: false, inviteElsewhere: false };
  const runPrimary = createPrimaryAction(api);

  manualToggle.addEventListener("click", (e) => {
    e.preventDefault();
    toggles = { ...toggles, manualServer: !toggles.manualServer };
    if (state) render(state);
    if (toggles.manualServer) serverIdInput.focus();
  });

  inviteElsewhereLink.addEventListener("click", (e) => {
    e.preventDefault();
    toggles = { ...toggles, inviteElsewhere: true };
    if (state) render(state);
  });

  wireCopyDiagnostics(diagnosticsBtn);

  retryChannelsBtn.addEventListener("click", async () => {
    render(await api.setupChannels(true));
  });

  /** A server's icon. */
  function serverIcon(url) {
    const img = document.createElement("img");
    img.className = "server-icon";
    img.src = url;
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    return img;
  }

  function strongText(text) {
    const strong = document.createElement("strong");
    strong.textContent = text;
    return strong;
  }

  /** Fill `el` with a confirmation line, built without innerHTML. */
  function fillConfirm(el, { prefix, name, suffix, iconUrl }) {
    el.replaceChildren();
    if (iconUrl) el.append(serverIcon(iconUrl));
    el.append(prefix, strongText(name), suffix);
  }

  function renderChoices(choices, busy) {
    choicesEl.replaceChildren();
    for (const server of choices) {
      const btn = document.createElement("button");
      btn.className = "server-choice";
      btn.type = "button";
      btn.disabled = busy;
      if (server.iconUrl) {
        btn.appendChild(serverIcon(server.iconUrl));
      } else {
        const blank = document.createElement("span");
        blank.className = "server-icon";
        btn.appendChild(blank);
      }
      const name = document.createElement("span");
      name.textContent = server.label;
      btn.appendChild(name);
      btn.addEventListener("click", () => {
        void api.selectServer(server.id, createChannelsBox.checked);
      });
      choicesEl.appendChild(btn);
    }
  }

  function render(s) {
    toggles = nextToggles(state, s, toggles);
    state = s;
    const view = wizardView(s, toggles);
    // rail
    for (const el of document.querySelectorAll("[data-step]")) {
      const mark = view.rail[el.getAttribute("data-step")];
      el.classList.remove("active", "done");
      if (mark) el.classList.add(mark);
    }
    // panes
    for (const el of document.querySelectorAll("[data-pane]")) {
      show(el, el.getAttribute("data-pane") === view.pane);
    }
    // inline message, in the current step's pane
    for (const el of document.querySelectorAll("[data-error]")) {
      el.textContent = el.getAttribute("data-error") === view.pane ? view.message : "";
      el.classList.toggle("notice", view.messageIsNotice);
    }
    // confirmations: the bot the token belongs to, the server Conduit found
    show(botNameEl, view.botConfirm);
    if (view.botConfirm) fillConfirm(botNameEl, view.botConfirm);
    show(serverConfirmEl, view.serverConfirm);
    if (view.serverConfirm) fillConfirm(serverConfirmEl, view.serverConfirm);
    // invite step
    if (view.inviteUrl) inviteLink.setAttribute("data-link", view.inviteUrl);
    inviteTitleEl.textContent = view.inviteTitle;
    show(inviteInstructionsEl, view.showInviteInstructions);
    show(inviteThenEl, view.showInviteThen);
    show(serverFoundEl, view.foundServer);
    if (view.foundServer) fillConfirm(foundServerEl, view.foundServer);
    show(inviteElsewhereEl, view.showInviteElsewhere);
    show(picker, view.showPicker);
    pickerCaptionEl.textContent = view.pickerCaption;
    renderChoices(view.choices, view.busy);
    show(manualBlock, view.showManualEntry);
    show(manualToggle, view.showManualToggle);
    manualToggle.textContent = view.manualToggleLabel;
    show(createChannelsLabel, view.showCreateChannels);
    show(retryChannelsBtn, view.showRetryChannels);
    retryChannelsBtn.disabled = view.busy;
    // steam step
    show(diagnosticsBtn, view.showDiagnostics);
    // pair step
    pairCap.textContent = view.pairCaption;
    // finish step
    if (view.finish) {
      finishCap.textContent = view.finish.caption;
      finishStepsEl.replaceChildren();
      for (const parts of view.finish.steps) {
        const li = document.createElement("li");
        li.append(...parts.map((part) => (part.strong ? strongText(part.text) : part.text)));
        finishStepsEl.appendChild(li);
      }
    }
    // primary button
    primary.textContent = view.primaryLabel;
    primary.disabled = view.busy;
    show(spinner, view.busy);
  }

  primary.addEventListener("click", async () => {
    if (!state) return;
    const next = await runPrimary(state, toggles, {
      token: tokenInput.value,
      serverId: serverIdInput.value,
      createChannels: createChannelsBox.checked,
    });
    if (next) render(next);
  });

  api.onWizardState(render);
  api.getWizardState().then(render);
}

/* ── Tray status window ────────────────────────────────────────────────────── */
function initStatus() {
  const root = document.getElementById("status");
  root.classList.remove("hidden");

  const rowsEl = document.getElementById("rows");
  const overallDot = document.getElementById("overall-dot");
  const overallCap = document.getElementById("overall-cap");
  const tokenCap = document.getElementById("token-caption");
  const copyBtn = document.getElementById("copy-diagnostics");
  const resetBtn = document.getElementById("reset-config");
  const renewBox = document.getElementById("steam-renewal");
  const renewBtn = document.getElementById("renew-steam");
  const renewResult = document.getElementById("renew-steam-result");
  const pushImpact = document.getElementById("push-impact");

  function render(snap) {
    const view = statusView(snap, {
      label: renewBtn.textContent,
      running: renewBtn.disabled,
      outcome: renewResult.textContent,
    });
    overallDot.className = `dot ${view.overall}`;
    overallCap.textContent = view.overallCaption;
    tokenCap.textContent = view.tokenCaption;
    renewBtn.textContent = view.signInLabel;
    show(renewBtn, view.showSignIn);
    pushImpact.textContent = view.pushImpact ?? "";
    show(pushImpact, view.pushImpact);
    show(renewBox, view.showRenewal);

    rowsEl.replaceChildren();
    if (view.emptyText) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = view.emptyText;
      rowsEl.appendChild(empty);
    }
    for (const row of view.rows) {
      const el = document.createElement("div");
      el.className = "status-row";
      const dot = document.createElement("span");
      dot.className = `dot ${row.level}`;
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = row.label;
      const cap = document.createElement("span");
      cap.className = "cap";
      cap.textContent = row.caption;
      el.append(dot, label, cap);
      rowsEl.appendChild(el);
    }
  }

  // Opens the Steam window (or re-registers push); the main process reports a
  // one-line outcome.
  renewBtn.addEventListener("click", async () => {
    renewBtn.disabled = true;
    const run = signInRun(renewBtn.textContent);
    renewResult.textContent = run.progress;
    try {
      const result = await api.renewSteamSignIn(run.action);
      renewResult.textContent = result.message;
    } finally {
      renewBtn.disabled = false;
    }
  });

  wireCopyDiagnostics(copyBtn);

  // The main process shows a native confirmation dialog and resolves false if the
  // user cancels; it reopens the wizard when the reset actually runs.
  resetBtn.addEventListener("click", async () => {
    resetBtn.disabled = true;
    try {
      await api.resetConfig();
    } finally {
      resetBtn.disabled = false;
    }
  });

  api.onStatus(render);
  api.getStatus().then(render);
}
