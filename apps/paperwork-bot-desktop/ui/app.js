(() => {
  "use strict";

  const tauri = window.__TAURI__ || null;
  const invoke = tauri?.core?.invoke || null;
  const listen = tauri?.event?.listen || null;
  const byId = (id) => document.getElementById(id);
  const mk = (tag, props = {}, ...kids) => {
    const node = document.createElement(tag);
    Object.assign(node, props);
    for (const kid of kids) if (kid) node.append(kid);
    return node;
  };

  const COPY = {
    ko: {
      subtitle: "로컬 실행기 데몬 상태", active: "실행 중", paused: "일시정지됨", pause: "일시정지", resume: "다시 시작",
      preview: "미리보기 모드: 트레이 제어, 폴더 선택, 기기 연결, 환경 진단은 데스크톱 앱에서 동작합니다.",
      wsTitle: "연결된 워크스페이스", wsConnected: "연결됨", wsDisconnected: "미연결", openConsole: "웹 콘솔 열기",
      wsServer: "서버 호스트", wsBot: "봇 이름", wsHb: "마지막 하트비트", wsNoServer: "연결된 서버 없음", wsNoHb: "기록 없음",
      wsGrants: "허용된 작업 폴더", wsEmpty: "연결된 폴더가 없습니다.", ro: "읽기 전용", rw: "읽기·쓰기(주의)",
      pairTitle: "기기 연결 확인", pairServer: "요청 서버", pairCode: "페어링 코드", pairName: "기기 이름",
      pairNotice: "자동으로 연결되지 않습니다. 서버 주소, 코드, 기기 이름, 허용 폴더를 확인한 뒤 승인하세요.",
      noPending: "대기 중인 연결 요청 없음", connectedIdle: "현재 워크스페이스 연결됨 (새 요청 없음)",
      pickFolder: "폴더 선택", add: "추가", remove: "제거", confirmPair: "확인 및 연결", cancel: "취소",
      manualSummary: "수동 링크로 연결", stageLink: "링크 불러오기",
      needFolder: "폴더 경로를 입력하거나 '폴더 선택'으로 지정해 주세요.", needLink: "paperwork-bot://pair?... 링크를 먼저 붙여넣어 주세요.",
      stagedOk: "연결 링크를 불러왔습니다. 내용을 확인한 뒤 '확인 및 연결'을 누르세요.",
      pairReceived: "새 연결 요청이 도착했습니다. 내용을 확인한 뒤 승인하세요.",
      pairSaved: "기기 연결이 완료되었으며 워크스페이스 상태가 갱신되었습니다.", pairCancelled: "대기 중인 연결 요청을 취소했습니다.",
      doctorTitle: "로컬 환경 진단", copyRaw: "원본 출력 복사", runDoctor: "진단 실행",
      doctorIdle: "진단 실행을 눌러 로컬 실행기 준비 상태를 점검하세요.", doctorRunning: "로컬 환경을 진단하는 중입니다...",
      okBadge: "정상", warnBadge: "주의", errBadge: "오류", copiedOk: "원본 진단 출력을 복사했습니다.",
      doctorHintPair: "먼저 기기 연결을 완료해 endpoint.json 설정을 생성하세요.",
    },
    en: {
      subtitle: "Local endpoint daemon tray status", active: "Active", paused: "Paused", pause: "Pause", resume: "Resume",
      preview: "Preview mode: open inside Paperwork Bot desktop to run tray, folder picker, pairing, and doctor commands.",
      wsTitle: "Connected Workspace", wsConnected: "Connected", wsDisconnected: "Not connected", openConsole: "Open Web Console",
      wsServer: "Server Host", wsBot: "Bot Name", wsHb: "Last Heartbeat", wsNoServer: "No connected server", wsNoHb: "No record yet",
      wsGrants: "Active Folder Grants", wsEmpty: "No active folder grants.", ro: "Read-only", rw: "Read/Write (Caution)",
      pairTitle: "Pairing Confirmation Gate", pairServer: "Request Server", pairCode: "Pairing Code", pairName: "Device Name",
      pairNotice: "Automatic pairing never runs without confirmation. Review server, code, device name, and folder grants first.",
      noPending: "No pending request", connectedIdle: "Workspace connected (no new request)",
      pickFolder: "Pick Folder", add: "Add", remove: "Remove", confirmPair: "Confirm & Pair", cancel: "Cancel",
      manualSummary: "Connect via manual link", stageLink: "Stage Link",
      needFolder: "Enter or pick a folder path before adding a grant.", needLink: "Paste a paperwork-bot://pair?... link first.",
      stagedOk: "Deep link staged. Review details and click Confirm & Pair.",
      pairReceived: "Pairing request received. Confirm before pairing.",
      pairSaved: "Pairing confirmed and workspace state refreshed.", pairCancelled: "Pending pairing request cancelled.",
      doctorTitle: "Local Doctor Diagnostics", copyRaw: "Copy Raw Output", runDoctor: "Run Doctor",
      doctorIdle: "Click Run Doctor to inspect local endpoint readiness.", doctorRunning: "Running local doctor diagnostics...",
      okBadge: "OK", warnBadge: "Warn", errBadge: "Error", copiedOk: "Copied raw doctor output.",
      doctorHintPair: "Complete device pairing first to create endpoint.json.",
    },
  };

  const STATIC_TEXT = [
    ["tray-subtitle", "subtitle"], ["ws-heading", "wsTitle"], ["open-console-btn", "openConsole"],
    ["dt-ws-server", "wsServer"], ["dt-ws-bot", "wsBot"], ["dt-ws-hb", "wsHb"], ["ws-grants-title", "wsGrants"],
    ["pair-heading", "pairTitle"], ["pair-notice", "pairNotice"], ["dt-pair-server", "pairServer"],
    ["dt-pair-code", "pairCode"], ["dt-pair-name", "pairName"], ["pick-folder-btn", "pickFolder"],
    ["opt-ro", "ro"], ["opt-rw", "rw"], ["add-folder-btn", "add"], ["confirm-pair-btn", "confirmPair"],
    ["cancel-pair-btn", "cancel"], ["manual-link-summary", "manualSummary"], ["stage-link-btn", "stageLink"],
    ["doctor-heading", "doctorTitle"], ["copy-doctor-btn", "copyRaw"], ["run-doctor-btn", "runDoctor"],
  ];

  let lang = "ko", trayStatus = "Active", pending = null;
  let workspace = { connected: false, server_url: null, bot_name: null, folder_grants: [], last_heartbeat_at: null };
  let doctorState = { checks: [], raw: "", running: false };
  const folderGrants = [];
  const t = (key) => COPY[lang][key] || key;
  const formatError = (err) => (typeof err === "string" ? err : err?.message || String(err));

  function setFeedback(message, isError = false) {
    const fb = byId("pair-feedback");
    fb.textContent = message || "";
    fb.style.color = isError ? "var(--danger)" : "var(--accent)";
  }

  function isSafeConsoleUrl(raw) {
    try {
      const u = new URL(raw);
      return u.protocol === "https:" || (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"));
    } catch { return false; }
  }

  function createGrantBadge(mode) {
    const norm = mode === "rw" ? "rw" : "ro";
    const badge = mk("span", { className: "badge", textContent: norm === "rw" ? t("rw") : t("ro") });
    badge.dataset.mode = norm;
    return badge;
  }

  function renderWorkspace() {
    const url = workspace.server_url || workspace.serverUrl || null;
    const connected = Boolean(workspace.connected && url);
    const badge = byId("ws-badge"), serverEl = byId("ws-server"), list = byId("ws-grants");
    badge.dataset.status = connected ? "Active" : "Paused";
    badge.textContent = connected ? t("wsConnected") : t("wsDisconnected");
    let host = url || "";
    try { if (url) host = new URL(url).host || url; } catch { /* keep raw */ }
    serverEl.textContent = connected ? host : t("wsNoServer");
    serverEl.title = connected ? url : "";
    byId("ws-bot").textContent = (workspace.bot_name ?? workspace.botName) || "—";
    byId("ws-heartbeat").textContent = (workspace.last_heartbeat_at ?? workspace.lastHeartbeatAt) || t("wsNoHb");
    byId("open-console-btn").disabled = !(connected && isSafeConsoleUrl(url));
    const grants = Array.isArray(workspace.folder_grants || workspace.folderGrants) ? (workspace.folder_grants || workspace.folderGrants) : [];
    list.replaceChildren(...(grants.length ? grants.map((g) => mk("li", {}, mk("span", { textContent: g.path || String(g) }), createGrantBadge(g.mode)))
      : [mk("li", { textContent: t("wsEmpty") })]));
  }

  function renderPending() {
    byId("pair-server").textContent = pending?.server || (workspace.connected ? t("connectedIdle") : t("noPending"));
    byId("pair-code").textContent = pending?.code || "—";
    byId("pair-name").textContent = (pending?.name ?? pending?.suggestedName) || (pending ? "paperwork-desktop" : "—");
    const ready = Boolean(pending?.confirmationId && invoke);
    byId("confirm-pair-btn").disabled = byId("cancel-pair-btn").disabled = !ready;
  }

  function renderFolders() {
    byId("folder-list").replaceChildren(...folderGrants.map((grant, index) => {
      const sep = grant.lastIndexOf(":"), mode = sep > 0 ? grant.slice(sep + 1) : "ro", path = sep > 0 ? grant.slice(0, sep) : grant;
      const btn = mk("button", { type: "button", textContent: t("remove") });
      btn.addEventListener("click", () => { folderGrants.splice(index, 1); renderFolders(); });
      return mk("li", {}, mk("span", { textContent: path }), mk("div", { className: "controls" }, createGrantBadge(mode), btn));
    }));
  }

  function renderDoctor() {
    const list = byId("doctor-checks"), summary = byId("doctor-summary");
    list.replaceChildren();
    byId("copy-doctor-btn").disabled = !doctorState.raw;
    if (doctorState.running) { summary.textContent = t("doctorRunning"); return; }
    if (!doctorState.checks.length) { summary.textContent = t("doctorIdle"); return; }
    const cnt = (s) => doctorState.checks.filter((c) => c.status === s).length;
    summary.textContent = `${t("okBadge")} ${cnt("ok")} · ${t("warnBadge")} ${cnt("warn")} · ${t("errBadge")} ${cnt("error")}`;
    list.replaceChildren(...doctorState.checks.map((item) => {
      const status = item.status === "ok" || item.status === "warn" ? item.status : "error";
      const badge = mk("span", { className: "badge", textContent: status === "ok" ? t("okBadge") : status === "warn" ? t("warnBadge") : t("errBadge") });
      badge.dataset.check = status;
      const li = mk("li", {}, mk("div", { className: "row" }, mk("strong", { textContent: item.label || "Doctor" }), badge),
        mk("span", { textContent: item.detail || "" }), item.hint ? mk("p", { className: "check-hint", textContent: item.hint }) : null);
      li.dataset.status = status;
      return li;
    }));
  }

  function applyDoctorPayload(payload) {
    doctorState.running = false;
    if (payload && typeof payload === "object" && "Err" in payload) {
      doctorState = { running: false, raw: String(payload.Err), checks: [{ label: "Doctor", status: "error", detail: String(payload.Err), hint: t("doctorHintPair") }] };
      return renderDoctor();
    }
    const rawStr = typeof payload === "string" ? payload : payload?.Ok ? String(payload.Ok) : JSON.stringify(payload || "");
    try {
      const parsed = JSON.parse(rawStr);
      doctorState.raw = parsed.raw_output || rawStr;
      doctorState.checks = Array.isArray(parsed.structured_checks) ? parsed.structured_checks : (parsed.checks || []).map((c) => ({
        label: c.label, status: c.status === "Pass" ? "ok" : c.status === "Warn" ? "warn" : "error", detail: c.detail, hint: null,
      }));
    } catch {
      doctorState = { running: false, raw: rawStr, checks: [{ label: "Doctor", status: "error", detail: rawStr, hint: t("doctorHintPair") }] };
    }
    renderDoctor();
  }

  function renderAllText() {
    document.documentElement.lang = lang;
    for (const [id, key] of STATIC_TEXT) byId(id).textContent = t(key);
    const sb = byId("status-badge");
    sb.dataset.status = trayStatus;
    sb.textContent = trayStatus === "Paused" ? t("paused") : t("active");
    byId("toggle-pause-btn").textContent = trayStatus === "Paused" ? t("resume") : t("pause");
    if (!invoke) byId("standalone-banner").textContent = t("preview");
    renderWorkspace(); renderPending(); renderFolders(); renderDoctor();
  }

  async function resolvePaths() {
    try {
      const home = await tauri?.path?.homeDir?.();
      if (typeof home === "string" && home.length > 0) {
        const base = `${home.replace(/[\\/]+$/, "")}/.paperwork`;
        return { configPath: `${base}/endpoint.json`, credPath: `${base}/credentials.json`, tokenPath: `${base}/device.token` };
      }
    } catch { /* relative fallback */ }
    return { configPath: ".paperwork/endpoint.json", credPath: ".paperwork/credentials.json", tokenPath: ".paperwork/device.token" };
  }

  async function refreshConnectedState() {
    if (invoke) { try { workspace = (await invoke("get_connected_state")) || workspace; } catch { /* keep disconnected */ } }
    renderWorkspace(); renderPending();
  }

  byId("lang-toggle-btn").addEventListener("click", () => { lang = lang === "ko" ? "en" : "ko"; renderAllText(); });
  byId("open-console-btn").addEventListener("click", () => {
    const url = workspace.server_url || workspace.serverUrl;
    if (url && isSafeConsoleUrl(url)) window.open(url, "_blank", "noopener,noreferrer");
  });
  byId("add-folder-btn").addEventListener("click", () => {
    const input = byId("folder-path-input"), path = input.value.trim();
    if (!path) return setFeedback(t("needFolder"), true);
    const grant = `${path}:${byId("folder-mode-select").value === "rw" ? "rw" : "ro"}`;
    if (!folderGrants.includes(grant)) folderGrants.push(grant);
    input.value = ""; setFeedback(""); renderFolders();
  });
  byId("copy-doctor-btn").addEventListener("click", async () => {
    if (!doctorState.raw) return;
    try { await navigator.clipboard.writeText(doctorState.raw); setFeedback(t("copiedOk")); } catch (err) { setFeedback(formatError(err), true); }
  });

  if (!invoke) {
    byId("standalone-banner").classList.remove("hidden");
    for (const id of ["toggle-pause-btn", "pick-folder-btn", "stage-link-btn", "run-doctor-btn"]) byId(id).disabled = true;
    return renderAllText();
  }

  byId("pick-folder-btn").addEventListener("click", async () => {
    try { const p = await invoke("pick_folder"); if (typeof p === "string" && p.trim()) byId("folder-path-input").value = p.trim(); }
    catch (err) { setFeedback(formatError(err), true); }
  });
  byId("toggle-pause-btn").addEventListener("click", async () => {
    try { trayStatus = (await invoke("toggle_pause")) === "Paused" ? "Paused" : "Active"; renderAllText(); } catch (err) { setFeedback(formatError(err), true); }
  });
  byId("stage-link-btn").addEventListener("click", async () => {
    const rawUrl = byId("manual-link-input").value.trim();
    if (!rawUrl) return setFeedback(t("needLink"), true);
    try { pending = await invoke("stage_pair_link", { rawUrl }); renderPending(); setFeedback(t("stagedOk")); } catch (err) { setFeedback(formatError(err), true); }
  });
  byId("confirm-pair-btn").addEventListener("click", async () => {
    if (!pending?.confirmationId) return;
    byId("confirm-pair-btn").disabled = true;
    try {
      await invoke("confirm_pair", { confirmationId: pending.confirmationId, rawFolders: [...folderGrants], ...(await resolvePaths()) });
      pending = null; folderGrants.length = 0; renderFolders(); await refreshConnectedState(); setFeedback(t("pairSaved"));
    } catch (err) { setFeedback(formatError(err), true); renderPending(); }
  });
  byId("cancel-pair-btn").addEventListener("click", async () => {
    if (!pending?.confirmationId) return;
    try { await invoke("cancel_pair", { confirmationId: pending.confirmationId }); pending = null; renderPending(); setFeedback(t("pairCancelled")); }
    catch (err) { setFeedback(formatError(err), true); }
  });
  byId("run-doctor-btn").addEventListener("click", async () => {
    doctorState.running = true; renderDoctor();
    try { const { configPath, credPath } = await resolvePaths(); applyDoctorPayload(await invoke("run_doctor", { configPath, credPath })); }
    catch (err) { applyDoctorPayload({ Err: formatError(err) }); }
  });

  if (listen) {
    listen("pair-confirmation-requested", (e) => { pending = e?.payload || null; renderPending(); setFeedback(t("pairReceived")); });
    listen("doctor-report", (e) => applyDoctorPayload(e?.payload));
  }
  renderAllText();
  refreshConnectedState();
})();
