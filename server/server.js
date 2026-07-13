// 划词解释同步服务端 — 零依赖 Node.js (>=18)
// 用法: AUTH_TOKEN=你的密码 PORT=8787 node server.js
//
// 存储:
//   DATA_DIR/<conversation>.json  机器可读的记录
//   DATA_DIR/docs/<conversation>.md  人类可读的 Markdown 文档(每次变更自动重建)

const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT || 8787);
const AUTH_TOKEN = process.env.AUTH_TOKEN || "";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DOCS_DIR = path.join(DATA_DIR, "docs");
const MAX_BODY = 1024 * 1024; // 1MB
const MAX_RECORDS = 500;

fs.mkdirSync(DOCS_DIR, { recursive: true });

function isValidConv(id) {
  return (
    typeof id === "string" &&
    /^[a-zA-Z0-9._:-]{1,100}$/.test(id) &&
    !id.endsWith(".files") // reserved suffix for the file-summary store
  );
}

function convFile(conv) {
  return path.join(DATA_DIR, conv + ".json");
}

function filesFile(conv) {
  return path.join(DATA_DIR, conv + ".files.json");
}

function readFilesData(conv) {
  try {
    return JSON.parse(fs.readFileSync(filesFile(conv), "utf8"));
  } catch (_) {
    return null;
  }
}

function docFile(conv) {
  return path.join(DOCS_DIR, conv + ".md");
}

function readConv(conv) {
  try {
    const raw = fs.readFileSync(convFile(conv), "utf8");
    const data = JSON.parse(raw);
    return Array.isArray(data.records) ? data : { updated: 0, records: [] };
  } catch (_) {
    return { updated: 0, records: [] };
  }
}

function writeConv(conv, data) {
  data.updated = Date.now();
  data.records = data.records
    .sort((a, b) => (b.ts || 0) - (a.ts || 0))
    .slice(0, MAX_RECORDS);
  fs.writeFileSync(convFile(conv), JSON.stringify(data));
  regenerateDoc(conv, data);
}

function regenerateDoc(conv, data) {
  const lines = [];
  lines.push(`# 划词解释记录`);
  lines.push("");
  lines.push(`- 会话: \`${conv}\``);
  if (data.records.length && data.records[0].url) {
    lines.push(`- 来源: ${data.records[0].url}`);
  }
  lines.push(`- 共 ${data.records.length} 条 · 更新于 ${new Date(data.updated).toISOString()}`);
  lines.push("");

  const filesData = readFilesData(conv);
  if (filesData && filesData.summary) {
    lines.push("---");
    lines.push("");
    lines.push("## 📎 上传文件滚动摘要");
    lines.push("");
    lines.push(`> 文件: ${(filesData.files || []).join("、") || "未知"}`);
    lines.push("");
    lines.push(filesData.summary);
    lines.push("");
  }

  // chronological order reads better as a document
  const chrono = data.records.slice().sort((a, b) => (a.ts || 0) - (b.ts || 0));
  for (const r of chrono) {
    lines.push("---");
    lines.push("");
    lines.push(`## ${r.term}`);
    lines.push("");
    lines.push(`> 记录时间: ${r.ts ? new Date(r.ts).toISOString() : "未知"}`);
    lines.push("");
    lines.push(r.response || "");
    lines.push("");
    if (Array.isArray(r.thread)) {
      for (const t of r.thread) {
        if (!t || !t.q || !t.a) continue;
        lines.push(`**追问：${t.q}**`);
        lines.push("");
        lines.push(t.a);
        lines.push("");
      }
    }
  }
  fs.writeFileSync(docFile(conv), lines.join("\n"));
}

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "content-type,authorization");
  res.setHeader("Access-Control-Max-Age", "86400");
}

function send(res, code, body, type) {
  cors(res);
  res.writeHead(code, { "content-type": type || "application/json; charset=utf-8" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

function authed(req) {
  if (!AUTH_TOKEN) return true; // no token configured -> open (only do this inside a trusted network)
  const h = req.headers["authorization"] || "";
  return h === `Bearer ${AUTH_TOKEN}`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const parts = url.pathname.split("/").filter(Boolean); // e.g. ['api','terms','<conv>','<term>']

  if (req.method === "OPTIONS") {
    cors(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (url.pathname === "/health") {
    send(res, 200, { ok: true });
    return;
  }

  if (!authed(req)) {
    send(res, 401, { error: "unauthorized" });
    return;
  }

  try {
    // GET /api/conversations -> list of {conversation, count, updated}
    if (req.method === "GET" && url.pathname === "/api/conversations") {
      const out = [];
      for (const f of fs.readdirSync(DATA_DIR)) {
        if (!f.endsWith(".json") || f.endsWith(".files.json")) continue;
        const conv = f.slice(0, -5);
        const data = readConv(conv);
        out.push({ conversation: conv, count: data.records.length, updated: data.updated });
      }
      send(res, 200, out);
      return;
    }

    if (parts[0] === "api" && parts[1] === "terms" && parts[2]) {
      const conv = decodeURIComponent(parts[2]);
      if (!isValidConv(conv)) {
        send(res, 400, { error: "invalid conversation id" });
        return;
      }

      // GET /api/terms/:conv -> array of records
      if (req.method === "GET" && parts.length === 3) {
        send(res, 200, readConv(conv).records);
        return;
      }

      // POST /api/terms/:conv  body = one record {term, response, ts, occurrence, url}
      if (req.method === "POST" && parts.length === 3) {
        const body = await readBody(req);
        let record;
        try {
          record = JSON.parse(body);
        } catch (_) {
          send(res, 400, { error: "invalid json" });
          return;
        }
        if (!record || typeof record.term !== "string" || !record.term.trim()) {
          send(res, 400, { error: "record.term required" });
          return;
        }
        const data = readConv(conv);
        const clean = {
          term: record.term.trim(),
          response: String(record.response || "").slice(0, 20000),
          ts: Number(record.ts) || Date.now(),
          occurrence: Number(record.occurrence) || 0,
          url: typeof record.url === "string" ? record.url.slice(0, 500) : undefined,
          thread: Array.isArray(record.thread)
            ? record.thread.slice(-20).map((t) => ({
                q: String((t && t.q) || "").slice(0, 2000),
                a: String((t && t.a) || "").slice(0, 10000),
                ts: Number(t && t.ts) || 0,
              }))
            : undefined,
        };
        const idx = data.records.findIndex((r) => r.term === clean.term);
        if (idx >= 0) data.records[idx] = clean;
        else data.records.push(clean);
        writeConv(conv, data);
        send(res, 200, { ok: true, count: data.records.length });
        return;
      }

      // DELETE /api/terms/:conv/:term
      if (req.method === "DELETE" && parts.length === 4) {
        const term = decodeURIComponent(parts[3]);
        const data = readConv(conv);
        const before = data.records.length;
        data.records = data.records.filter((r) => r.term !== term);
        if (data.records.length !== before) writeConv(conv, data);
        send(res, 200, { ok: true, removed: before - data.records.length });
        return;
      }

      // GET /api/terms/:conv/doc -> markdown document
      if (req.method === "GET" && parts.length === 4 && parts[3] === "doc") {
        const f = docFile(conv);
        if (!fs.existsSync(f)) {
          send(res, 404, { error: "no document yet" });
          return;
        }
        send(res, 200, fs.readFileSync(f, "utf8"), "text/markdown; charset=utf-8");
        return;
      }
    }

    if (parts[0] === "api" && parts[1] === "files" && parts[2] && parts.length === 3) {
      const conv = decodeURIComponent(parts[2]);
      if (!isValidConv(conv)) {
        send(res, 400, { error: "invalid conversation id" });
        return;
      }

      // GET /api/files/:conv -> {summary, files, updated} 或 null
      if (req.method === "GET") {
        send(res, 200, readFilesData(conv) || { summary: "", files: [], updated: 0 });
        return;
      }

      // POST /api/files/:conv  body = {summary, files, updated}
      if (req.method === "POST") {
        const body = await readBody(req);
        let data;
        try {
          data = JSON.parse(body);
        } catch (_) {
          send(res, 400, { error: "invalid json" });
          return;
        }
        const clean = {
          summary: String((data && data.summary) || "").slice(0, 10000),
          files: Array.isArray(data && data.files)
            ? data.files.slice(-50).map((f) => String(f).slice(0, 200))
            : [],
          updated: Number(data && data.updated) || Date.now(),
        };
        fs.writeFileSync(filesFile(conv), JSON.stringify(clean));
        regenerateDoc(conv, readConv(conv)); // 文档里带上最新文件摘要
        send(res, 200, { ok: true });
        return;
      }
    }

    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 500, { error: String((e && e.message) || e) });
  }
});

server.listen(PORT, () => {
  console.log(`[cte-sync] listening on :${PORT}, data dir: ${DATA_DIR}`);
  if (!AUTH_TOKEN) {
    console.warn("[cte-sync] WARNING: AUTH_TOKEN 未设置，任何人都能读写。公网部署务必设置！");
  }
});
