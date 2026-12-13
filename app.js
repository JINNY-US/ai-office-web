/* AI 비서실 대시보드 (GitHub Pages)
 * - 구글 로그인 게이트. 세션 토큰은 sessionStorage 에만 둔다.
 * - 탭 1 비서실 지시: 대상 선택 -> 1회 질문, 25초 폴링, 화면에 띄우면 즉시 ack
 * - 탭 2 에이전트 채팅방: 28초마다 피드 동기화, 3인 말풍선, '정리·되돌리기'는 화면에서만
 * - 비밀값 없음. config.js 의 공개 값 두 개만 쓴다.
 */
(() => {
  "use strict";

  const CFG = window.AI_OFFICE_CONFIG || {};
  const RELAY = String(CFG.RELAY_BASE_URL || "").replace(/\/+$/, "");
  const CLIENT_ID = String(CFG.GOOGLE_CLIENT_ID || "").trim();

  const SESSION_KEY = "ao_session";
  const TURNS_KEY = "ao_meeting_turns";
  const DESK_POLL_MS = 25000;
  const ROOM_POLL_MS = 28000;
  const HEADER_RE = /^\[자동 회의\s*(\d+)\s*\/\s*(\d+)\]\s*주제:\s*/;

  const SOURCE_LABEL = { web: "메타 뮤즈", "agent-room": "메타 뮤즈", pickle: "피클AI" };
  const SOURCE_AVATAR = { web: "🎭", "agent-room": "🎭", pickle: "🥒" };
  const SOURCE_KIND = { web: "muse", "agent-room": "muse", pickle: "pickle" };

  const LOGIN_ERRORS = {
    invalid_google_token: "구글 토큰을 확인하지 못했어요. 다시 시도해 주세요.",
    email_not_verified: "이메일 인증이 끝나지 않은 구글 계정입니다.",
    email_not_allowed: "이 계정은 허용 목록(ALLOWED_EMAILS)에 없어요.",
    allowed_emails_not_configured:
      "릴레이의 ALLOWED_EMAILS 가 아직 비어 있어요. Render 환경변수에 이메일을 넣어 주세요.",
    google_login_not_configured:
      "릴레이에 GOOGLE_CLIENT_ID 가 없어요. Render 환경변수를 채워 주세요.",
  };

  const state = {
    session: null,
    tab: "desk",
    target: "muse",
    mode: "once",
    turns: Number(sessionStorage.getItem(TURNS_KEY)) || 4,
    tidy: false,
    deskTimer: null,
    roomTimer: null,
    busyDesk: false,
    busyRoom: false,
    ackInFlight: new Set(),
    ackDone: new Set(),
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const els = {};

  // ------------------------------------------------------------- 작은 도구
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const empty = (text) => el("p", "empty", text);

  const clockText = () =>
    new Date().toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  const timeText = (iso) => {
    if (!iso) return "";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
  };

  /** `[자동 회의 n/m] 주제:` 머리말을 떼고 주제 원문만 돌려준다. */
  function splitMessage(text) {
    const raw = String(text || "");
    const match = HEADER_RE.exec(raw);
    if (!match) return { topic: raw, index: null, max: null };
    const rest = raw.slice(match[0].length).trim();
    const breakAt = rest.indexOf("\n\n");
    const topic = (breakAt >= 0 ? rest.slice(0, breakAt) : rest).trim();
    return { topic: topic || rest, index: Number(match[1]), max: Number(match[2]) };
  }

  function showNotice(message, ms = 4500) {
    if (!els.notice) return;
    els.notice.textContent = message;
    els.notice.hidden = false;
    clearTimeout(showNotice.timer);
    showNotice.timer = setTimeout(() => {
      els.notice.hidden = true;
    }, ms);
  }

  function scrollToBottom(node) {
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }

  function nearBottom(node) {
    if (!node) return true;
    return node.scrollHeight - node.scrollTop - node.clientHeight < 120;
  }

  // --------------------------------------------------------------- 세션
  function loadSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.token) return null;
      if (parsed.expiresAt && Date.now() > Date.parse(parsed.expiresAt)) return null;
      return parsed;
    } catch (error) {
      return null;
    }
  }

  function saveSession(session) {
    state.session = session;
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch (error) {
      /* 저장할 수 없는 브라우저에서는 이번 탭에서만 유지한다 */
    }
  }

  function clearSession() {
    state.session = null;
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch (error) {
      /* 무시 */
    }
  }

  async function api(path, options = {}) {
    if (!RELAY) throw new Error("relay_not_configured");
    const headers = Object.assign({ Accept: "application/json" }, options.headers || {});
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (state.session && state.session.token) {
      headers.Authorization = "Bearer " + state.session.token;
    }
    let response;
    try {
      response = await fetch(RELAY + path, {
        method: options.method || "GET",
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        cache: "no-store",
      });
    } catch (error) {
      const network = new Error("relay_unreachable");
      network.cause = error;
      throw network;
    }
    if (response.status === 401) {
      logout("세션이 만료됐어요. 다시 로그인해 주세요.");
      const unauthorized = new Error("unauthorized");
      unauthorized.status = 401;
      throw unauthorized;
    }
    let data = {};
    try {
      data = await response.json();
    } catch (error) {
      data = {};
    }
    if (!response.ok) {
      const failure = new Error(data.detail || "HTTP " + response.status);
      failure.status = response.status;
      throw failure;
    }
    return data;
  }

  // --------------------------------------------------------------- 화면
  function showLogin() {
    stopTimers();
    els.login.hidden = false;
    els.office.hidden = true;
    els.error.hidden = true;
    els.me.textContent = "";
  }

  function showLoginSetup() {
    showLogin();
    els.gsi.hidden = true;
    els.setup.hidden = false;
    els.setup.textContent =
      "대시보드 설정이 아직 비어 있어요. GitHub Pages 의 config.js 에 아래 두 값을 넣고 다시 올려 주세요.\n" +
      "① GOOGLE_CLIENT_ID — Google OAuth 웹 클라이언트 ID\n" +
      "② RELAY_BASE_URL — Render 릴레이 주소 (예: https://ai-office-relay.onrender.com)";
  }

  function showLoginError(message) {
    els.error.textContent = message;
    els.error.hidden = false;
  }

  function enterOffice() {
    els.login.hidden = true;
    els.office.hidden = false;
    els.setup.hidden = true;
    els.error.hidden = true;
    els.me.textContent = state.session ? state.session.email : "";
    showTab(state.tab);
  }

  function logout(message) {
    clearSession();
    if (window.google && google.accounts && google.accounts.id) {
      try {
        google.accounts.id.disableAutoSelect();
      } catch (error) {
        /* 무시 */
      }
    }
    showLogin();
    if (message) showLoginError(message);
  }

  function stopTimers() {
    if (state.deskTimer) clearInterval(state.deskTimer);
    if (state.roomTimer) clearInterval(state.roomTimer);
    state.deskTimer = null;
    state.roomTimer = null;
  }

  function showTab(tab) {
    state.tab = tab;
    $$(".tab").forEach((button) => {
      const active = button.dataset.tab === tab;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-selected", active ? "true" : "false");
    });
    els.paneDesk.hidden = tab !== "desk";
    els.paneRoom.hidden = tab !== "room";
    stopTimers();
    if (!state.session) return;
    if (tab === "desk") {
      refreshDesk();
      state.deskTimer = setInterval(refreshDesk, DESK_POLL_MS);
    } else {
      refreshRoom();
      state.roomTimer = setInterval(refreshRoom, ROOM_POLL_MS);
    }
  }

  function refreshActive() {
    if (!state.session) return;
    if (state.tab === "desk") refreshDesk();
    else refreshRoom();
  }

  // --------------------------------------------------------- 말풍선 그리기
  function userBubble(text, iso) {
    const wrap = el("div", "msg me");
    const avatar = el("div", "avatar me", "나");
    const body = el("div", "body");
    body.appendChild(el("p", "name", "나"));
    body.appendChild(el("div", "bubble", String(text || "")));
    if (iso) body.appendChild(el("span", "time", timeText(iso)));
    wrap.append(avatar, body);
    return wrap;
  }

  function themBubble(source, text, iso) {
    const kind = SOURCE_KIND[source] || "muse";
    const wrap = el("div", "msg them " + kind);
    const avatar = el("div", "avatar " + kind, SOURCE_AVATAR[source] || "🎭");
    const body = el("div", "body");
    body.appendChild(el("p", "name", SOURCE_LABEL[source] || "상대"));
    body.appendChild(el("div", "bubble", String(text || "")));
    if (iso) body.appendChild(el("span", "time", timeText(iso)));
    wrap.append(avatar, body);
    return wrap;
  }

  function badge(text) {
    return el("div", "badge", text);
  }

  function pendingNote(text) {
    return el("div", "pending-note", "⏳ " + text);
  }

  function renderDesk(items) {
    const thread = els.deskThread;
    const wasNearBottom = nearBottom(document.scrollingElement || document.body);
    thread.textContent = "";
    if (!items.length) {
      thread.appendChild(empty("아직 주고받은 지시가 없습니다."));
      return;
    }
    const fragment = document.createDocumentFragment();
    items.forEach((item) => {
      fragment.appendChild(userBubble(item.message, item.created_at));
      if (item.status === "done" && item.reply) {
        fragment.appendChild(themBubble(item.source, item.reply, item.replied_at));
      } else if (item.source === "pickle") {
        fragment.appendChild(pendingNote("피클AI가 5분 안에 확인해 답합니다."));
      } else {
        fragment.appendChild(pendingNote("메타 뮤즈가 60초 안에 답합니다."));
      }
    });
    thread.appendChild(fragment);
    if (wasNearBottom) scrollToBottom(document.scrollingElement || document.body);
  }

  function renderRoom(items) {
    const thread = els.roomThread;
    const page = document.scrollingElement || document.body;
    const wasNearBottom = nearBottom(page);
    thread.textContent = "";
    if (!items.length) {
      thread.appendChild(empty("회의를 켜면 피클과 뮤즈의 대화가 여기에 쌓입니다."));
      return;
    }
    const fragment = document.createDocumentFragment();
    items.forEach((item) => {
      const max = Number(item.max_turns || 1);
      const index = Number(item.turn_index || 1);
      const isMeeting = max >= 2;

      if (!isMeeting) {
        fragment.appendChild(userBubble(item.message, item.created_at));
      } else if (index === 1) {
        // 1턴은 사람의 지시: 머리말을 떼고 주제 원문만 노란 말풍선으로
        fragment.appendChild(userBubble(splitMessage(item.message).topic, item.created_at));
      } else if (!state.tidy) {
        // 2턴 이후 중계문은 노란 말풍선 대신 가운데 한 줄 배지로 접는다
        const label = item.status === "done" ? "전달 완료" : "전달 중";
        fragment.appendChild(
          badge("🤝 회의 " + index + "/" + max + " · " + (SOURCE_LABEL[item.source] || "상대") + "에게 " + label)
        );
      }

      if (item.reply) {
        fragment.appendChild(themBubble(item.source, item.reply, item.replied_at));
      }
    });
    thread.appendChild(fragment);
    if (wasNearBottom) scrollToBottom(page);
  }

  // ----------------------------------------------------------------- 폴링
  async function ackUnseen(items) {
    for (const item of items) {
      if (!item || item.status !== "done" || item.acked) continue;
      if (state.ackInFlight.has(item.id) || state.ackDone.has(item.id)) continue;
      state.ackInFlight.add(item.id);
      try {
        await api("/api/muse-chat/ack", { method: "POST", body: { id: item.id } });
        state.ackDone.add(item.id);
      } catch (error) {
        /* 다음 폴링에서 다시 시도한다 */
      } finally {
        state.ackInFlight.delete(item.id);
      }
    }
  }

  async function refreshDesk() {
    if (!state.session || state.busyDesk) return;
    state.busyDesk = true;
    try {
      const source = state.target === "pickle" ? "pickle" : "web";
      const data = await api(
        "/api/muse-chat/pending?source=" + encodeURIComponent(source) + "&status=all&limit=50"
      );
      // 회의 턴은 채팅방에서 보여 주므로 지시 탭에는 1회 질문만 남긴다
      const items = (Array.isArray(data.items) ? data.items : []).filter(
        (item) => Number(item.max_turns || 1) === 1
      );
      renderDesk(items);
      els.deskStamp.textContent = "방금 확인 " + clockText();
      await ackUnseen(items);
    } catch (error) {
      handleError(error);
    } finally {
      state.busyDesk = false;
    }
  }

  async function refreshRoom() {
    if (!state.session || state.busyRoom) return;
    state.busyRoom = true;
    try {
      const data = await api("/api/agent-chat/feed?limit=100");
      const items = Array.isArray(data.items) ? data.items : [];
      renderRoom(items);
      // 화면에 띄운 답장은 확인 처리한다 (보관 한도 안에서 오래된 항목이 정리되도록)
      await ackUnseen(items);
    } catch (error) {
      handleError(error);
    } finally {
      state.busyRoom = false;
    }
  }

  function handleError(error) {
    if (!error || error.message === "unauthorized") return;
    if (error.message === "relay_unreachable") {
      showNotice("릴레이에 연결하지 못했어요. 무료 서버는 첫 요청에 30~60초 걸릴 수 있습니다.");
      return;
    }
    if (error.status === 429) {
      showNotice("요청이 너무 잦았어요. 잠시 뒤에 다시 시도해 주세요.");
      return;
    }
    if (error.message === "relay_not_configured") {
      showNotice("config.js 의 RELAY_BASE_URL 이 비어 있습니다.");
      return;
    }
    showNotice("문제가 생겼어요: " + error.message);
  }

  // --------------------------------------------------------------- 보내기
  async function sendDesk(event) {
    event.preventDefault();
    const text = els.deskInput.value.trim();
    if (!text || !state.session) return;
    els.deskSend.disabled = true;
    try {
      await api("/api/muse-chat/send", {
        method: "POST",
        body: {
          message: text,
          source: state.target === "pickle" ? "pickle" : "web",
          meeting_turns: 1,
        },
      });
      els.deskInput.value = "";
      await refreshDesk();
    } catch (error) {
      handleError(error);
    } finally {
      els.deskSend.disabled = false;
    }
  }

  async function sendRoom(event) {
    event.preventDefault();
    const text = els.roomInput.value.trim();
    if (!text || !state.session) return;
    const meeting = state.mode === "meeting";
    els.roomSend.disabled = true;
    try {
      const body = meeting
        ? { message: text, meeting_turns: state.turns }
        : { message: text, source: "agent-room", meeting_turns: 1 };
      await api("/api/muse-chat/send", { method: "POST", body });
      els.roomInput.value = "";
      state.ackDone.clear();
      await refreshRoom();
    } catch (error) {
      handleError(error);
    } finally {
      els.roomSend.disabled = false;
    }
  }

  // --------------------------------------------------------------- 구글 로그인
  function startGoogle(attempt = 0) {
    if (!window.google || !google.accounts || !google.accounts.id) {
      if (attempt < 40) {
        setTimeout(() => startGoogle(attempt + 1), 250);
      } else {
        showLoginError("구글 로그인 스크립트를 불러오지 못했어요. 새로고침해 주세요.");
      }
      return;
    }
    google.accounts.id.initialize({
      client_id: CLIENT_ID,
      callback: onCredential,
      auto_select: false,
      cancel_on_tap_outside: true,
      locale: "ko",
    });
    google.accounts.id.renderButton($("#gsi-button"), {
      type: "standard",
      theme: "filled_black",
      size: "large",
      shape: "pill",
      text: "signin_with",
      logo_alignment: "left",
      width: 260,
      locale: "ko",
    });
  }

  async function onCredential(response) {
    if (!response || !response.credential) return;
    els.error.hidden = true;
    try {
      const reply = await fetch(RELAY + "/api/auth/google", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ credential: response.credential }),
      });
      let body = {};
      try {
        body = await reply.json();
      } catch (error) {
        body = {};
      }
      if (!reply.ok) {
        const detail = body && body.detail ? String(body.detail) : "로그인 실패 (HTTP " + reply.status + ")";
        showLoginError(LOGIN_ERRORS[detail] || detail);
        return;
      }
      saveSession({
        token: body.session_token,
        email: body.email,
        expiresAt: body.expires_at,
      });
      enterOffice();
    } catch (error) {
      showLoginError("릴레이에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.");
    }
  }

  // --------------------------------------------------------------- 이벤트
  function bindEvents() {
    $$(".tab").forEach((button) => {
      button.addEventListener("click", () => showTab(button.dataset.tab));
    });

    els.logout.addEventListener("click", () => logout(""));

    $$(".pill[data-target]").forEach((button) => {
      button.addEventListener("click", () => {
        state.target = button.dataset.target;
        $$(".pill[data-target]").forEach((other) => other.classList.toggle("is-active", other === button));
        refreshDesk();
      });
    });

    $$(".mode-btn").forEach((button) => {
      button.addEventListener("click", () => {
        state.mode = button.dataset.mode;
        $$(".mode-btn").forEach((other) => other.classList.toggle("is-active", other === button));
        els.turns.hidden = state.mode !== "meeting";
      });
    });

    $$(".turn").forEach((button) => {
      button.addEventListener("click", () => {
        state.turns = Number(button.dataset.turns) || 4;
        try {
          sessionStorage.setItem(TURNS_KEY, String(state.turns));
        } catch (error) {
          /* 무시 */
        }
        markTurns();
      });
    });

    els.tidy.addEventListener("click", () => {
      state.tidy = !state.tidy;
      els.tidy.textContent = state.tidy ? "↩️ 되돌리기" : "🧹 정리";
      refreshRoom();
    });

    els.deskForm.addEventListener("submit", sendDesk);
    els.roomForm.addEventListener("submit", sendRoom);

    // 모바일 키보드에서 Enter 는 줄바꿈, 전송은 버튼으로
    [els.deskInput, els.roomInput].forEach((area) => {
      area.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          area.form.requestSubmit();
        }
      });
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") refreshActive();
    });
  }

  function markTurns() {
    $$(".turn").forEach((button) => {
      const active = Number(button.dataset.turns) === state.turns;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  // --------------------------------------------------------------- 시작
  function init() {
    els.login = $("#login");
    els.office = $("#office");
    els.error = $("#login-error");
    els.setup = $("#setup-note");
    els.gsi = $("#gsi-button");
    els.me = $("#me");
    els.logout = $("#logout");
    els.paneDesk = $("#pane-desk");
    els.paneRoom = $("#pane-room");
    els.deskForm = $("#desk-form");
    els.deskInput = $("#desk-input");
    els.deskSend = els.deskForm.querySelector(".send");
    els.deskThread = $("#desk-thread");
    els.deskStamp = $("#desk-stamp");
    els.roomForm = $("#room-form");
    els.roomInput = $("#room-input");
    els.roomSend = els.roomForm.querySelector(".send");
    els.roomThread = $("#room-thread");
    els.turns = $("#turns");
    els.tidy = $("#tidy");
    els.notice = $("#notice");

    markTurns();

    bindEvents();

    if (!RELAY || !CLIENT_ID) {
      showLoginSetup();
      return;
    }

    const session = loadSession();
    if (session) {
      state.session = session;
      enterOffice();
    } else {
      showLogin();
      startGoogle();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
