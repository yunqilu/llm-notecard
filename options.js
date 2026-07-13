const DEFAULT_TEMPLATE =
  "请用最简单、最通俗的方式解释：{{term}}\n\n要求：不超过80字，不要分点，不要客套话，直接给出解释。";
const DEFAULT_MODEL = "claude-haiku-4-5-20251001";

const apiKeyEl = document.getElementById("apiKey");
const apiBaseUrlEl = document.getElementById("apiBaseUrl");
const modelEl = document.getElementById("model");
const templateEl = document.getElementById("template");
const statusEl = document.getElementById("status");
const saveEl = document.getElementById("save");

const syncServerUrlEl = document.getElementById("syncServerUrl");
const syncTokenEl = document.getElementById("syncToken");
const saveSyncEl = document.getElementById("saveSync");
const testSyncEl = document.getElementById("testSync");
const syncStatusEl = document.getElementById("syncStatus");

chrome.storage.sync.get(
  ["apiKey", "apiBaseUrl", "model", "template", "syncServerUrl", "syncToken"],
  (data) => {
    apiKeyEl.value = data.apiKey || "";
    apiBaseUrlEl.value = data.apiBaseUrl || "";
    modelEl.value = data.model || DEFAULT_MODEL;
    templateEl.value = data.template || DEFAULT_TEMPLATE;
    syncServerUrlEl.value = data.syncServerUrl || "";
    syncTokenEl.value = data.syncToken || "";
  }
);

saveEl.addEventListener("click", () => {
  const base = apiBaseUrlEl.value.trim().replace(/\/+$/, "");

  const doSave = () =>
    chrome.storage.sync.set(
      {
        apiKey: apiKeyEl.value.trim(),
        apiBaseUrl: base,
        model: modelEl.value,
        template: templateEl.value.trim() || DEFAULT_TEMPLATE,
      },
      () => {
        statusEl.textContent = base
          ? `已保存，API 请求将发往 ${base}`
          : "已保存，使用官方 api.anthropic.com";
        setTimeout(() => (statusEl.textContent = ""), 2500);
      }
    );

  // 官方域名在 manifest 里已有固定权限，留空或填官方地址都不需要额外授权
  if (!base || base === "https://api.anthropic.com") {
    doSave();
    return;
  }

  let origin;
  try {
    origin = new URL(base).origin + "/*";
  } catch (e) {
    statusEl.textContent = "中转站地址格式不对，需要类似 https://gpt-agent.cc";
    return;
  }

  // must run inside this click handler's user gesture
  chrome.permissions.request({ origins: [origin] }, (granted) => {
    if (!granted) {
      statusEl.textContent = "没有授予访问该中转站的权限，已保存但请求会失败";
      doSave();
      return;
    }
    doSave();
  });
});

function setSyncStatus(text, ok) {
  syncStatusEl.textContent = text;
  syncStatusEl.style.color = ok ? "#4a8a4a" : "#b3261e";
}

saveSyncEl.addEventListener("click", () => {
  const url = syncServerUrlEl.value.trim().replace(/\/+$/, "");
  const token = syncTokenEl.value.trim();

  const persist = () =>
    chrome.storage.sync.set({ syncServerUrl: url, syncToken: token }, () => {
      setSyncStatus("已保存同步设置", true);
    });

  if (!url) {
    chrome.storage.sync.set({ syncServerUrl: "", syncToken: token }, () => {
      setSyncStatus("已清空同步服务器地址，仅使用本地存储", true);
    });
    return;
  }

  let origin;
  try {
    origin = new URL(url).origin + "/*";
  } catch (e) {
    setSyncStatus("地址格式不对，需要类似 http://1.2.3.4:8787", false);
    return;
  }

  // must run inside this click handler's user gesture
  chrome.permissions.request({ origins: [origin] }, (granted) => {
    if (!granted) {
      setSyncStatus("没有授予访问该地址的权限，同步不会生效", false);
      return;
    }
    persist();
  });
});

testSyncEl.addEventListener("click", () => {
  setSyncStatus("测试中…", true);
  chrome.runtime.sendMessage({ type: "CTE_SYNC_HEALTH" }, (resp) => {
    if (chrome.runtime.lastError) {
      setSyncStatus(chrome.runtime.lastError.message, false);
      return;
    }
    if (resp && resp.ok) {
      setSyncStatus("连接成功", true);
    } else {
      setSyncStatus((resp && resp.error) || "连接失败", false);
    }
  });
});
