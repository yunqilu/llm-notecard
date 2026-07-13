# 划词解释同步服务端(部署到腾讯云)

零依赖的 Node.js 服务,把插件的划词解释结果备份到你自己的服务器,并为每个会话自动生成一份人类可读的 **Markdown 文档**。

## 存储结构

```
data/
├── <会话ID>.json      # 机器可读记录(插件同步用)
└── docs/
    └── <会话ID>.md    # 自动生成的 Markdown 文档,可直接阅读/下载
```

## API(与插件 background.js 协议一致)

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康检查(无需鉴权) |
| GET | `/api/terms/:conv` | 拉取某会话全部记录 |
| POST | `/api/terms/:conv` | 上传/更新一条记录 `{term, response, ts, occurrence, url}` |
| DELETE | `/api/terms/:conv/:term` | 删除一条记录 |
| GET | `/api/terms/:conv/doc` | 获取该会话的 Markdown 文档 |
| GET | `/api/files/:conv` | 获取该会话的上传文件滚动摘要 |
| POST | `/api/files/:conv` | 备份滚动摘要 `{summary, files, updated}`(只存摘要,不存原始文件) |
| GET | `/api/conversations` | 列出所有会话 |

除 `/health` 外均需要请求头 `Authorization: Bearer <AUTH_TOKEN>`。

## 腾讯云部署步骤

1. **准备服务器**:轻量应用服务器或 CVM,系统建议 Ubuntu 22.04+。

2. **安装 Node.js 18+**:
   ```bash
   curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
   sudo apt-get install -y nodejs
   ```

3. **上传代码**(本机执行):
   ```bash
   scp -r server/ ubuntu@你的服务器IP:~/cte-sync/
   ```

4. **试运行**:
   ```bash
   cd ~/cte-sync
   AUTH_TOKEN=换成一个长随机密码 PORT=8787 node server.js
   # 另开终端验证: curl http://127.0.0.1:8787/health  → {"ok":true}
   ```

5. **配置 systemd 常驻**(`sudo nano /etc/systemd/system/cte-sync.service`):
   ```ini
   [Unit]
   Description=CTE sync server
   After=network.target

   [Service]
   Environment=AUTH_TOKEN=换成一个长随机密码
   Environment=PORT=8787
   ExecStart=/usr/bin/node /home/ubuntu/cte-sync/server.js
   Restart=always
   User=ubuntu

   [Install]
   WantedBy=multi-user.target
   ```
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now cte-sync
   ```

6. **放行端口**:腾讯云控制台 → 防火墙/安全组 → 放行 TCP 8787(来源建议限制为你自己的出口 IP)。

7. **插件侧配置**:点击扩展图标 → 「同步服务器地址」填 `http://你的服务器IP:8787`,Token 填与 `AUTH_TOKEN` 相同的值 → 「保存同步设置并授权」(会弹出 Chrome 权限确认)→ 「测试连接」。

## 安全建议

- `AUTH_TOKEN` 一定要设置,且用长随机串(如 `openssl rand -hex 24`)。
- 走公网 HTTP 意味着流量明文;更稳妥的做法是套一层 nginx + certbot 的 HTTPS,或用安全组把来源限制到自己 IP。
- 服务器上的 markdown 文档包含你的查询内容,注意 `data/` 目录权限。
