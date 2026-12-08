# Share Build 部署手册

## 部署主机

下文以一台 **macOS** 主机为例，用独立的内测域名、`8791` 端口和空数据目录部署和验证；如果这台机器上已经跑着正式实例，不要改动它或迁移它的数据。

Share Build 只中继会话；Claude Code、Codex、Pi 仍运行在使用者的电脑上，部署端不需要模型 API Key。

```text
浏览器 ── HTTPS / WSS ── Cloudflare Access ──┐
本机 ccs ── HTTPS / WSS + ccs token ─────────┴─ Cloudflare Tunnel
                                                └─ 127.0.0.1:8791 → Node.js → SQLite + 附件
```

- 服务端用 **Node.js 24 LTS**（`node:sqlite`）。把 `cloudflared` 与服务跑在同一台 Mac：服务只监听回环地址，不用开放入站端口。
- 运行 **单实例**：消息、附件和 token 落盘，WebSocket 在线状态保存在进程内。数据目录和发布目录分开。
- 内测先用无需 `sudo` 的 macOS **LaunchAgent**，Mac 保持唤醒、部署账号保持登录（锁屏不等于退出登录）。如需重启后不登录也能自动运行，应用和 Tunnel 都需要系统级服务，并验证磁盘解锁及供电/睡眠策略；不要把用户级 LaunchAgent 当成无人值守服务。

## 1. 本地验证（不需要 Cloudflare）

在开发机上的仓库根目录，使用 Node.js 24：

```sh
npm ci --prefix server --omit=dev
npm test --prefix server
```

测试使用独立的临时目录和回环端口，验证安装地址、网页与模拟 agent 双向消息、附件、重启恢复和未登录拒绝，不连接或写入现有线上实例。

如需手动打开网页，在同一目录启动后浏览 `http://127.0.0.1:8790`：

```sh
DATA_DIR="$(mktemp -d)" DEV_USER=local@example.test npm start --prefix server
```

本地手动测试时，不要设置 `ACCESS_TEAM_DOMAIN`。`DEV_USER` 只用于临时回环开发实例，不显示「退出登录」，不能接入 Tunnel。下面的常驻服务要求 Access 配置，不使用 `DEV_USER`。

## 2. 准备隔离的 Cloudflare 入口

需要目标域名的 DNS / Tunnel / Zero Trust Access 配置权限。以下以 `share-build-staging.example.com` 为例，先配 Access，再发布 Tunnel 的 hostname。

| Access 应用 | 策略 | 说明 |
| --- | --- | --- |
| `share-build-staging.example.com`（Path 留空） | Allow：仅允许内测人员的邮箱或小组 | 覆盖网页、`/api/*`、浏览器 `/ws`。记录这个应用的 **Audience (AUD) tag**。 |
| `share-build-staging.example.com/agent/*` | Bypass：仅对这一条更具体的路径 | ccs 不走网页登录。公开安装包与说明文档；`/agent/ws`、`/agent/host`、`/agent/files/*` 由服务端校验 ccs token。 |

- 在同一 Zero Trust 团队中创建一个[命名 Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/)，发布该 hostname，服务选 **HTTP**，Mac 示例目标为 `127.0.0.1:8791`。换端口要同时修改 LaunchAgent 的 `PORT`。
- 在这台 Mac 安装 `cloudflared`（例如 `brew install cloudflared`），按 Tunnel 面板的 **macOS** 指令启动对应 connector；有现成 connector 时不要覆盖其它服务的配置。Tunnel token 只在运维侧输入，不发到聊天或 Git。`ACCESS_AUD` 指网页应用，不是 `/agent/*` 应用，也不是 Tunnel token。
- [Access 路径优先级](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)下，更具体的应用优先。不要对根域名、`/api/*` 或浏览器的 `/ws` 使用 Bypass。即使是内测，只要登录即可看到实例内的共享记录；首轮只用测试会话和无敏感数据的目录，不启用真实工作机的 `ccs host`。
- 网页使用 [Cloudflare Access 原生退出](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/#log-out-as-a-user) `/cdn-cgi/access/logout`，无需新增路由或 Bypass。同一 Access 账户下的其他应用也会退出，本机 ccs 凭证不受影响；Share Build 不主动断开其他标签页已建立的连接。

## 3. 在 Mac 上启动 LaunchAgent

从**包含部署配置、已审核的 Git 提交**构建，而不是直接从会变动的工作目录启动。依赖以普通用户安装，应用数据不打进发布包：

```sh
(
  set -eu
  umask 077
  rev=$(git rev-parse HEAD)
  root="$HOME/Library/Application Support/Share Build"
  release="$root/releases/$rev"
  build=$(mktemp -d)
  trap 'rm -rf "$build"' EXIT
  mkdir "$build/app"
  git archive --format=tar --output="$build/tree.tar" "$rev"
  tar -xf "$build/tree.tar" -C "$build/app"
  npm ci --prefix "$build/app/server" --omit=dev --ignore-scripts
  npm test --prefix "$build/app/server"
  mkdir -p "$root/releases" "$root/data" "$HOME/Library/Logs/Share Build"
  test ! -e "$release"
  mv "$build/app" "$release"
  printf 'Release: %s\n' "$release"
)
```

在同一个 Git 提交下执行下面的命令；先替换示例域名、团队域名和 AUD。plist 内会使用 Node 的绝对路径，不依赖 LaunchAgent 的 PATH。内测可用现有 Node 24，长期运行建议用独立维护的 Node 24 安装。

```sh
(
  set -eu
  umask 077
  root="$HOME/Library/Application Support/Share Build"
  release="$root/releases/$(git rev-parse HEAD)"
  logs="$HOME/Library/Logs/Share Build"
  domain="gui/$(id -u)"
  label=com.share-build.staging
  agents="$HOME/Library/LaunchAgents"
  plist="$agents/$label.plist"
  mkdir -p "$agents"
  test ! -e "$plist"              # 首次部署；不要覆盖已有服务
  pending=$(mktemp "$agents/.$label.XXXXXX")
  trap 'rm -f "$pending"' EXIT
  PUBLIC_URL=https://share-build-staging.example.com \
  ACCESS_TEAM_DOMAIN=team-name.cloudflareaccess.com \
  ACCESS_AUD=replace-with-web-app-aud \
  PORT=8791 LAUNCHD_LABEL="$label" NODE_BIN="$(command -v node)" \
    node "$release/deploy/macos-plist.mjs" "$release" "$root/data" "$logs" > "$pending"
  plutil -lint "$pending"
  mv "$pending" "$plist"
  launchctl bootstrap "$domain" "$plist"
)
tail -n 40 "$HOME/Library/Logs/Share Build/server.log"
```

`$HOME/Library/Application Support/Share Build/data` 存放 `share.db`、SQLite WAL 和 `files/`；日志在 `~/Library/Logs/Share Build/`。停止服务可执行 `launchctl bootout "gui/$(id -u)/com.share-build.staging"`，不会删除数据。

## 4. 上线验收、更新和回滚

1. 不带身份访问 origin 的 `/api/me` 应为 `401`；不登录访问外部首页或 `/api/me` 应被 Access 拦截，外部 `/agent/install` 无需登录且应直接返回 `200`。`/ws` 未登录、`/agent/ws` 和 `/agent/host` 无有效 token 时，应拒绝连接。
2. 内测用户用浏览器完成 Access 登录。打开「接入本机」，确认安装地址与登录命令指向**内测域名**。在隔离的测试账号或临时 `HOME` 中安装 ccs（避免改写生产实例的本机配置），在浏览器生成 token，并在本机用生成的 `ccs login … --server https://share-build-staging.example.com` 命令登录，不在聊天中传 token。
3. 用测试会话从本机同步一条消息，确认网页显示；从网页发一条无敏感内容的消息，确认本机收到了。重启服务，确认会话记录和附件保留、ccs 重连后在线。
4. 用测试账号点开侧栏账号面板，点击「退出登录」，确认进入 Cloudflare 原生退出流程，`ccs status` 仍显示连接正常。通过以上验收后再把内测地址交给其他人。
5. 更新前备份整个数据目录（先停服务，或用一致性快照；不要在线只拷贝 `share.db`），并把旧 plist 备份到 `~/Library/LaunchAgents` 之外。构建新版本和生成新 plist 后，先 `launchctl bootout` 旧服务，替换 plist，再 `launchctl bootstrap` 并重新验收。回滚时恢复旧 plist 指向旧版本；不兼容的数据变更还须停服务并恢复对应备份。备份含会话、附件和 ccs token，须限制访问。

## 5. 正式实例的日常更新

下面假设正式实例跑在部署主机的 `~/share-build/releases/<提交>/`，LaunchAgent（例如 `com.share-build.server`）的 `ProgramArguments` 指向其中的 `server/server.mjs`；数据在 `~/share-build/data/`，备份放 `~/share-build/backups/`。服务端同时分发 `ccs.mjs`、Pi 扩展和文档，所以客户端改动也要按这个流程发版，同事再执行 `ccs update`。

在开发机的仓库里，从**已合入 main 的提交**发版：

```sh
host=deploy@your-mac.local                # 部署主机
label=com.share-build.server              # 正式服务的 LaunchAgent
url=https://share.example.com             # 正式实例地址
rev=$(git rev-parse HEAD)
prev=<当前线上的提交>                     # launchctl print gui/$(id -u)/$label 里能看到
# 1. 在部署主机上解出新版本；依赖没变就沿用上个版本的 node_modules（变了就在新目录里 npm ci --omit=dev），并跑测试
git archive --format=tar "$rev" | ssh "$host" "set -e; r=~/share-build/releases/$rev; test ! -e \$r; mkdir -p \$r; tar -xf - -C \$r
  cp -R ~/share-build/releases/$prev/server/node_modules \$r/server/; cd \$r/server && node --test *.test.mjs ../client/*.test.mjs"
# 2. 停服务、备份数据和 plist、指向新版本、启动
ssh "$host" "set -e; p=~/Library/LaunchAgents/$label.plist; b=~/share-build/backups/deploy-\$(date +%Y%m%d-%H%M%S)-${rev:0:7}
  mkdir -p \$b; cp \$p \$b/; launchctl bootout gui/\$(id -u)/$label; sleep 1; cp -Rp ~/share-build/data \$b/data
  /usr/libexec/PlistBuddy -c 'Set :ProgramArguments:1 /Users/<部署账号>/share-build/releases/$rev/server/server.mjs' \$p
  launchctl bootstrap gui/\$(id -u) \$p"
# 3. 验收：线上分发的 ccs.mjs 和这个提交一致
curl -fsS "$url/agent/ccs.mjs" | md5; git show "${rev}:client/ccs.mjs" | md5  # zsh 里要写 ${rev}，否则 :c 会被当成修饰符
```

回滚：把 plist 的 `ProgramArguments:1` 改回旧版本目录，`bootout` / `bootstrap` 一次即可；数据不兼容时再用对应备份里的 `data/` 覆盖。

### 手动测 ccs 客户端（不碰线上）

`CCS_CONFIG` 让 ccs 读另一份配置，配合本地服务端就能端到端测试，不会在线上留下测试会话：

```sh
DATA_DIR=$(mktemp -d) DEV_USER=me@example.test PORT=8799 PUBLIC_URL=http://127.0.0.1:8799 node server/server.mjs &
tok=$(curl -s -X POST http://127.0.0.1:8799/api/token | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')
echo "{\"server\":\"http://127.0.0.1:8799\",\"token\":\"$tok\"}" > /tmp/ccs-test.json
cd 某个项目 && CCS_CONFIG=/tmp/ccs-test.json node ~/share-build/client/ccs.mjs claude
```

注意：从仓库目录直接运行 `ccs.mjs claude` 会把用户级 MCP `ccs` 改指到仓库里的这份文件，测完用安装版的 `ccs claude` 启动一次（它发现注册的路径不是自己，会改回 `~/.ccs/ccs.mjs`）。工作模式的规则可以用 `node client/ccs.mjs privacy --profile` 查看；macOS 不把沙箱拒绝写进系统日志，排查时用 `claude --debug`，在 `~/.claude/debug/*.txt` 里找 `EPERM`。
