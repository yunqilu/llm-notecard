const DEFAULT_TEMPLATE = "请用最简单、最通俗的方式解释：{{term}}\n\n要求：不超过80字，不要分点，不要客套话，直接给出解释。";
const DEFAULT_MODEL = "claude-haiku-4-5-20251001";
const COMPACT_MODEL = "claude-haiku-4-5-20251001"; // file rolling-summary always uses Haiku
const CONTEXT1_MAX_CHARS = 8000;
const SUMMARY_MAX_CHARS = 2400;

async function getSyncConfig() {
  const { syncServerUrl, syncToken } = await chrome.storage.sync.get([
    "syncServerUrl",
    "syncToken",
  ]);
  return { syncServerUrl: (syncServerUrl || "").replace(/\/+$/, ""), syncToken };
}

function syncHeaders(token) {
  const headers = { "content-type": "application/json" };
  if (token) headers["authorization"] = `Bearer ${token}`;
  return headers;
}

// ---------- Claude API ----------

const OFFICIAL_API_BASE = "https://api.anthropic.com";

async function getApiBase() {
  const { apiBaseUrl } = await chrome.storage.sync.get(["apiBaseUrl"]);
  const base = (apiBaseUrl || "").trim().replace(/\/+$/, "");
  return base || OFFICIAL_API_BASE;
}

async function callClaude(apiKey, model, { system, messages, maxTokens }) {
  const body = { model, max_tokens: maxTokens || 500, messages };
  if (system) body.system = system;
  const base = await getApiBase();
  // 同时带 x-api-key 和 Bearer：官方用前者，多数中转站接受其一，双发兼容
  const res = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      authorization: `Bearer ${apiKey}`,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`API 请求失败 (${res.status})：${errText.slice(0, 200)}`);
  }
  const data = await res.json();
  return (
    (data.content || [])
      .map((block) => block.text || "")
      .join("")
      .trim() || "(无返回内容)"
  );
}

// ---------- context assembly ----------
// 顺序（spec）：Context2 划线词在预置 prompt 里最贴近指令 → Context1 所属回答原文全文 → Context0 文件滚动摘要（仅当存在）

function filesKey(conv) {
  return "cte:files:" + conv;
}

async function getFilesData(conv) {
  if (!conv) return null;
  const key = filesKey(conv);
  const obj = await chrome.storage.local.get(key);
  return obj[key] || null;
}

function buildPrompt(template, term, context1, filesSummary) {
  let prompt = (template || DEFAULT_TEMPLATE).replace("{{term}}", term);
  if (context1) {
    prompt +=
      "\n\n---\n【划线所属回答原文（直接背景，未压缩）】\n" +
      String(context1).slice(0, CONTEXT1_MAX_CHARS);
  }
  if (filesSummary) {
    prompt +=
      "\n\n---\n【本对话已上传文件的滚动摘要（背景补充）】\n" +
      String(filesSummary).slice(0, SUMMARY_MAX_CHARS);
  }
  return prompt;
}

async function handleExplain(msg) {
  const { apiKey, model, template } = await chrome.storage.sync.get([
    "apiKey",
    "model",
    "template",
  ]);
  if (!apiKey) {
    return { ok: false, error: "尚未设置 Anthropic API Key，请点击扩展图标进行配置。" };
  }
  const filesData = await getFilesData(msg.conversationId);
  const prompt = buildPrompt(
    template,
    msg.text,
    msg.context1,
    filesData && filesData.summary
  );
  try {
    const text = await callClaude(apiKey, model || DEFAULT_MODEL, {
      messages: [{ role: "user", content: prompt }],
      maxTokens: 500,
    });
    return { ok: true, text };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// ---------- Note Card 多轮追问 ----------
// 追问历史按原文全量附加（不压缩）；首轮 = 组装好的 context prompt + 已缓存的解释

async function handleFollowup(msg) {
  const { apiKey, model, template } = await chrome.storage.sync.get([
    "apiKey",
    "model",
    "template",
  ]);
  if (!apiKey) {
    return { ok: false, error: "尚未设置 Anthropic API Key。" };
  }
  const filesData = await getFilesData(msg.conversationId);
  const assembled = buildPrompt(
    template,
    msg.term,
    msg.context1,
    filesData && filesData.summary
  );
  const messages = [
    { role: "user", content: assembled },
    { role: "assistant", content: msg.response || "(无)" },
  ];
  for (const t of msg.thread || []) {
    if (t && t.q && t.a) {
      messages.push({ role: "user", content: String(t.q) });
      messages.push({ role: "assistant", content: String(t.a) });
    }
  }
  messages.push({ role: "user", content: String(msg.question || "").slice(0, 2000) });
  try {
    const text = await callClaude(apiKey, model || DEFAULT_MODEL, {
      messages,
      maxTokens: 800,
    });
    return { ok: true, text };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// ---------- file compact（Haiku 增量滚动摘要） ----------
// 同一会话的压缩请求串行执行，避免两个文件并发到达时互相覆盖摘要

const compactQueues = new Map();

function enqueueCompact(conv, job) {
  const prev = compactQueues.get(conv) || Promise.resolve();
  const next = prev.then(job, job);
  compactQueues.set(
    conv,
    next.catch(() => {})
  );
  return next;
}

async function compactFileJob(msg) {
  const { apiKey } = await chrome.storage.sync.get(["apiKey"]);
  if (!apiKey) return { ok: false, error: "尚未设置 API Key，文件摘要跳过。" };

  const conv = msg.conversationId;
  const key = filesKey(conv);
  const cur = (await chrome.storage.local.get(key))[key] || {
    summary: "",
    files: [],
    updated: 0,
  };
  if (cur.files.includes(msg.fileName)) {
    return { ok: true, skipped: "duplicate" };
  }

  const intro = cur.summary
    ? `这是此前上传文件的滚动摘要：\n${cur.summary}\n\n现在新增一个文件「${msg.fileName}」。请把新文件的关键内容合并进摘要，输出更新后的完整摘要。`
    : `用户上传了第一个文件「${msg.fileName}」。请为它生成一份滚动摘要。`;

  const content = [];
  if (msg.kind === "pdf") {
    content.push({
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: msg.dataB64 },
    });
    content.push({ type: "text", text: intro });
  } else if (msg.kind === "image") {
    content.push({
      type: "image",
      source: { type: "base64", media_type: msg.mediaType, data: msg.dataB64 },
    });
    content.push({ type: "text", text: intro });
  } else {
    content.push({
      type: "text",
      text: intro + "\n\n文件内容：\n" + String(msg.text || "").slice(0, 50000),
    });
  }

  try {
    const summary = await callClaude(apiKey, COMPACT_MODEL, {
      system:
        "你维护一份「本对话已上传文件」的滚动摘要，供后续解释术语时做背景。要求：合并旧摘要与新文件的要点，按文件名分段列出关键信息；总长不超过1200字；只输出摘要正文，不要任何前后缀说明。",
      messages: [{ role: "user", content }],
      maxTokens: 1500,
    });
    const data = {
      summary: summary.slice(0, SUMMARY_MAX_CHARS),
      files: cur.files.concat(msg.fileName).slice(-50),
      updated: Date.now(),
    };
    await chrome.storage.local.set({ [key]: data });

    // 锦上添花：异步备份到自建服务器，失败不影响本地
    (async () => {
      try {
        const { syncServerUrl, syncToken } = await getSyncConfig();
        if (!syncServerUrl) return;
        await fetch(`${syncServerUrl}/api/files/${encodeURIComponent(conv)}`, {
          method: "POST",
          headers: syncHeaders(syncToken),
          body: JSON.stringify(data),
        });
      } catch (_) {
        /* 云端备份失败可忽略 */
      }
    })();

    return { ok: true, count: data.files.length };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// ---------- message routing ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  if (msg.type === "CTE_SYNC_HEALTH") {
    (async () => {
      try {
        const { syncServerUrl, syncToken } = await getSyncConfig();
        if (!syncServerUrl) {
          sendResponse({ ok: false, error: "尚未配置同步服务器地址。" });
          return;
        }
        const res = await fetch(`${syncServerUrl}/health`, {
          headers: syncHeaders(syncToken),
        });
        sendResponse({ ok: res.ok, status: res.status });
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }

  if (msg.type === "CTE_SYNC_GET") {
    (async () => {
      try {
        const { syncServerUrl, syncToken } = await getSyncConfig();
        if (!syncServerUrl) {
          sendResponse({ ok: false, configured: false });
          return;
        }
        const res = await fetch(
          `${syncServerUrl}/api/terms/${encodeURIComponent(msg.conversationId)}`,
          { headers: syncHeaders(syncToken) }
        );
        if (!res.ok) {
          sendResponse({ ok: false, error: `同步服务器返回 ${res.status}` });
          return;
        }
        const records = await res.json();
        sendResponse({ ok: true, configured: true, records });
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }

  if (msg.type === "CTE_SYNC_PUT") {
    (async () => {
      try {
        const { syncServerUrl, syncToken } = await getSyncConfig();
        if (!syncServerUrl) {
          sendResponse({ ok: false, configured: false });
          return;
        }
        const res = await fetch(
          `${syncServerUrl}/api/terms/${encodeURIComponent(msg.conversationId)}`,
          {
            method: "POST",
            headers: syncHeaders(syncToken),
            body: JSON.stringify(msg.record),
          }
        );
        sendResponse({ ok: res.ok });
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }

  if (msg.type === "CTE_SYNC_DELETE") {
    (async () => {
      try {
        const { syncServerUrl, syncToken } = await getSyncConfig();
        if (!syncServerUrl) {
          sendResponse({ ok: false, configured: false });
          return;
        }
        const res = await fetch(
          `${syncServerUrl}/api/terms/${encodeURIComponent(
            msg.conversationId
          )}/${encodeURIComponent(msg.term)}`,
          { method: "DELETE", headers: syncHeaders(syncToken) }
        );
        sendResponse({ ok: res.ok });
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }

  if (msg.type === "CTE_EXPLAIN") {
    handleExplain(msg).then(sendResponse);
    return true;
  }

  if (msg.type === "CTE_FOLLOWUP") {
    handleFollowup(msg).then(sendResponse);
    return true;
  }

  if (msg.type === "CTE_FILE_COMPACT") {
    enqueueCompact(msg.conversationId, () => compactFileJob(msg)).then(sendResponse);
    return true;
  }
});
