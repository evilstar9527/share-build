# Share Build

把本机的 Claude Code / Codex / Pi 会话实时同步到一个团队网页：你照常在原生终端里干活，同事在网页上能看到 AI 在做什么，也能给会话发消息，消息会送回你本机正在运行的那个会话里执行。

- **本机原样使用**：还是原生终端，快捷键、斜杠命令、权限设置都不变。
- **双向同步**：你的输入、AI 的回复、工具调用实时出现在网页上；网页上的消息几秒内进到本机会话。
- **只同步你想分享的**：只有用 `ccs` 启动的会话才同步，以前的会话可以手动导入。
- **不改任何程序**：只用 Claude Code / Codex / Pi 公开的扩展方式。
- **会话只看得到工作区**（macOS）：同事能给会话发消息，AI 以你的身份执行，所以 ccs 默认用系统沙箱启动 AI——只能访问当前仓库所属组织在本机的仓库和 worktree、AI 自己的配置和开发工具；个人文件、其他项目、其他会话记录、shell 配置和 SSH 私钥都读不到，密钥类环境变量不传进去。`ccs privacy` 查看范围。
- **会话不怕关终端、重启**：会话跑在 ccs 托管的 tmux 里，关掉终端窗口照常运行（`ccs attach` 接回）；机器重启后，重启前还开着的会话会自动 resume。

## 原理

```
本机终端 ── ccs claude / ccs codex / ccs pi
   │  读会话记录文件（~/.claude/projects、~/.codex/sessions）推给服务端
   │  网页消息 → Claude: channels（MCP）/ Codex: codex queue / Pi: 扩展 API
   ▼
server（Node + ws + node:sqlite，只听 127.0.0.1）
   ▲
cloudflared 隧道 + Cloudflare Access（网页登录）
   ▲
浏览器
```

- `client/ccs.mjs`：本机命令行工具，零依赖单文件，Node 18+。
- `client/pi-share.ts`：Pi 扩展。
- `server/`：服务端和单页网页，Node 22.5+（用到 `node:sqlite`）。

## 部署服务端

```bash
cd server && npm install
PUBLIC_URL=https://share.example.com \
ACCESS_TEAM_DOMAIN=your-team.cloudflareaccess.com \
ACCESS_AUD=<Access 应用的 AUD tag> \
node server.mjs
```

| 环境变量 | 说明 |
| --- | --- |
| `PORT` | 监听端口，默认 `8790`（只监听 127.0.0.1） |
| `DATA_DIR` | 数据目录（SQLite 和上传文件），默认 `server/data` |
| `PUBLIC_URL` | 对外地址，用于安装脚本和文档里的链接 |
| `ACCESS_TEAM_DOMAIN` | Cloudflare Access 团队域名；不设时进入本地开发模式 |
| `ACCESS_AUD` | Access 应用的 AUD tag，设了会额外校验 |
| `DEV_USER` | 本地开发模式下当作登录用户的邮箱 |

服务端只监听 127.0.0.1，外部流量要经过 cloudflared 隧道，网页身份只认 Cloudflare Access 签名的 JWT。Cloudflare 上需要：

1. 一条隧道，把域名指到 `http://127.0.0.1:8790`。
2. 一个 Access 应用保护整个域名，策略里写允许登录的邮箱或邮箱域。
3. 再建一个 Access 应用覆盖 `<域名>/agent` 路径，策略设为 Bypass。本机 ccs 和安装脚本走这个路径，用 ccs token 鉴权。

本地开发不需要 Cloudflare：

```bash
cd server && npm install && DEV_USER=me@example.com node server.mjs
# 打开 http://127.0.0.1:8790
npm test   # 测试
```

## 接入本机

1. 打开网页，点左上角「接入本机」生成 token。
2. 安装：`curl -fsSL https://share.example.com/agent/install | sh`，会装到 `~/.local/bin/ccs`。
3. 登录：`ccs login ccs_xxx --server https://share.example.com`
4. 以后用 `ccs claude`、`ccs codex`、`ccs pi` 代替原来的命令启动会话。

完整使用文档见 [`client/guide.md`](client/guide.md)，部署好后也可以在 `<PUBLIC_URL>/guide` 查看。macOS 上用 LaunchAgent 常驻部署、发版和回滚见 [`DEPLOY.md`](DEPLOY.md)。

## 安全提示

网页上的同事发消息，相当于在会话主人的电脑上执行命令。只有会话主人在网页上勾选「允许同事发消息」后，同事才能发。ccs 默认以 YOLO 权限启动会话，设置 `CCS_SAFE=1` 可以关掉。

## License

[MIT](LICENSE)
