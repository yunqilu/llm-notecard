const DEFAULT_TEMPLATE = "请用最简单、最通俗的方式解释：{{term}}\n\n要求：不超过80字，不要分点，不要客套话，直接给出解释。";
const DEFAULT_MODEL = "claude-haiku-4-5-20251001";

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

  if (msg.type !== "CTE_EXPLAIN") return;

  (async () => {
    try {
      const { apiKey, model, template } = await chrome.storage.sync.get([
        "apiKey",
        "model",
        "template",
      ]);

      if (!apiKey) {
        sendResponse({
          ok: false,
          error: "尚未设置 Anthropic API Key，请点击扩展图标进行配置。",
        });
        return;
      }

      const prompt = (template || DEFAULT_TEMPLATE).replace(
        "{{term}}",
        msg.text
      );

      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify({
          model: model || DEFAULT_MODEL,
          max_tokens: 300,
          messages: [{ role: "user", content: prompt }],
        }),
      });

      if (!res.ok) {
        const errText = await res.text();
        sendResponse({
          ok: false,
          error: `API 请求失败 (${res.status})：${errText.slice(0, 200)}`,
        });
        return;
      }

      const data = await res.json();
      const text =
        (data.content || [])
          .map((block) => block.text || "")
          .join("")
          .trim() || "(无返回内容)";

      sendResponse({ ok: true, text });
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();

  return true; // keep the message channel open for the async sendResponse
});
