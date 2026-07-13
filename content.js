(function () {
  const MAX_RECORDS_PER_CONV = 200;
  const MAX_RESPONSE_CHARS = 6000;
  const COMPRESS_THRESHOLD = 800; // gzip responses longer than this before storing
  const RESTORE_MAX_ATTEMPTS = 20;

  const STATE = {
    counter: 0,
    highlights: new Map(), // session id -> entry
    textCache: new Map(), // normalized term -> {status, text}
    conv: null,
    stored: [], // persisted records not yet located in the DOM: {term, response, ts, occurrence, thread}
    restoreTimer: null,
    restoreAttempts: 0,
    filesMeta: null, // {count, updated} of the rolling file summary for this conversation
    seenFiles: new Set(), // dedupe uploaded files: conv|name|size|mtime
  };

  let card = null;
  let hideTimer = null;
  let sidebar = null;
  let persistTimer = null;

  function normalize(t) {
    return t.trim().replace(/\s+/g, " ");
  }

  function isInsideExcluded(el) {
    return !!el.closest(
      '.cte-card, .cte-highlight, .cte-sidebar, textarea, [contenteditable="true"], input'
    );
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  // ---------- minimal markdown -> html (rendered lazily, only when a card is shown) ----------

  function splitTableRow(line) {
    let t = line.trim();
    if (t.startsWith("|")) t = t.slice(1);
    if (t.endsWith("|")) t = t.slice(0, -1);
    return t.split("|").map((c) => c.trim());
  }

  function isBlockStart(line) {
    return (
      /^```/.test(line) ||
      /^#{1,6}\s+/.test(line) ||
      /^(-{3,}|\*{3,}|_{3,})\s*$/.test(line) ||
      /^>\s?/.test(line) ||
      /^\s*[-*+]\s+/.test(line) ||
      /^\s*\d+[.)]\s+/.test(line) ||
      /\|/.test(line)
    );
  }

  function inlineFormat(text) {
    let t = escapeHtml(text);
    t = t.replace(/`([^`]+)`/g, "<code>$1</code>");
    t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    t = t.replace(/__([^_]+)__/g, "<strong>$1</strong>");
    t = t.replace(/\*([^*]+)\*/g, "<em>$1</em>");
    t = t.replace(
      /\[([^\]]+)\]\(([^)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
    );
    return t;
  }

  function renderMarkdown(md) {
    const lines = String(md).replace(/\r\n/g, "\n").split("\n");
    let html = "";
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (/^\s*$/.test(line)) {
        i++;
        continue;
      }

      if (/^```/.test(line)) {
        i++;
        const code = [];
        while (i < lines.length && !/^```/.test(lines[i])) {
          code.push(lines[i]);
          i++;
        }
        i++;
        html += `<pre class="cte-pre"><code>${escapeHtml(code.join("\n"))}</code></pre>`;
        continue;
      }

      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        const level = Math.min(heading[1].length + 2, 6);
        html += `<h${level} class="cte-h">${inlineFormat(heading[2])}</h${level}>`;
        i++;
        continue;
      }

      if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        html += '<hr class="cte-hr">';
        i++;
        continue;
      }

      if (
        /\|/.test(line) &&
        i + 1 < lines.length &&
        /^\s*\|?[\s:\-|]+\|?\s*$/.test(lines[i + 1]) &&
        /-/.test(lines[i + 1])
      ) {
        const headerCells = splitTableRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && /\|/.test(lines[i]) && lines[i].trim() !== "") {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        html +=
          '<div class="cte-table-wrap"><table class="cte-table"><thead><tr>' +
          headerCells.map((c) => `<th>${inlineFormat(c)}</th>`).join("") +
          "</tr></thead><tbody>" +
          rows
            .map(
              (r) =>
                "<tr>" + r.map((c) => `<td>${inlineFormat(c)}</td>`).join("") + "</tr>"
            )
            .join("") +
          "</tbody></table></div>";
        continue;
      }

      if (/^>\s?/.test(line)) {
        const quote = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          quote.push(lines[i].replace(/^>\s?/, ""));
          i++;
        }
        html += `<blockquote class="cte-quote">${inlineFormat(quote.join(" "))}</blockquote>`;
        continue;
      }

      if (/^\s*[-*+]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
          i++;
        }
        html +=
          '<ul class="cte-ul">' +
          items.map((it) => `<li>${inlineFormat(it)}</li>`).join("") +
          "</ul>";
        continue;
      }

      if (/^\s*\d+[.)]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ""));
          i++;
        }
        html +=
          '<ol class="cte-ol">' +
          items.map((it) => `<li>${inlineFormat(it)}</li>`).join("") +
          "</ol>";
        continue;
      }

      const para = [];
      while (i < lines.length && lines[i].trim() !== "" && !isBlockStart(lines[i])) {
        para.push(lines[i]);
        i++;
      }
      if (para.length) {
        html += `<p class="cte-p">${inlineFormat(para.join(" "))}</p>`;
      } else {
        i++;
      }
    }
    return html;
  }

  // ---------- gzip helpers (CompressionStream, Chrome 80+) ----------

  async function gzipB64(str) {
    const stream = new Blob([str]).stream().pipeThrough(new CompressionStream("gzip"));
    const buf = new Uint8Array(await new Response(stream).arrayBuffer());
    let bin = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < buf.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, buf.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }

  async function gunzipB64(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const stream = new Blob([bytes])
      .stream()
      .pipeThrough(new DecompressionStream("gzip"));
    return await new Response(stream).text();
  }

  // ---------- conversation identity ----------

  function getConversationId() {
    const m = location.pathname.match(/\/chat\/([a-zA-Z0-9-]+)/);
    if (m) return m[1];
    return "page:" + (location.pathname.replace(/[^a-zA-Z0-9-]/g, "_").slice(0, 60) || "root");
  }

  function localKey(conv) {
    return "cte:v1:" + conv;
  }

  // ---------- local persistence (chrome.storage.local, compressed) ----------

  function schedulePersist() {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(persistNow, 800);
  }

  async function persistNow() {
    persistTimer = null;
    const conv = STATE.conv;
    const byTerm = new Map();
    STATE.stored.forEach((r) => byTerm.set(r.term, r));
    STATE.highlights.forEach((e) => {
      if (e.status === "done") {
        byTerm.set(e.text, {
          term: e.text,
          response: e.response,
          ts: e.ts || Date.now(),
          occurrence: e.occurrence || 0,
          thread: (e.thread || []).filter((t) => t.a && !t.error).slice(-10),
        });
      }
    });
    const records = [...byTerm.values()]
      .sort((a, b) => (b.ts || 0) - (a.ts || 0))
      .slice(0, MAX_RECORDS_PER_CONV);

    const packed = [];
    for (const r of records) {
      const resp = (r.response || "").slice(0, MAX_RESPONSE_CHARS);
      const item = { term: r.term, ts: r.ts || 0, occurrence: r.occurrence || 0 };
      if (r.thread && r.thread.length) item.thread = r.thread;
      if (resp.length > COMPRESS_THRESHOLD) {
        try {
          item.zresp = await gzipB64(resp);
        } catch (_) {
          item.resp = resp;
        }
      } else {
        item.resp = resp;
      }
      packed.push(item);
    }
    if (conv !== STATE.conv) return; // conversation switched while compressing
    chrome.storage.local.set({
      [localKey(conv)]: { updated: Date.now(), records: packed },
    });
  }

  function sendMessageAsync(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) resolve(null);
          else resolve(resp);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  async function loadPersisted(conv) {
    const key = localKey(conv);
    const obj = await chrome.storage.local.get(key);
    const rec = obj[key];
    const byTerm = new Map();

    if (rec && Array.isArray(rec.records)) {
      for (const item of rec.records) {
        let response = item.resp || "";
        if (item.zresp) {
          try {
            response = await gunzipB64(item.zresp);
          } catch (_) {
            continue;
          }
        }
        if (!item.term || !response) continue;
        byTerm.set(item.term, {
          term: item.term,
          response,
          ts: item.ts || 0,
          occurrence: item.occurrence || 0,
          thread: Array.isArray(item.thread) ? item.thread : [],
        });
      }
    }

    // merge from sync server if configured; newer timestamp wins
    const remote = await sendMessageAsync({
      type: "CTE_SYNC_GET",
      conversationId: conv,
    });
    if (remote && remote.ok && Array.isArray(remote.records)) {
      for (const r of remote.records) {
        if (!r || !r.term || !r.response) continue;
        const prev = byTerm.get(r.term);
        if (!prev || (r.ts || 0) > (prev.ts || 0)) {
          byTerm.set(r.term, {
            term: r.term,
            response: r.response,
            ts: r.ts || 0,
            occurrence: r.occurrence || 0,
            thread: Array.isArray(r.thread) ? r.thread : [],
          });
        }
      }
    }
    return [...byTerm.values()];
  }

  function syncPut(entry) {
    sendMessageAsync({
      type: "CTE_SYNC_PUT",
      conversationId: STATE.conv,
      record: {
        term: entry.text,
        response: entry.response,
        ts: entry.ts || Date.now(),
        occurrence: entry.occurrence || 0,
        thread: (entry.thread || []).filter((t) => t.a && !t.error).slice(-10),
        url: location.href,
      },
    });
  }

  function syncDelete(term) {
    sendMessageAsync({
      type: "CTE_SYNC_DELETE",
      conversationId: STATE.conv,
      term,
    });
  }

  // ---------- clipboard ----------

  const COPY_ICON =
    '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm0 16H8V7h11v14z"/></svg>';
  const CHECK_ICON =
    '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z"/></svg>';
  const SEND_ICON =
    '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M2 21l21-9L2 3v7l15 2-15 2v7z"/></svg>';

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    } else {
      fallbackCopy(text);
    }
  }

  function fallbackCopy(text) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
    } catch (e) {
      /* noop */
    }
    ta.remove();
  }

  // ---------- floating card ----------

  function ensureCard() {
    if (card) return card;
    card = document.createElement("div");
    card.className = "cte-card";
    card.addEventListener("mouseenter", cancelHide);
    card.addEventListener("mouseleave", scheduleHide);
    card.addEventListener("click", (e) => {
      const entry = STATE.highlights.get(card.dataset.cteId);
      if (!entry) return;
      const copyBtn = e.target.closest(".cte-copy");
      if (copyBtn) {
        if (entry.status !== "done") return;
        copyText(entry.response);
        copyBtn.innerHTML = CHECK_ICON;
        copyBtn.classList.add("cte-copied");
        setTimeout(() => {
          copyBtn.innerHTML = COPY_ICON;
          copyBtn.classList.remove("cte-copied");
        }, 1200);
        return;
      }
      if (e.target.closest(".cte-ask-send")) {
        submitFollowup(entry);
      }
    });
    // Enter in the follow-up input sends; stop propagation so claude.ai
    // global hotkeys never see keystrokes typed into the card
    card.addEventListener("keydown", (e) => {
      if (!e.target.closest(".cte-ask-input")) return;
      e.stopPropagation();
      if (e.key === "Enter") {
        const entry = STATE.highlights.get(card.dataset.cteId);
        if (entry) submitFollowup(entry);
      }
    });
    // double-click on the card deletes the entry (highlight + sidebar + storage);
    // the follow-up input row is excluded so double-click-to-select-word still works there
    card.addEventListener("dblclick", (e) => {
      if (e.target.closest(".cte-ask")) return;
      e.preventDefault();
      e.stopPropagation();
      const id = card.dataset.cteId;
      if (id) removeEntry(id, true);
    });
    document.body.appendChild(card);
    return card;
  }

  function cancelHide() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function scheduleHide() {
    cancelHide();
    hideTimer = setTimeout(() => {
      if (!card) return;
      // keep the card open while the user is typing a follow-up
      if (card.contains(document.activeElement)) {
        scheduleHide();
        return;
      }
      card.style.display = "none";
    }, 200);
  }

  function renderCardContent(entry) {
    const c = ensureCard();
    c.dataset.cteId = entry.id;
    let body;
    if (entry.status === "pending") {
      body = `<div class="cte-loading"><span class="cte-spinner"></span>正在请求简明解释…</div>`;
    } else if (entry.status === "error") {
      body = `<div class="cte-error">${escapeHtml(entry.response)}</div>`;
    } else {
      body = renderMarkdown(entry.response);
    }
    const copyBtn =
      entry.status === "done"
        ? `<span class="cte-copy" title="复制解释">${COPY_ICON}</span>`
        : "";

    let threadHtml = "";
    if (entry.thread && entry.thread.length) {
      threadHtml =
        '<div class="cte-thread">' +
        entry.thread
          .map((t) => {
            let a;
            if (t.a == null) {
              a = `<div class="cte-loading"><span class="cte-spinner"></span>思考中…</div>`;
            } else if (t.error) {
              a = `<div class="cte-error">${escapeHtml(t.a)}</div>`;
            } else {
              a = renderMarkdown(t.a);
            }
            return `<div class="cte-thread-q">${escapeHtml(t.q)}</div><div class="cte-thread-a">${a}</div>`;
          })
          .join("") +
        "</div>";
    }

    const askHtml =
      entry.status === "done"
        ? `<div class="cte-ask"><input class="cte-ask-input" type="text" placeholder="就这个词继续追问…" maxlength="500"><span class="cte-ask-send" title="发送追问">${SEND_ICON}</span></div>`
        : "";

    const filesHint =
      STATE.filesMeta && STATE.filesMeta.count
        ? ` · 背景含${STATE.filesMeta.count}个文件的摘要`
        : "";

    c.innerHTML = `
      <div class="cte-card-header">
        <span class="cte-term">${escapeHtml(entry.text)}</span>
        <span class="cte-header-actions">
          ${copyBtn}
          <span class="cte-badge">侧线解释</span>
        </span>
      </div>
      <div class="cte-body">${body}${threadHtml}</div>
      ${askHtml}
      <div class="cte-card-hint">双击卡片删除此条${filesHint}</div>
    `;
  }

  function positionCardNear(rect) {
    const c = ensureCard();
    c.style.display = "block";
    c.style.visibility = "hidden";
    const cardRect = c.getBoundingClientRect();
    let top = rect.bottom + window.scrollY + 8;
    let left = rect.left + window.scrollX;

    if (rect.bottom + cardRect.height + 8 > window.innerHeight) {
      top = rect.top + window.scrollY - cardRect.height - 8;
    }
    const viewportRight = window.scrollX + window.innerWidth;
    if (left + cardRect.width > viewportRight) {
      left = viewportRight - cardRect.width - 8;
    }
    if (left < window.scrollX + 8) left = window.scrollX + 8;

    c.style.top = top + "px";
    c.style.left = left + "px";
    c.style.visibility = "visible";
  }

  function showCardForEntry(entry, rect) {
    cancelHide();
    renderCardContent(entry);
    positionCardNear(rect);
  }

  function refreshCardIfShown(entry) {
    if (card && card.style.display !== "none" && card.dataset.cteId === entry.id) {
      renderCardContent(entry);
    }
  }

  // ---------- page highlight overlay ----------

  function createOverlayEl(entry, rect) {
    const div = document.createElement("div");
    div.className = "cte-highlight";
    div.dataset.cteId = entry.id;
    div.style.left = rect.left + window.scrollX + "px";
    div.style.top = rect.top + window.scrollY + "px";
    div.style.width = rect.width + "px";
    div.style.height = rect.height + "px";

    div.addEventListener("mouseenter", () => {
      showCardForEntry(entry, div.getBoundingClientRect());
    });
    div.addEventListener("mouseleave", scheduleHide);
    div.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      removeEntry(entry.id, true);
    });

    document.body.appendChild(div);
    return div;
  }

  function flashEntry(entry) {
    entry.overlayEls.forEach((el) => {
      el.classList.add("cte-pulse");
      setTimeout(() => el.classList.remove("cte-pulse"), 1200);
    });
  }

  function scrollToEntry(entry) {
    if (!entry.range || !document.contains(entry.range.startContainer)) return;
    const rect = entry.range.getBoundingClientRect();
    const target = rect.top + window.scrollY - window.innerHeight * 0.3;
    window.scrollTo({ top: Math.max(target, 0), behavior: "smooth" });
    setTimeout(() => flashEntry(entry), 350);
  }

  // ---------- right-hand sidebar stack ----------

  function ensureSidebar() {
    if (sidebar) return sidebar;
    sidebar = document.createElement("div");
    sidebar.className = "cte-sidebar";
    document.body.appendChild(sidebar);
    return sidebar;
  }

  function createSidebarTab(entry) {
    const sb = ensureSidebar();
    const tab = document.createElement("div");
    tab.className = "cte-tab";
    tab.dataset.cteId = entry.id;

    const label = document.createElement("span");
    label.className = "cte-tab-label";
    label.textContent = entry.text;
    tab.appendChild(label);

    const preview = document.createElement("div");
    preview.className = "cte-tab-preview";
    tab.appendChild(preview);

    tab.addEventListener("click", (e) => {
      e.stopPropagation();
      scrollToEntry(entry);
    });

    sb.appendChild(tab);
    entry.sidebarEl = tab;
    entry.previewEl = preview;
    renderSidebarPreview(entry);
    return tab;
  }

  function renderSidebarPreview(entry) {
    if (!entry.previewEl) return;
    let snippet;
    if (entry.status === "pending") snippet = "正在请求解释…";
    else if (entry.status === "error") snippet = entry.response;
    else snippet = entry.response.replace(/[#*`>|-]/g, "").trim();
    if (snippet.length > 90) snippet = snippet.slice(0, 90) + "…";

    entry.previewEl.innerHTML = `
      <div class="cte-tab-term">${escapeHtml(entry.text)}</div>
      <div class="cte-tab-snippet">${escapeHtml(snippet)}</div>
    `;
    entry.sidebarEl.classList.toggle("cte-tab-error", entry.status === "error");
  }

  function updateSidebarPositions() {
    const docHeight = Math.max(
      document.documentElement.scrollHeight,
      document.body ? document.body.scrollHeight : 0,
      1
    );
    const items = [];
    STATE.highlights.forEach((entry) => {
      if (
        !entry.sidebarEl ||
        !entry.range ||
        !document.contains(entry.range.startContainer)
      )
        return;
      const rect = entry.range.getBoundingClientRect();
      const docTop = rect.top + window.scrollY;
      const ratio = Math.min(Math.max(docTop / docHeight, 0), 1);
      items.push({ entry, top: ratio * (window.innerHeight - 44) + 8 });
    });
    // stack overlapping tabs downward so every collapsed label stays readable
    items.sort((a, b) => a.top - b.top);
    let prevBottom = -Infinity;
    const tabH = 26;
    for (const it of items) {
      let top = Math.max(it.top, prevBottom + 4);
      if (top > window.innerHeight - tabH - 8) top = window.innerHeight - tabH - 8;
      it.entry.sidebarEl.style.top = top + "px";
      prevBottom = top + tabH;
    }
  }

  // ---------- lifecycle ----------

  function repositionEntry(entry) {
    const alive = entry.range && document.contains(entry.range.startContainer);
    const rects = alive ? Array.from(entry.range.getClientRects()) : [];
    if (!alive || rects.length === 0) {
      // the anchor DOM node vanished (claude.ai re-rendered); keep the record and
      // let the restore loop try to relocate the text instead of losing it
      if (entry.status === "done" && !STATE.stored.some((r) => r.term === entry.text)) {
        STATE.stored.push({
          term: entry.text,
          response: entry.response,
          ts: entry.ts || Date.now(),
          occurrence: entry.occurrence || 0,
        });
        ensureRestoreLoop();
      }
      removeEntry(entry.id, false);
      return;
    }
    entry.overlayEls.forEach((el) => el.remove());
    entry.overlayEls = rects.map((r) => createOverlayEl(entry, r));
  }

  function repositionAll() {
    STATE.highlights.forEach((entry) => repositionEntry(entry));
    updateSidebarPositions();
  }

  function removeEntry(id, persist) {
    const entry = STATE.highlights.get(id);
    if (!entry) return;
    entry.overlayEls.forEach((el) => el.remove());
    if (entry.sidebarEl) entry.sidebarEl.remove();
    STATE.highlights.delete(id);
    if (card && card.dataset.cteId === id) {
      card.style.display = "none";
    }
    if (persist) {
      STATE.stored = STATE.stored.filter((r) => r.term !== entry.text);
      STATE.textCache.delete(entry.text);
      syncDelete(entry.text);
      schedulePersist();
    }
  }

  // ---------- text relocation (restore highlights after reload / re-render) ----------

  function escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function patternFor(term) {
    return new RegExp(term.split(/\s+/).map(escapeRegex).join("\\s+"), "g");
  }

  function buildTextIndex(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const p = n.parentElement;
        if (
          p &&
          p.closest(".cte-card, .cte-sidebar, .cte-highlight, script, style, textarea")
        ) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let text = "";
    const map = [];
    let node;
    while ((node = walker.nextNode())) {
      map.push({ node, start: text.length, end: text.length + node.nodeValue.length });
      text += node.nodeValue;
    }
    return { text, map };
  }

  function rangeFromOffsets(map, start, end) {
    let startRec = null;
    let endRec = null;
    for (const r of map) {
      if (!startRec && start >= r.start && start < r.end) startRec = r;
      if (end > r.start && end <= r.end) {
        endRec = r;
        break;
      }
    }
    if (!startRec || !endRec) return null;
    const range = document.createRange();
    range.setStart(startRec.node, start - startRec.start);
    range.setEnd(endRec.node, end - endRec.start);
    return range;
  }

  function computeOccurrence(range, term) {
    const idx = buildTextIndex(document.body);
    const sc = range.startContainer;
    let selStart = -1;
    if (sc.nodeType === Node.TEXT_NODE) {
      const rec = idx.map.find((r) => r.node === sc);
      if (rec) selStart = rec.start + range.startOffset;
    }
    if (selStart < 0) return 0;
    const re = patternFor(term);
    let occ = 0;
    let m;
    while ((m = re.exec(idx.text)) !== null) {
      if (m.index >= selStart) break;
      occ++;
    }
    return occ;
  }

  function restoreOne(record, idx) {
    for (const e of STATE.highlights.values()) {
      if (e.text === record.term) return true; // already on screen
    }
    const re = patternFor(record.term);
    let m;
    let occ = 0;
    let first = null;
    let found = null;
    while ((m = re.exec(idx.text)) !== null) {
      if (!first) first = m;
      if (occ === (record.occurrence || 0)) {
        found = m;
        break;
      }
      occ++;
    }
    if (!found) found = first; // occurrence shifted (page content changed) -> best effort
    if (!found) return false;

    const range = rangeFromOffsets(idx.map, found.index, found.index + found[0].length);
    if (!range) return false;
    const rects = Array.from(range.getClientRects());
    if (rects.length === 0) return false;

    const id = "cte-" + ++STATE.counter;
    const entry = {
      id,
      text: record.term,
      range,
      overlayEls: [],
      sidebarEl: null,
      previewEl: null,
      status: "done",
      response: record.response,
      ts: record.ts,
      occurrence: record.occurrence || 0,
      thread: Array.isArray(record.thread) ? record.thread : [],
      restored: true,
    };
    entry.overlayEls = rects.map((r) => createOverlayEl(entry, r));
    STATE.highlights.set(id, entry);
    STATE.textCache.set(record.term, { status: "done", text: record.response });
    createSidebarTab(entry);
    updateSidebarPositions();
    return true;
  }

  function tryRestoreAll() {
    if (STATE.stored.length === 0) return;
    const idx = buildTextIndex(document.body);
    STATE.stored = STATE.stored.filter((r) => !restoreOne(r, idx));
  }

  function ensureRestoreLoop() {
    if (STATE.restoreTimer) return;
    STATE.restoreAttempts = 0;
    tryRestoreAll();
    if (STATE.stored.length === 0) return;
    STATE.restoreTimer = setInterval(() => {
      STATE.restoreAttempts++;
      tryRestoreAll();
      if (STATE.stored.length === 0 || STATE.restoreAttempts >= RESTORE_MAX_ATTEMPTS) {
        clearInterval(STATE.restoreTimer);
        STATE.restoreTimer = null;
      }
    }, 1500);
  }

  // ---------- Context 1: the response message the selection belongs to ----------

  function getMessageContainer(el) {
    if (!el) return null;
    // known claude.ai message wrappers first; DOM class names change often,
    // so fall back to a size heuristic: the largest ancestor that still looks
    // like a single message rather than the whole thread
    const known = el.closest(
      '[data-testid="chat-message"], [data-test-render-count], .font-claude-message, [data-is-streaming]'
    );
    if (known) return known;
    let cur = el;
    let best = null;
    while (cur && cur !== document.body) {
      const len = (cur.textContent || "").length;
      if (len > 12000) break;
      if (len > 40) best = cur;
      cur = cur.parentElement;
    }
    return best;
  }

  function deriveContext1(entry) {
    const sc = entry.range && entry.range.startContainer;
    if (!sc || !document.contains(sc)) return "";
    const el = sc.nodeType === Node.TEXT_NODE ? sc.parentElement : sc;
    const container = getMessageContainer(el);
    if (!container) return "";
    return (container.textContent || "")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, 8000);
  }

  // ---------- Note Card follow-up thread ----------

  function submitFollowup(entry) {
    if (!card || entry.status !== "done") return;
    const input = card.querySelector(".cte-ask-input");
    if (!input) return;
    const question = input.value.trim();
    if (!question) return;
    const last = entry.thread[entry.thread.length - 1];
    if (last && last.a == null) return; // previous follow-up still in flight

    entry.thread.push({ q: question, a: null, ts: Date.now() });
    renderCardContent(entry); // re-render shows the pending spinner and clears the input

    chrome.runtime.sendMessage(
      {
        type: "CTE_FOLLOWUP",
        conversationId: STATE.conv,
        term: entry.text,
        response: entry.response,
        context1: deriveContext1(entry),
        thread: entry.thread.slice(0, -1).filter((t) => t.a && !t.error),
        question,
      },
      (resp) => {
        const item = entry.thread[entry.thread.length - 1];
        if (chrome.runtime.lastError) {
          item.a = chrome.runtime.lastError.message;
          item.error = true;
        } else if (resp && resp.ok) {
          item.a = resp.text;
        } else {
          item.a = (resp && resp.error) || "未知错误";
          item.error = true;
        }
        refreshCardIfShown(entry);
        if (!item.error) {
          schedulePersist();
          syncPut(entry);
        }
      }
    );
  }

  // ---------- Context 0: uploaded-file rolling summary (read-only tap) ----------

  function fileSig(file) {
    return STATE.conv + "|" + file.name + "|" + file.size + "|" + file.lastModified;
  }

  function blobToB64(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(",")[1] || "");
      r.onerror = reject;
      r.readAsDataURL(file);
    });
  }

  const TEXT_EXT_RE =
    /\.(txt|md|markdown|csv|tsv|json|jsonl|xml|html|css|js|ts|jsx|tsx|py|java|c|h|cpp|go|rs|rb|sh|sql|yml|yaml|toml|ini|log|tex)$/i;

  async function fileToPayload(file) {
    if (file.type === "application/pdf") {
      if (file.size > 4 * 1024 * 1024) return null; // keep runtime messages small
      return { kind: "pdf", dataB64: await blobToB64(file) };
    }
    if (/^image\//.test(file.type)) {
      if (file.size > 3 * 1024 * 1024) return null;
      return { kind: "image", mediaType: file.type, dataB64: await blobToB64(file) };
    }
    if (/^text\//.test(file.type) || TEXT_EXT_RE.test(file.name)) {
      if (file.size > 8 * 1024 * 1024) return null;
      const text = await file.text();
      return { kind: "text", text: text.slice(0, 50000) };
    }
    return null; // unsupported binary type; skip silently
  }

  async function handleUploadedFiles(fileList) {
    for (const file of Array.from(fileList || [])) {
      const sig = fileSig(file);
      if (STATE.seenFiles.has(sig)) continue;
      STATE.seenFiles.add(sig);
      let payload = null;
      try {
        payload = await fileToPayload(file);
      } catch (_) {
        /* unreadable file; skip */
      }
      if (!payload) continue;
      chrome.runtime.sendMessage({
        type: "CTE_FILE_COMPACT",
        conversationId: STATE.conv,
        fileName: file.name,
        ...payload,
      });
    }
  }

  function watchFileUploads() {
    // read-only taps; never preventDefault/stopPropagation, so claude.ai's own
    // upload flow is completely untouched
    document.addEventListener(
      "change",
      (e) => {
        const t = e.target;
        if (t && t.matches && t.matches('input[type="file"]') && t.files && t.files.length) {
          handleUploadedFiles(t.files);
        }
      },
      true
    );
    document.addEventListener(
      "drop",
      (e) => {
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
          handleUploadedFiles(e.dataTransfer.files);
        }
      },
      true
    );
    document.addEventListener(
      "paste",
      (e) => {
        if (e.clipboardData && e.clipboardData.files && e.clipboardData.files.length) {
          handleUploadedFiles(e.clipboardData.files);
        }
      },
      true
    );
  }

  async function loadFilesMeta(conv) {
    const key = "cte:files:" + conv;
    const obj = await chrome.storage.local.get(key);
    const data = obj[key];
    STATE.filesMeta = data ? { count: (data.files || []).length, updated: data.updated } : null;
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    const key = "cte:files:" + STATE.conv;
    if (changes[key]) {
      const data = changes[key].newValue;
      STATE.filesMeta = data
        ? { count: (data.files || []).length, updated: data.updated }
        : null;
    }
  });

  // ---------- explanation request (independent side channel) ----------

  function requestExplanation(entry) {
    const cached = STATE.textCache.get(entry.text);
    if (cached && cached.status !== "pending") {
      entry.status = cached.status;
      entry.response = cached.text;
      entry.ts = entry.ts || Date.now();
      refreshCardIfShown(entry);
      renderSidebarPreview(entry);
      if (entry.status === "done") schedulePersist();
      return;
    }

    STATE.textCache.set(entry.text, { status: "pending", text: null });
    chrome.runtime.sendMessage(
      {
        type: "CTE_EXPLAIN",
        text: entry.text,
        context1: deriveContext1(entry),
        conversationId: STATE.conv,
      },
      (resp) => {
      if (chrome.runtime.lastError) {
        entry.status = "error";
        entry.response = chrome.runtime.lastError.message;
        STATE.textCache.set(entry.text, { status: "error", text: entry.response });
      } else if (resp && resp.ok) {
        entry.status = "done";
        entry.response = resp.text;
        entry.ts = Date.now();
        STATE.textCache.set(entry.text, { status: "done", text: resp.text });
        schedulePersist();
        syncPut(entry);
      } else {
        entry.status = "error";
        entry.response = (resp && resp.error) || "未知错误";
        STATE.textCache.set(entry.text, { status: "error", text: entry.response });
      }
      refreshCardIfShown(entry);
      renderSidebarPreview(entry);
    });
  }

  // ---------- selection handling ----------

  function handleSelection() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;

    const rawText = sel.toString();
    const text = normalize(rawText);
    if (!text || text.length > 200) return;

    const anchorNode = sel.anchorNode;
    if (!anchorNode) return;
    const anchorEl =
      anchorNode.nodeType === Node.TEXT_NODE ? anchorNode.parentElement : anchorNode;
    if (!anchorEl || isInsideExcluded(anchorEl)) return;

    const range = sel.getRangeAt(0).cloneRange();
    const rects = Array.from(range.getClientRects());
    if (rects.length === 0) return;

    const id = "cte-" + ++STATE.counter;
    const entry = {
      id,
      text,
      range,
      overlayEls: [],
      sidebarEl: null,
      previewEl: null,
      status: "pending",
      response: null,
      ts: null,
      occurrence: computeOccurrence(range, text),
      thread: [],
    };
    entry.overlayEls = rects.map((r) => createOverlayEl(entry, r));
    STATE.highlights.set(id, entry);
    createSidebarTab(entry);
    updateSidebarPositions();

    requestExplanation(entry);
    sel.removeAllRanges();
  }

  // ---------- conversation switching (claude.ai is an SPA) ----------

  function resetSession() {
    STATE.highlights.forEach((entry) => {
      entry.overlayEls.forEach((el) => el.remove());
      if (entry.sidebarEl) entry.sidebarEl.remove();
    });
    STATE.highlights.clear();
    STATE.textCache.clear();
    STATE.stored = [];
    if (STATE.restoreTimer) {
      clearInterval(STATE.restoreTimer);
      STATE.restoreTimer = null;
    }
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (card) card.style.display = "none";
  }

  async function switchConversation(conv) {
    STATE.conv = conv;
    resetSession();
    loadFilesMeta(conv);
    const records = await loadPersisted(conv);
    if (conv !== STATE.conv) return; // switched again while loading
    STATE.stored = records;
    records.forEach((r) =>
      STATE.textCache.set(r.term, { status: "done", text: r.response })
    );
    ensureRestoreLoop();
  }

  // ---------- events ----------

  document.addEventListener("mouseup", (e) => {
    if (
      e.target &&
      e.target.classList &&
      e.target.classList.contains("cte-highlight")
    ) {
      return;
    }
    setTimeout(handleSelection, 0);
  });

  document.addEventListener("scroll", repositionAll, {
    capture: true,
    passive: true,
  });
  window.addEventListener("resize", repositionAll);

  // 1s tick: watch SPA navigation + keep sidebar aligned while replies stream in
  setInterval(() => {
    const conv = getConversationId();
    if (conv !== STATE.conv) {
      switchConversation(conv);
      return;
    }
    if (STATE.highlights.size > 0) updateSidebarPositions();
  }, 1000);

  watchFileUploads();
  switchConversation(getConversationId());
})();
