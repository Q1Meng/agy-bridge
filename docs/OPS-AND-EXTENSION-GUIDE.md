# `agy-bridge` 运维与二次拓展手册

> 适用环境：Ubuntu Linux + Node.js `v24.22.2`（纯 ESM + 内置 `node:sqlite` WAL/FTS5 + 内置 `WebSocket` + `fetch`，零第三方 npm 依赖）  
> 线上部署目录：`/home/ubuntu/agy-bridge`  
> 安全声明：本文档已严格脱敏，不含任何真实 `token`、`apiKey`、`Cookie` 密钥或聊天正文。

---

## 1. 架构全景与模块目录

```text
/home/ubuntu/agy-bridge/
├── config.json                     # 主实例配置（权限 0600，含脱敏目标字段）
├── data/
│   ├── bridge.sqlite               # 统一 WAL 数据库（核心状态 + V3 记忆 + 知识库 + turn_ledger，0600）
│   ├── acp-slots/                  # AGY ACP 会话工作区与 session.json
│   ├── knowledge/                  # 知识库根目录（0700）：global/、groups/<群号>/、bots/<botId>/
│   ├── personas/                   # 角色人设 Markdown（如 my-bot.md）
│   ├── meme-packs/                 # 本地表情包图库（含各自 index.db）
│   ├── stickers.json               # QQ 收藏表情元数据
│   ├── diary/                      # 日记输出目录
│   └── crontab.dsh-backup.txt      # 迁移前原 crontab 备份（用于冷回滚）
├── deploy/
│   ├── agy-bridge.service          # 单实例 systemd 服务单元
│   ├── agy-bridge@.service         # N:M 多 QQ 实例 systemd 模板单元
│   ├── config.example.json         # 单实例配置模板
│   ├── engines.example.json        # N:M 共享引擎注册表模板
│   └── instance.example.json       # N:M 单 QQ 实例配置模板
├── docs/
│   └── OPS-AND-EXTENSION-GUIDE.md  # 本运维与二次拓展手册
├── scripts/
│   └── migrate-from-dsh.mjs        # 从 ~/.dsh/ 无损只读幂等迁移脚本
└── src/
    ├── index.mjs                   # 启动入口、后端工厂、插件装配与优雅退出
    ├── admin/server.mjs            # 127.0.0.1 回环管理 API（Host 校验 + timingSafeEqual）
    ├── core/
    │   ├── config.mjs              # 0600 原子写、N:M 校验、collectConfigSecrets 脱敏
    │   ├── engine-lease.mjs        # 跨进程共享 SQLite 并发租约池（防多 QQ 打爆同一订阅）
    │   ├── logger.mjs              # 自动秘密擦除日志器
    │   ├── net.mjs                 # SSRF 安全下载器（禁内网/元数据/私网 DNS 重绑定）
    │   ├── pipeline.mjs            # 批处理、混批防提权、S/T 分层、同轮续跑、turn_ledger 意图锁
    │   ├── plugin-host.mjs         # 插件生命周期宿主（boot/inbound/shouldRespond/turnContext/actions/commands/routes）
    │   ├── protocol.mjs            # 平衡括号 JSON 提取 + 动态 ActionRegistry
    │   ├── security.mjs            # 黑白名单、retcode=110 拉黑、私聊风控、文本脱敏
    │   └── store.mjs               # SQLite WAL 核心表 + turn_ledger 崩溃恢复
    ├── backends/
    │   ├── interface.mjs           # AgentBackend 抽象契约
    │   ├── router.mjs              # N:M RouterBackend（按 chatKey 分流 + botId 隔离 + 租约限流）
    │   ├── agy-acp/                # AGY ACP 常驻进程池（非主人 --sandbox 隔离）
    │   └── dsh/                    # DSH 0.2.2-rc.1 适配器（decision 模式 + 断线基线防旧 turn/end 串台）
    ├── transports/
    │   ├── interface.mjs           # TransportAdapter 抽象契约
    │   └── onebot/                 # OneBot v11 WS+HTTP（?access_token= + Bearer + botId 强校验）
    └── plugins/                    # 11 个可插拔插件
        ├── chat-rhythm/            # M1：群聊节奏、批处理、@优先、FishGuard、频控
        ├── draw/                   # M2：静图(image)与动图(gif)通道拆分 + 全局严格互斥
        ├── sticker/                # M3：本地 meme-packs + 收藏表情匹配
        ├── memory/                 # M4：V3 防幻觉记忆引擎（raw_messages 证据校验 + 墓碑 + FTS5）
        ├── private-persona/        # M5：非主人私聊专属人设（/persona）
        ├── ops-commands/           # M6：主人斜杠命令（/status, /sw, /kicked, /mem）
        ├── diary/                  # M7：每日日记（/diary）+ 幂等早安问候
        ├── voice-tts/              # M8：8 家主流 TTS 协议（默认关闭）
        ├── video-extract/          # M9：群视频链接解析（yt-dlp + 选择性代理，默认关闭）
        ├── web-search/             # 零限制公网搜索（Bing RSS/HTML + 多 API 可选 + 同轮续跑）
        └── knowledge/              # 本地知识库（3 级目录隔离 + FTS5 + 可选 /v1/embeddings 混合检索）
```

---

## 2. 日常运维速查

### 2.1 线上端口与权限规范
| 组件 | 地址 / 路径 | 权限 / 说明 |
|---|---|---|
| `agy-bridge.service` Admin API | `http://127.0.0.1:3100` | 仅监听回环；`config.json` 与 `data/bridge.sqlite` 保持 `0600` |
| OneBot v11 实现（如 NapCat / LLOneBot / Lagrange 等） | `http://127.0.0.1:3000` / `ws://127.0.0.1:3001` | 建议 Docker 仅绑定 `127.0.0.1:3000:3000` 与 `127.0.0.1:3001:3001` |
| GIF 绘图 Unix Socket | `/run/user/1000/qq-draw/draw.sock` | `0600 ubuntu:ubuntu`，由 `qq-draw.service`（`--user`）托管 |
| DSH 守护进程（可选接入） | `http://127.0.0.1:8080` | `dsh.service`（`dsh 0.2.2-rc.1`） |
| 本地网络代理 | `http://127.0.0.1:7890` | 仅向 `agy acp` 与外网视频下载按需注入 |

### 2.2 `systemd` 常用命令
```bash
# 查看运行状态与实时日志（观察群聊收发最常用）
sudo systemctl status agy-bridge.service
journalctl -u agy-bridge.service -f

# 平滑重启 / 停止 / 启动
sudo systemctl restart agy-bridge.service
sudo systemctl stop agy-bridge.service
sudo systemctl start agy-bridge.service

# 检查文件权限（必须为 600）
stat -c '%a %n' /home/ubuntu/agy-bridge/config.json /home/ubuntu/agy-bridge/data/bridge.sqlite
```

### 2.3 Admin HTTP API（仅限本机 `127.0.0.1:3100`）
先静默读取管理员 token：
```bash
TOKEN=$(node -e "console.log(JSON.parse(require('fs').readFileSync('/home/ubuntu/agy-bridge/config.json','utf8')).admin.token)")
```

| 方法与路径 | 作用 | 示例命令 |
|---|---|---|
| `GET /health` | 存活探针（免鉴权） | `curl -fsS http://127.0.0.1:3100/health` |
| `GET /api/status` | 总览（`botId`、后端/路由、WS 身份校验、插件、拉黑群、隔离轮次） | `curl -fsS -H "x-console-token: $TOKEN" http://127.0.0.1:3100/api/status` |
| `GET /api/kicked-groups` | 查看因 `retcode=110` / 踢群被自动拉黑的群 | `curl -fsS -H "x-console-token: $TOKEN" http://127.0.0.1:3100/api/kicked-groups` |
| `POST /api/kicked-groups/unblock` | 解除指定群拉黑 | `curl -fsS -X POST -H 'content-type: application/json' -H "x-console-token: $TOKEN" -d '{"groupId":"200000002"}' http://127.0.0.1:3100/api/kicked-groups/unblock` |
| `GET /api/draw/status` | 查看当前正在绘制的静图/GIF 互斥锁状态 | `curl -fsS -H "x-console-token: $TOKEN" http://127.0.0.1:3100/api/draw/status` |
| `GET /api/web-search/status` | 查看搜索 Provider、缓存条目与累计查询次数 | `curl -fsS -H "x-console-token: $TOKEN" http://127.0.0.1:3100/api/web-search/status` |
| `GET /api/kb/status` | 查看知识库文件数、切片数与向量模式开关 | `curl -fsS -H "x-console-token: $TOKEN" http://127.0.0.1:3100/api/kb/status` |
| `POST /api/kb/reload` | 热重载知识库索引（无需重启服务） | `curl -fsS -X POST -H 'content-type: application/json' -H "x-console-token: $TOKEN" -d '{}' http://127.0.0.1:3100/api/kb/reload` |
| `GET /api/whitelist` / `POST /api/whitelist` | 查看或更新允许的群/私聊白名单 | `curl -fsS -H "x-console-token: $TOKEN" http://127.0.0.1:3100/api/whitelist` |
| `POST /api/restart` | 触发进程优雅退出并由 `systemd` 自动拉起新 PID | `curl -fsS -X POST -H 'content-type: application/json' -H "x-console-token: $TOKEN" -d '{}' http://127.0.0.1:3100/api/restart` |

### 2.4 主人斜杠命令速查表
> 注意：斜杠命令直接由桥接处理，不消耗大模型额度。除了 `/persona` 允许非主人私聊设置自己的风格外，运维类命令均只响应 `ownerQQ`。

| 命令 | 说明 |
|---|---|
| `/status` | 查看 WS 在线状态、`botId`、当前后端/路由、活跃槽位、拉黑群与隔离轮次数 |
| `/sw [模型名] [low\|medium\|high]` | 查看或切换 `agy-acp` 模型与思考强度（非 ACP 会话会明确拒绝而不误改配置） |
| `/kicked` / `/kicked unblock <群号>` | 查看被踢拉黑的群 / 手动解封 |
| `/mem <关键词>` / `/mem forget <factKey>` | 检索当前会话 V3 记忆 / 写入永久墓碑撤回记忆 |
| `/draw` / `/draw image on\|off` / `/draw gif on\|off` | 查看或开关静图与 GIF 双通道 |
| `/search <关键词>` | 立即测试联网搜索（不走 LLM） |
| `/kb` / `/kb reload` / `/kb search <关键词>` | 列出知识库文件 / 热重载索引 / 测试知识库命中 |
| `/diary` | 立即生成并保存今日第一人称日记 |
| `/voice status` | 查看 M8 语音 TTS 通道状态（默认关闭） |
| `/persona set <描述>` / `/persona clear` | 在非主人私聊中设置/清空该用户的专属说话风格 |

### 2.5 平滑升级与冷回滚
- **从本地仓库平滑同步并升级**：
  1. 本地跑通 `npm test` 并 `git commit`。
  2. 通过 `git archive --format=tar HEAD` 推到 `/home/ubuntu/agy-bridge`（不会覆盖服务器上的 `config.json` 与 `data/`）。
  3. 服务器执行 `cd /home/ubuntu/agy-bridge && npm test && sudo systemctl restart agy-bridge.service`。
- **冷回滚回旧版 `~/.dsh/`**（旧版目录保持只读未改动）：
  ```bash
  sudo systemctl disable --now agy-bridge.service
  crontab /home/ubuntu/agy-bridge/data/crontab.dsh-backup.txt
  sudo systemctl restart dsh.service
  ```

---

## 3. 知识库（`knowledge`）运维与混合检索升级

### 3.1 目录隔离规则
支持 `.md`（按 `#` / `##` / `###` 标题切块）、`.txt`、`json`（问答数组或键值对象），单文件上限 `2MB`：
```text
/home/ubuntu/agy-bridge/data/knowledge/
├── global/            # 所有群与私聊均可检索的公共资料
├── groups/<群号>/     # 仅该群可见，跨群绝对隔离（如 groups/200000001/rules.md）
└── bots/<botId>/      # N:M 多 QQ 时，仅指定 QQ 实例可见
```
放入或修改文件后，发 `/kb reload` 或调 `POST /api/kb/reload` 即可增量重建索引。

### 3.2 免费升级到「BM25 + 向量混合检索」（可选）
默认纯本地 SQLite FTS5 + 同轮 `kb_search` 已零成本可用。若文档上千篇需要近义词语义召回，在 `config.json` 的 `plugins.knowledge.embedding` 填入本机 Ollama（`http://127.0.0.1:11434/v1`）或免费云端 `/v1/embeddings`（如硅基流动 `BAAI/bge-m3`）并改 `enabled: true`，然后 `/kb reload` 即可：
```json
"knowledge": {
  "enabled": true,
  "maxChunkChars": 500,
  "autoRecallMaxItems": 3,
  "autoRecallMaxChars": 900,
  "embedding": {
    "enabled": true,
    "baseUrl": "http://127.0.0.1:11434/v1",
    "apiKey": "",
    "model": "bge-m3",
    "allowLocal": true
  }
}
```

---

## 4. N:M 多 QQ 与多引擎（AGY + DSH）拓展指南

### 4.1 架构原则
- **N 个 QQ 实例**：每个 QQ 号严格对应 **1 个** 独立 `systemd` 实例（`agy-bridge@<botName>.service`），独享 `instances/<botName>/config.json` 与 `data/bridge.sqlite`，绝不让两个进程抢同一个 QQ 号。
- **M 个引擎池**：全部订阅引擎统一注册在共享 `engines.json`（参考 `deploy/engines.example.json`），多个 QQ 共用同一引擎时通过共享 `engine-leases.sqlite` 做跨进程原子并发限制。

### 4.2 新增第二个 QQ 实例步骤
1. 在 `/home/ubuntu/agy-bridge/engines.json` 定义好共享/专属引擎（权限 `0600`）。
2. 新建 `/home/ubuntu/agy-bridge/instances/qq2/config.json`（参考 `deploy/instance.example.json`，权限 `0600`），**必须显式填写**独立 `botId`、`onebot.wsUrl`、`onebot.httpUrl`、`admin.port`、`backend.type: "router"` 与 `routing`。
3. 启用模板服务：
   ```bash
   sudo systemctl enable --now agy-bridge@qq2.service
   ```

### 4.3 多实例与 DSH 接入 4 条硬门禁（代码已内置）
1. **登录核验门禁**：`OneBotTransport` 会比对 `get_login_info().user_id === botId`，不符时自动断连并拒绝收发。
2. **写前意图锁**：`turn_ledger` 在每次 `sendText` 前落盘 `status='sending'`，崩溃重启只标 `ambiguous_sent_unconfirmed`，绝不自动重发。
3. **DSH 防串台**：`DshBackend`（`0.2.2-rc.1` `decision` 模式）提交前锚定 `baselineTurnIds`，断线重连后遇到历史 `turn/end` 或无法归属时立即隔离作废会话并递增 `session_gen`。
4. **跨进程限流与零回退**：`EngineLeasePool` 保证多 QQ 并发总量不超订阅上限且各引擎桶互不阻塞；未知 `backend.type` / `engineId` 启动直接报错退出，绝不静默切错额度。

---

## 5. 二次开发拓展指南

### 5.1 编写新插件
在 `src/plugins/<my-plugin>/index.mjs` 导出工厂函数并在 `src/index.mjs` 注册：
```js
export function createMyPlugin({ store }) {
  return {
    name: 'my-plugin',
    schema: `CREATE TABLE IF NOT EXISTS ...`,          // 可选：自动建表
    init(ctx) {},                                    // 启动时执行
    onInbound(event) {},                             // 每条入站消息（白名单后）
    shouldRespond(batch) { return { allow: true }; },// 可拦截是否唤醒大模型
    turnContext(turnInfo, ctx) { return ''; },       // 动态注入 T 层提示词
    actions: [{
      name: 'my_action',
      description: '{type:"my_action",arg}',
      inlineContinuation: false,                     // 设为 true 可像 web_search/kb_search 同轮查完再答
      validate(a) {},
      async execute(a, turnCtx, ctx) { return { ok: true }; },
    }],
    commands: {
      mycmd: ({ isOwner, args, event }, ctx) => isOwner ? 'ok' : null,
    },
    adminRoutes: [{
      method: 'GET',
      path: '/api/my-plugin/status',
      handler: async (_req, _res, { sendJson }) => sendJson({ ok: true }),
    }],
    shutdown() {},
  };
}
```

### 5.2 注册自定义 Provider（免改核心）
- **画图 Provider**：从 `src/plugins/draw/providers.mjs` 调用 `registerDrawProvider(name, fn)`。
- **语音 TTS Provider**：从 `src/plugins/voice-tts/providers.mjs` 调用 `registerTtsProvider(name, fn)`。
- **联网搜索 Provider**：从 `src/plugins/web-search/providers.mjs` 调用 `registerSearchProvider(name, fn)`。

### 5.3 接入新 Agent 后端
继承 `src/backends/interface.mjs` 的 `AgentBackend`（实现 `prompt / rotate / listModels / stats / reapIdle / close`），并在 `src/core/config.mjs` 白名单与 `src/index.mjs` 后端工厂中注册即可无缝复用全部插件与风控。

---

## 6. 常见故障排障表

| 现象 / 报错 | 排查方向与处理方式 |
|---|---|
| `OneBot login identity mismatch` | 配置里的 `botId` 与 OneBot 客户端实际登录 QQ 号不一致；核对 `onebot.wsUrl`/`httpUrl` 是否指向正确的容器实例 |
| 某群突然不回复且 `/api/kicked-groups` 有记录 | 触发了 `retcode=110` 或踢群通知被自动保护拉黑；确认重新入群后执行 `/kicked unblock <群号>` 或调用解锁 API |
| `/api/status` 中 `quarantinedTurns > 0` | 进程曾在发送/推理中途崩溃或 DSH 断线无法确认终态；可通过 SQLite 查看 `turn_ledger` 的 `ambiguous_*` 记录人工核对 |
| 群里同时求画图和画 GIF 提示繁忙 | 正常现象：M2 `draw` 开启了 `globalMutex: true`，静图和 GIF 严格互斥，等前一张完成后再发即可 |
| 联网搜索或知识库没命中 | 联网搜可用主人 `/search <词>` 测连通性；知识库用 `/kb` 查文件数、`/kb search <词>` 测切片命中，改完文件记得 `/kb reload` |
| OneBot Docker 端口暴露风险 | 若 `docker` 映射为 `0.0.0.0:3000/3001`，建议改为 `127.0.0.1:3000:3000` 与 `127.0.0.1:3001:3001` 避免公网探测 |
