(function () {
  "use strict";

  const CFG = window.AI_OFFICE_CONFIG || {};
  const API_BASE = (CFG.RELAY_API_BASE || "").replace(/\/+$/, "");
  const CLIENT_ID = CFG.GOOGLE_CLIENT_ID || "";

  const KEYS = {
    SESSION_TOKEN: "ai_office_session_token",
    USER: "ai_office_user",
    MEETING_MODE: "ai_office_meeting_mode",
    MEETING_TURNS: "ai_office_meeting_turns"
  };

  let state = {
    activeTab: "directive",
    directiveTarget: "agent-room",
    meetingMode: sessionStorage.getItem(KEYS.MEETING_MODE) === "meeting" ? "meeting" : "single",
    meetingTurns: parseInt(sessionStorage.getItem(KEYS.MEETING_TURNS) || "4", 10) || 4,
    hiddenIds: new Set(),
    hiddenSnapshot: null,
    feedItems: [],
    renderedRoomIds: new Set(),
    lastFeedSignature: "",
    pollTimer: null,
    sendingDirective: false,
    sendingRoom: false
  };

  if (![4, 6, 8].includes(state.meetingTurns)) {
    state.meetingTurns = 4;
  }

  const el = {
    loginGate: document.getElementById("login-gate"),
    loginError: document.getElementById("login-error"),
    gSigninBtn: document.getElementById("g-signin-btn"),
    workspace: document.getElementById("workspace"),
    userEmail: document.getElementById("user-email"),
    brandDot: document.getElementById("brand-dot"),
    statusLine: document.getElementById("status-line"),
    logoutBtn: document.getElementById("logout-btn"),
    tabDirective: document.getElementById("tab-directive"),
    tabRoom: document.getElementById("tab-room"),
    panelDirective: document.getElementById("panel-directive"),
    panelRoom: document.getElementById("panel-room"),
    directiveForm: document.getElementById("directive-form"),
    directiveInput: document.getElementById("directive-input"),
    directiveSendBtn: document.getElementById("directive-send-btn"),
    directiveList: document.getElementById("directive-list"),
    directiveRefreshBtn: document.getElementById("directive-refresh-btn"),
    roomClearBtn: document.getElementById("room-clear-btn"),
    roomRestoreBtn: document.getElementById("room-restore-btn"),
    chatFeed: document.getElementById("chat-feed"),
    modeSingleBtn: document.getElementById("mode-single-btn"),
    modeMeetingBtn: document.getElementById("mode-meeting-btn"),
    turnsPills: document.getElementById("turns-pills"),
    composerGuide: document.getElementById("composer-guide"),
    roomForm: document.getElementById("room-form"),
    roomInput: document.getElementById("room-input"),
    roomSendBtn: document.getElementById("room-send-btn")
  };

  function getSessionToken() {
    return sessionStorage.getItem(KEYS.SESSION_TOKEN) || "";
  }

  function logout(reason) {
    sessionStorage.removeItem(KEYS.SESSION_TOKEN);
    sessionStorage.removeItem(KEYS.USER);
    stopPolling();
    el.workspace.hidden = true;
    el.loginGate.hidden = false;
    if (reason) {
      el.loginError.textContent = reason;
      el.loginError.hidden = false;
    } else {
      el.loginError.hidden = true;
    }
  }

  async function apiFetch(path, options) {
    const token = getSessionToken();
    if (!token) {
      logout();
      throw new Error("No session token");
    }
    const headers = Object.assign(
      { "Content-Type": "application/json", Authorization: "Bearer " + token },
      (options && options.headers) || {}
    );
    const res = await fetch(API_BASE + path, Object.assign({}, options, { headers }));
    if (res.status === 401) {
      logout("세션이 만료되었거나 인증이 필요합니다. 다시 로그인해 주세요.");
      throw new Error("Unauthorized");
    }
    if (!res.ok) {
      let detail = "요청 실패 (" + res.status + ")";
      try {
        const errData = await res.json();
        if (errData && errData.detail) detail = String(errData.detail);
      } catch (_) {}
      throw new Error(detail);
    }
    return res.json();
  }

  function formatTime(iso) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      return d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
    } catch (_) {
      return "";
    }
  }

  function stripFirstTurnPrefix(text) {
    if (!text) return "";
    return text.replace(/^\[자동 회의\s+\d+\/\d+\]\s*[^:\n]*:\s*/m, "").replace(/^\[자동 회의\s+\d+\/\d+\]\s*/m, "");
  }

  function setStatusLine(items) {
    const hasPending = items.some((it) => it.status === "pending");
    if (hasPending) {
      el.statusLine.textContent = "다음 답변을 기다려요";
      el.statusLine.classList.add("waiting");
      if (el.brandDot) el.brandDot.classList.add("waiting");
    } else {
      el.statusLine.textContent = "대기 중인 항목 없음 · 실시간 동기화 중";
      el.statusLine.classList.remove("waiting");
      if (el.brandDot) el.brandDot.classList.remove("waiting");
    }
  }

  function updateRoomSendState() {
    el.roomSendBtn.disabled = state.sendingRoom || !el.roomInput.value.trim();
  }

  function updateComposerUI() {
    const isMeeting = state.meetingMode === "meeting";
    el.modeSingleBtn.classList.toggle("active", !isMeeting);
    el.modeMeetingBtn.classList.toggle("active", isMeeting);
    el.turnsPills.hidden = !isMeeting;

    document.querySelectorAll(".turn-pill").forEach((btn) => {
      btn.classList.toggle("active", parseInt(btn.dataset.turns, 10) === state.meetingTurns);
    });

    if (isMeeting) {
      el.composerGuide.textContent =
        "자동 회의 (" + state.meetingTurns + "턴 · 메타 뮤즈 ↔ 피클 AI)";
      el.roomInput.placeholder =
        "자동 회의 주제를 입력하세요 (총 " + state.meetingTurns + "턴 · Enter 전송)...";
    } else {
      el.composerGuide.textContent = "1회 질문 · Enter 전송";
      el.roomInput.placeholder = "메시지를 입력하세요... (Enter 전송, Shift+Enter 줄바꿈)";
    }

    sessionStorage.setItem(KEYS.MEETING_MODE, state.meetingMode);
    sessionStorage.setItem(KEYS.MEETING_TURNS, String(state.meetingTurns));
    updateRoomSendState();
  }

  function renderDirectives(items) {
    const singleItems = items.filter((it) => !it.meeting_id).slice().reverse();
    if (!singleItems.length) {
      el.directiveList.innerHTML = '<div class="empty-state">아직 보낸 지시가 없어요.</div>';
      return;
    }

    el.directiveList.innerHTML = "";
    const toAck = [];

    singleItems.forEach((it) => {
      const card = document.createElement("div");
      card.className = "directive-item";

      const meta = document.createElement("div");
      meta.className = "directive-meta";
      const isPickle = it.source === "pickle";
      const targetLabel = isPickle ? "피클 AI" : "메타 뮤즈";
      const dotClass = isPickle ? "dot-pickle" : "dot-muse";
      const statusBadge =
        it.status === "done"
          ? '<span class="badge badge-done">답변 완료</span>'
          : '<span class="badge badge-pending">대기 중</span>';
      meta.innerHTML =
        '<span class="directive-target-info"><span class="agent-dot ' +
        dotClass +
        '"></span>' +
        targetLabel +
        " · " +
        formatTime(it.created_at) +
        "</span>" +
        statusBadge;

      const q = document.createElement("div");
      q.className = "directive-q";
      q.textContent = it.message;

      card.appendChild(meta);
      card.appendChild(q);

      if (it.status === "done" && it.reply) {
        const a = document.createElement("div");
        a.className = "directive-a";
        a.textContent = it.reply;
        card.appendChild(a);
        if (!it.acked) {
          toAck.push(it.id);
        }
      }

      el.directiveList.appendChild(card);
    });

    if (toAck.length) {
      apiFetch("/api/muse-chat/ack", {
        method: "POST",
        body: JSON.stringify({ ids: toAck })
      }).catch(() => {});
    }
  }

  function createAgentBubble(speaker, text, timeStr, item, isNew) {
    const row = document.createElement("div");
    row.className =
      (speaker === "user" ? "msg-row right" : "msg-row left") + (isNew ? " is-new" : "");

    const avatar = document.createElement("div");
    avatar.className =
      "avatar " +
      (speaker === "user" ? "avatar-user" : speaker === "pickle" ? "avatar-pickle" : "avatar-muse");
    avatar.textContent = speaker === "user" ? "나" : speaker === "pickle" ? "P" : "M";

    const col = document.createElement("div");
    col.className = "msg-col";

    const head = document.createElement("div");
    head.className = "sender-head";
    const name = document.createElement("span");
    name.className = "sender-name";
    name.textContent = speaker === "user" ? "정빈님" : speaker === "pickle" ? "피클 AI" : "메타 뮤즈";
    head.appendChild(name);

    if (item && item.meeting_id) {
      const mBadge = document.createElement("span");
      mBadge.className = "badge badge-meeting";
      mBadge.textContent = "회의 " + item.turn_index + "/" + item.max_turns;
      head.appendChild(mBadge);
    }

    const bubbleLine = document.createElement("div");
    bubbleLine.className = "bubble-line";

    const bubble = document.createElement("div");
    bubble.className =
      "bubble " +
      (speaker === "user" ? "bubble-user" : speaker === "pickle" ? "bubble-pickle" : "bubble-muse");
    bubble.textContent = text;

    const timeEl = document.createElement("span");
    timeEl.className = "msg-time";
    timeEl.textContent = timeStr;

    bubbleLine.appendChild(bubble);
    if (timeStr) {
      bubbleLine.appendChild(timeEl);
    }

    col.appendChild(head);
    col.appendChild(bubbleLine);

    if (speaker === "user") {
      row.appendChild(col);
      row.appendChild(avatar);
    } else {
      row.appendChild(avatar);
      row.appendChild(col);
    }
    return row;
  }

  function isNearBottom(container) {
    return container.scrollHeight - container.scrollTop - container.clientHeight < 90;
  }

  function scrollChatToBottom() {
    el.chatFeed.scrollTop = el.chatFeed.scrollHeight;
  }

  function renderRoomFeed(items, forceScroll) {
    const shouldStickBottom = forceScroll || state.renderedRoomIds.size === 0 || isNearBottom(el.chatFeed);
    const visible = items.filter((it) => !state.hiddenIds.has(it.id));
    el.chatFeed.innerHTML = "";

    if (!visible.length) {
      el.chatFeed.innerHTML =
        '<div class="empty-state">에이전트 채팅방에 대화가 없어요.<br />아래 입력창에서 질문이나 자동 회의를 시작해 보세요.</div>';
      return;
    }

    const hadRenderedBefore = state.renderedRoomIds.size > 0;
    const nextRendered = new Set();

    visible.forEach((it) => {
      const isMeeting = Boolean(it.meeting_id);
      const turnIdx = it.turn_index || 1;
      const maxTurns = it.max_turns || 1;
      const msgKey = it.id + ":q";
      const replyKey = it.id + ":a";
      nextRendered.add(msgKey);

      if (isMeeting && turnIdx >= 2) {
        const targetName = it.source === "pickle" ? "피클 AI" : "메타 뮤즈";
        const badgeRow = document.createElement("div");
        badgeRow.className = "relay-badge-row";
        const badge = document.createElement("div");
        badge.className = "relay-badge";
        badge.textContent = "회의 " + turnIdx + "/" + maxTurns + " · " + targetName + "에게 전달 중";
        badgeRow.appendChild(badge);
        el.chatFeed.appendChild(badgeRow);
      } else {
        const userText = isMeeting ? stripFirstTurnPrefix(it.message) : it.message;
        const isNew = hadRenderedBefore && !state.renderedRoomIds.has(msgKey);
        el.chatFeed.appendChild(createAgentBubble("user", userText, formatTime(it.created_at), it, isNew));
      }

      if (it.status === "done" && it.reply) {
        nextRendered.add(replyKey);
        const responder = it.source === "pickle" ? "pickle" : "muse";
        const isNew = hadRenderedBefore && !state.renderedRoomIds.has(replyKey);
        el.chatFeed.appendChild(createAgentBubble(responder, it.reply, formatTime(it.replied_at), it, isNew));
      }
    });

    state.renderedRoomIds = nextRendered;

    if (shouldStickBottom) {
      requestAnimationFrame(scrollChatToBottom);
    }
  }

  function computeFeedSignature(items) {
    return (
      JSON.stringify(
        items.map((it) => [it.id, it.status, it.reply, it.acked, it.replied_at])
      ) +
      "|" +
      Array.from(state.hiddenIds).sort().join(",")
    );
  }

  async function syncFeed(forceRender) {
    try {
      const data = await apiFetch("/api/agent-chat/feed", { method: "GET" });
      const items = Array.isArray(data.items) ? data.items : [];
      state.feedItems = items;
      setStatusLine(items);

      const sig = computeFeedSignature(items);
      if (forceRender || sig !== state.lastFeedSignature) {
        state.lastFeedSignature = sig;
        renderDirectives(items);
        renderRoomFeed(items, Boolean(forceRender));
      }
    } catch (_) {}
  }

  function startPolling() {
    stopPolling();
    syncFeed(true);
    state.pollTimer = setInterval(() => syncFeed(false), 25000);
  }

  function stopPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
  }

  function enterWorkspace(user) {
    el.loginGate.hidden = true;
    el.workspace.hidden = false;
    el.userEmail.textContent = (user && user.email) || "";
    updateComposerUI();
    startPolling();
  }

  function switchTab(tab) {
    state.activeTab = tab;
    const isDir = tab === "directive";
    el.tabDirective.classList.toggle("active", isDir);
    el.tabRoom.classList.toggle("active", !isDir);
    el.tabDirective.setAttribute("aria-selected", String(isDir));
    el.tabRoom.setAttribute("aria-selected", String(!isDir));
    el.panelDirective.hidden = !isDir;
    el.panelRoom.hidden = isDir;
    if (!isDir) {
      requestAnimationFrame(() => {
        scrollChatToBottom();
        el.roomInput.focus();
      });
    }
  }

  async function handleGoogleCredential(response) {
    el.loginError.hidden = true;
    try {
      const res = await fetch(API_BASE + "/api/auth/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id_token: response.credential })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || "로그인에 실패했습니다.");
      }
      const data = await res.json();
      sessionStorage.setItem(KEYS.SESSION_TOKEN, data.session_token);
      sessionStorage.setItem(KEYS.USER, JSON.stringify(data.user || {}));
      enterWorkspace(data.user || {});
    } catch (err) {
      el.loginError.textContent = err.message || "로그인 중 오류가 발생했습니다.";
      el.loginError.hidden = false;
    }
  }

  function initGoogleButton() {
    if (!window.google || !window.google.accounts || !window.google.accounts.id) {
      setTimeout(initGoogleButton, 300);
      return;
    }
    if (!CLIENT_ID || CLIENT_ID.startsWith("YOUR_GOOGLE_CLIENT_ID")) {
      el.loginError.textContent = "config.js에 GOOGLE_CLIENT_ID를 설정해 주세요.";
      el.loginError.hidden = false;
      return;
    }
    window.google.accounts.id.initialize({
      client_id: CLIENT_ID,
      callback: handleGoogleCredential
    });
    window.google.accounts.id.renderButton(el.gSigninBtn, {
      theme: "filled_black",
      shape: "pill",
      size: "large",
      width: 280
    });
  }

  function autoResizeTextarea(textarea) {
    textarea.style.height = "auto";
    const nextHeight = Math.min(textarea.scrollHeight, 132);
    textarea.style.height = Math.max(nextHeight, 34) + "px";
  }

  function submitFormProgrammatically(form) {
    if (typeof form.requestSubmit === "function") {
      form.requestSubmit();
    } else {
      form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    }
  }

  function bindEnterSubmit(input, form) {
    let composing = false;
    input.addEventListener("compositionstart", () => {
      composing = true;
    });
    input.addEventListener("compositionend", () => {
      composing = false;
    });
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.shiftKey) return;
      if (composing || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      if (!input.value.trim()) return;
      submitFormProgrammatically(form);
    });
  }

  // Event bindings
  el.tabDirective.addEventListener("click", () => switchTab("directive"));
  el.tabRoom.addEventListener("click", () => switchTab("room"));
  el.logoutBtn.addEventListener("click", () => logout());
  el.directiveRefreshBtn.addEventListener("click", () => syncFeed(true));

  document.querySelectorAll(".pill-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".pill-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.directiveTarget = btn.dataset.target;
    });
  });

  el.directiveForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (state.sendingDirective) return;
    const text = el.directiveInput.value.trim();
    if (!text) return;

    state.sendingDirective = true;
    el.directiveSendBtn.disabled = true;
    el.directiveInput.value = "";
    try {
      await apiFetch("/api/muse-chat/send", {
        method: "POST",
        body: JSON.stringify({
          message: text,
          source: state.directiveTarget,
          meeting_turns: 1
        })
      });
      await syncFeed(true);
    } catch (err) {
      el.directiveInput.value = text;
      alert(err.message);
    } finally {
      state.sendingDirective = false;
      el.directiveSendBtn.disabled = false;
      el.directiveInput.focus();
    }
  });

  el.modeSingleBtn.addEventListener("click", () => {
    state.meetingMode = "single";
    updateComposerUI();
  });

  el.modeMeetingBtn.addEventListener("click", () => {
    state.meetingMode = "meeting";
    updateComposerUI();
  });

  document.querySelectorAll(".turn-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.meetingTurns = parseInt(btn.dataset.turns, 10) || 4;
      updateComposerUI();
    });
  });

  el.roomInput.addEventListener("input", () => {
    autoResizeTextarea(el.roomInput);
    updateRoomSendState();
  });

  el.roomForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (state.sendingRoom) return;
    const text = el.roomInput.value.trim();
    if (!text) return;

    state.sendingRoom = true;
    updateRoomSendState();
    el.roomInput.value = "";
    autoResizeTextarea(el.roomInput);

    const turns = state.meetingMode === "meeting" ? state.meetingTurns : 1;
    try {
      await apiFetch("/api/muse-chat/send", {
        method: "POST",
        body: JSON.stringify({
          message: text,
          source: "agent-room",
          meeting_turns: turns,
          topic: turns >= 2 ? text : undefined
        })
      });
      await syncFeed(true);
    } catch (err) {
      el.roomInput.value = text;
      autoResizeTextarea(el.roomInput);
      alert(err.message);
    } finally {
      state.sendingRoom = false;
      updateRoomSendState();
      el.roomInput.focus();
    }
  });

  el.roomClearBtn.addEventListener("click", () => {
    state.hiddenSnapshot = new Set(state.hiddenIds);
    state.feedItems.forEach((it) => state.hiddenIds.add(it.id));
    el.roomRestoreBtn.hidden = false;
    state.lastFeedSignature = computeFeedSignature(state.feedItems);
    renderRoomFeed(state.feedItems, true);
  });

  el.roomRestoreBtn.addEventListener("click", () => {
    state.hiddenIds = state.hiddenSnapshot ? new Set(state.hiddenSnapshot) : new Set();
    state.hiddenSnapshot = null;
    el.roomRestoreBtn.hidden = true;
    state.lastFeedSignature = computeFeedSignature(state.feedItems);
    renderRoomFeed(state.feedItems, true);
  });

  bindEnterSubmit(el.directiveInput, el.directiveForm);
  bindEnterSubmit(el.roomInput, el.roomForm);
  updateRoomSendState();

  // Boot
  const savedToken = getSessionToken();
  if (savedToken) {
    let savedUser = {};
    try {
      savedUser = JSON.parse(sessionStorage.getItem(KEYS.USER) || "{}");
    } catch (_) {}
    enterWorkspace(savedUser);
  } else {
    initGoogleButton();
  }
})();
