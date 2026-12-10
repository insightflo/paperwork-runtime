(() => {
  "use strict";

  const tauri = window.__TAURI__ || null;
  const invoke = tauri?.core?.invoke || null;
  const listen = tauri?.event?.listen || null;
  const byId = (id) => document.getElementById(id);

  const el = {
    banner: byId("standalone-banner"), statusBadge: byId("status-badge"),
    togglePauseBtn: byId("toggle-pause-btn"), manualLinkInput: byId("manual-link-input"),
    stageLinkBtn: byId("stage-link-btn"), pairServer: byId("pair-server"),
    pairCode: byId("pair-code"), pairName: byId("pair-name"),
    folderPathInput: byId("folder-path-input"), folderModeSelect: byId("folder-mode-select"),
    addFolderBtn: byId("add-folder-btn"), folderList: byId("folder-list"),
    confirmPairBtn: byId("confirm-pair-btn"), cancelPairBtn: byId("cancel-pair-btn"),
    pairFeedback: byId("pair-feedback"), runDoctorBtn: byId("run-doctor-btn"),
    doctorOutput: byId("doctor-output"),
  };

  let pending = null;
  const folderGrants = [];
  const formatError = (err) => (typeof err === "string" ? err : err?.message || String(err));

  function setFeedback(message, isError = false) {
    el.pairFeedback.textContent = message || "";
    el.pairFeedback.style.color = isError ? "var(--danger)" : "var(--accent)";
  }

  function setTrayStatus(status) {
    const normalized = status === "Paused" ? "Paused" : "Active";
    el.statusBadge.textContent = normalized;
    el.statusBadge.dataset.status = normalized;
    el.togglePauseBtn.textContent = normalized === "Active" ? "Pause" : "Resume";
  }

  function renderPending() {
    el.pairServer.textContent = pending?.server || "None staged";
    el.pairCode.textContent = pending?.code || "—";
    const suggestedName = pending?.name ?? pending?.suggestedName ?? "";
    el.pairName.textContent = suggestedName || (pending ? "paperwork-desktop" : "—");
    const ready = Boolean(pending?.confirmationId && invoke);
    el.confirmPairBtn.disabled = !ready;
    el.cancelPairBtn.disabled = !ready;
  }

  function renderFolders() {
    el.folderList.replaceChildren();
    folderGrants.forEach((grant, index) => {
      const item = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = grant;
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.textContent = "Remove";
      removeBtn.addEventListener("click", () => { folderGrants.splice(index, 1); renderFolders(); });
      item.append(label, removeBtn);
      el.folderList.appendChild(item);
    });
  }

  async function resolvePaths() {
    try {
      const home = await tauri?.path?.homeDir?.();
      if (typeof home === "string" && home.length > 0) {
        const base = `${home.replace(/[\\/]+$/, "")}/.paperwork`;
        return { configPath: `${base}/endpoint.json`, credPath: `${base}/credentials.json`, tokenPath: `${base}/device.token` };
      }
    } catch { /* fallback to relative paths when Tauri path API is unavailable */ }
    return { configPath: ".paperwork/endpoint.json", credPath: ".paperwork/credentials.json", tokenPath: ".paperwork/device.token" };
  }

  function renderDoctorPayload(payload) {
    if (typeof payload === "string") el.doctorOutput.textContent = payload;
    else if (payload && typeof payload === "object" && "Ok" in payload) el.doctorOutput.textContent = String(payload.Ok);
    else if (payload && typeof payload === "object" && "Err" in payload) el.doctorOutput.textContent = `Doctor error: ${String(payload.Err)}`;
    else el.doctorOutput.textContent = JSON.stringify(payload, null, 2);
  }

  el.addFolderBtn.addEventListener("click", () => {
    const path = el.folderPathInput.value.trim();
    if (!path) return setFeedback("Enter a folder path before adding a grant.", true);
    const grant = `${path}:${el.folderModeSelect.value === "rw" ? "rw" : "ro"}`;
    if (!folderGrants.includes(grant)) folderGrants.push(grant);
    el.folderPathInput.value = "";
    setFeedback("");
    renderFolders();
  });

  if (!invoke) {
    el.banner.classList.remove("hidden");
    el.banner.textContent = "Standalone preview mode: open inside Paperwork Bot desktop to invoke tray, pairing, and doctor commands.";
    el.togglePauseBtn.disabled = el.stageLinkBtn.disabled = el.runDoctorBtn.disabled = true;
    return renderPending();
  }

  el.togglePauseBtn.addEventListener("click", async () => {
    try { setTrayStatus(await invoke("toggle_pause")); }
    catch (err) { setFeedback(`Status update failed: ${formatError(err)}`, true); }
  });

  el.stageLinkBtn.addEventListener("click", async () => {
    const rawUrl = el.manualLinkInput.value.trim();
    if (!rawUrl) return setFeedback("Paste a paperwork-bot://pair?... link first.", true);
    try {
      pending = await invoke("stage_pair_link", { rawUrl });
      renderPending();
      setFeedback("Deep link staged. Review details and click Confirm & Pair.");
    } catch (err) { setFeedback(`Invalid deep link: ${formatError(err)}`, true); }
  });

  el.confirmPairBtn.addEventListener("click", async () => {
    if (!pending?.confirmationId) return;
    el.confirmPairBtn.disabled = true;
    try {
      const paths = await resolvePaths();
      await invoke("confirm_pair", { confirmationId: pending.confirmationId, rawFolders: [...folderGrants], ...paths });
      pending = null; renderPending();
      setFeedback("Pairing confirmed and endpoint credentials saved.");
    } catch (err) { setFeedback(`Pairing failed: ${formatError(err)}`, true); renderPending(); }
  });

  el.cancelPairBtn.addEventListener("click", async () => {
    if (!pending?.confirmationId) return;
    try {
      await invoke("cancel_pair", { confirmationId: pending.confirmationId });
      pending = null; renderPending();
      setFeedback("Pending pairing request cancelled.");
    } catch (err) { setFeedback(`Cancel failed: ${formatError(err)}`, true); }
  });

  el.runDoctorBtn.addEventListener("click", async () => {
    el.doctorOutput.textContent = "Running local doctor diagnostics...";
    try {
      const { configPath, credPath } = await resolvePaths();
      renderDoctorPayload(await invoke("run_doctor", { configPath, credPath }));
    } catch (err) { el.doctorOutput.textContent = `Doctor failed: ${formatError(err)}`; }
  });

  if (listen) {
    listen("pair-confirmation-requested", (e) => { pending = e?.payload || null; renderPending(); setFeedback("Pairing request received. Confirm before pairing."); });
    listen("doctor-report", (e) => renderDoctorPayload(e?.payload));
  }
  renderPending();
})();
