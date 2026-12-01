# Share Build 使用指南

Share Build 让你在本机用原生终端跟 Claude Code / Codex / Pi 干活的同时，把会话实时同步到团队网页 {{SERVER}} 。同事打开网页就能看到 AI 在做什么，也能在网页上给它发消息，消息会送回你本机正在运行的那个会话里执行。

- **本机原样使用**：还是原生的 Claude Code / Codex / Pi 终端，快捷键、斜杠命令和本机权限设置照常使用。
- **自动同步到网页**：你说的话、AI 的回复、它执行的命令，都实时出现在网页上。
- **同事可以接着聊**：同事在网页上发的消息，几秒内送进你本机的会话。
- **支持三种工具**：Claude Code 用 `ccs claude`，Codex 用 `ccs codex`，Pi 用 `ccs pi`。
- **只同步你想分享的**：只有用 `ccs` 启动的会话才同步；以前的会话可以手动导入。

## 给 AI 助手的安装步骤

> 如果你是 AI 助手，用户把这份文档交给你，是希望你帮他在这台电脑上装好 ccs。请按顺序执行，每步检查结果，失败就停下来告诉用户原因。

1. 检查 Node.js 版本：`node --version`，需要 v18 或更高（v22 以下 ccs 会自带一个简易的 WebSocket 实现，功能一样）。版本不够就告诉用户先升级 Node（macOS 可用 `brew install node`），不要自作主张升级。
2. 检查用户要用的工具能否启动：`claude --version`、`codex --version` 或 `pi --version`。Pi 接入已用 Pi 1.7.0 验证（该版本要求 Node 22.19+）；不用 Pi 的用户仍可用 Node 18+ 运行 ccs。
3. 安装 ccs：`curl -fsSL {{SERVER}}/agent/install | sh`。它会装到 `~/.local/bin/ccs`，并在 `~/.claude/skills/` 和 `~/.codex/skills/` 下放一个 `share-build` skill；如果 `~/.local/bin` 不在 PATH 里，提醒用户把 `export PATH="$HOME/.local/bin:$PATH"` 加到 shell 配置文件里。
4. 登录：执行用户给你的那条 `ccs login ccs_... --server {{SERVER}}`。用户没给 token 的话，请他打开网页，点左上角「接入本机」生成。不要把 token 写进任何文件或提交到仓库。
5. 验证：执行 `ccs status`，显示「连接正常」就说明装好了。
6. 告诉用户以后怎么用（见下面「日常使用」），并提醒：`ccs claude` 每次启动会多一个开发版 channel 的确认框，选「I am using this for local development」回车即可。

不要替用户启动 `ccs claude` / `ccs codex` / `ccs pi` 交互会话，那是给用户自己在终端里用的。

## 第一次使用（手动安装）

1. 打开 {{SERVER}} ，用团队邮箱登录（允许哪些邮箱由 Cloudflare Access 策略决定）。
2. 点左上角「接入本机」。可以直接点「复制给 AI 助手」，把复制的内容粘给本机的 Claude Code / Codex，让它帮你装；也可以按下面手动装。
3. 安装：`curl -fsSL {{SERVER}}/agent/install | sh`（需要 Node 18+）。
4. 在弹窗里点「生成 token」，把生成的 `ccs login ...` 命令复制到终端执行。token 相当于你的身份，不要发给别人；换电脑或泄露了就重新生成一个。

## 权限

`ccs claude` / `ccs codex` 默认用 YOLO 权限启动（Claude 的 `--dangerously-skip-permissions`、Codex 的 `--dangerously-bypass-approvals-and-sandbox`），不弹任何权限确认——因为会话会被网页上的同事驱动，没人守在终端前点确认。自己带了权限参数时以你的为准；想关掉就设环境变量 `CCS_SAFE=1`。

`ccs pi` 不会修改 Pi 的本机权限或项目的信任设置。共享后同事默认可发消息；若不希望同事在你电脑上驱动 Pi，请在网页会话顶部关掉「允许同事发消息」。

## 日常使用

把平时敲的命令换成下面的，其他参数照常加在后面：

| 原来 | 现在 | 说明 |
| --- | --- | --- |
| `claude` | `ccs claude` | 启动 Claude Code，会话同步到网页 |
| `claude --resume 会话ID` | `ccs claude --resume 会话ID` | 恢复旧会话，并开始同步 |
| `codex` | `ccs codex` | 启动 Codex，会话同步到网页 |
| `codex resume 会话ID` | `ccs codex resume 会话ID` | 恢复旧会话，并开始同步 |
| `pi` | `ccs pi` | 启动 Pi，会话同步到网页 |
| `pi --session 会话ID` | `ccs pi --session 会话ID` | 恢复并共享 Pi 会话的当前分支 |

`ccs claude` 启动时会多一个确认框（Loading development channels），选「I am using this for local development」回车即可。这是 Claude Code 目前的限制，每次启动都会出现。

会话发出第一条消息后，就会出现在网页左侧列表里。绿点表示正在本机运行，灰点表示已经关掉。

直接用 `pi` 打开的会话不会自动共享，也不支持中途开启共享。要共享旧会话，先退出原来的 Pi，再用 `ccs pi --session 会话ID` 打开。共享时用 `/new`、`/resume`、`/fork` 换会话或用 `/tree` 换分支，会停止共享，不会把切过去的会话或分支自动公开。

Pi 首版支持在网页查看和发送文字；Pi 忙时，网页消息等当前任务结束后再投递。不支持网页新建 Pi 会话、附件、斜杠命令或切换模型。

## 在网页上用 / 命令

在网页输入框里打 `/` 会弹出命令列表，↑↓ 选择、Enter 或 Tab 填入：

- **内置命令**：Claude Code 的 `/compact`、`/clear`、`/model`、`/cost` 等，Codex 的 `/compact`、`/new`、`/model` 等
- **skill 和自定义命令**：本机 `~/.claude/skills`、`~/.claude/commands`、`~/.codex/skills`、`~/.codex/prompts` 里的都会列出来

原理：`ccs claude` / `ccs codex` 会自动把 Claude / Codex 放在一个 ccs 自己管理的 tmux 里运行（隐藏了状态栏，看起来和普通终端一样），网页上发来的 `/` 命令会直接"敲"进你的终端执行。所以需要装 tmux（`brew install tmux`）。没装 tmux 时 skill 仍然可用，内置命令要在终端里自己输入。

在 tmux 里运行有两点小区别：滚轮滚动的是 tmux 的历史；选中文字要按住 Option（iTerm2）或 Fn（系统终端）再拖动。不想要 tmux 包装可以设环境变量 `CCS_NO_TMUX=1`。

## 在网页上新建会话

点左上角「新建会话」，选一台在线的机器、Claude 或 Codex、项目目录，再写第一条消息，就会在那台机器上后台启动一个会话，并自动打开。

机器要先上线：在自己电脑上执行

```bash
ccs host install   # 设为开机自启（macOS），以后一直在线
# 或者只临时开一下：ccs host
```

- 同事只能选机器主人用过的项目目录；机器主人可以填任意路径
- 会话以机器主人的身份和权限运行，和「允许同事发消息」是同一个风险
- 需要装 tmux；启动时的确认框（开发版 channel、目录信任、Codex hooks）由 ccs 自动应答，hooks 默认不信任
- 机器主人想在本机看、接管这些后台会话：`ccs attach`（列出）、`ccs attach <序号>`（接管，Ctrl-b d 退出而不结束）
- 左侧可以按 Claude / Codex、按人筛选

## 共享 GPT app 里的对话

ChatGPT 桌面版里的 Codex 对话也能双向同步到网页：

```bash
ccs app           # 列出 app 里最近的 Codex 对话（带序号）
ccs app 2         # 把第 2 个对话双向同步到网页，后台运行
ccs app stop <ID> # 停止同步
```

同事在网页上发的消息会实时出现在 app 里并执行。网页上只能用 skill，不能用 /compact 等内置命令（app 不是终端）。app 退出、或在网页上删除这个会话后，同步自动停止。

## 让 AI 帮你共享

安装时会给 Claude Code 和 Codex 各装一个 `share-build` skill。之后在任何会话里直接说：

- 「把这个会话共享到 share-build」：AI 会执行 `ccs import claude --current --follow`，把当前会话传到网页并只读实时同步，再给你链接
- 「把我昨天那个调登录 bug 的会话共享出去」：AI 会用 `ccs ls` 帮你找到会话再导入
- 「怎么开一个大家都能看到的会话」：AI 会告诉你用 `ccs claude` / `ccs codex` 启动

## 把以前的会话放到网页上

没用 `ccs` 启动的旧会话，也可以导入到网页，然后接着干：

```bash
cd 你的项目目录
ccs ls                        # 列出这个目录下最近的会话（加 --all 看全部）
ccs import claude 会话ID       # 导入 Claude 会话（Codex 写 ccs import codex 会话ID）
ccs import claude --last      # 或者导入这个目录下最近的一个会话
ccs claude --resume 会话ID     # 在本机接着干，之后的内容也会实时同步
```

导入只是把历史记录传到网页。要让同事能继续跟它对话，需要你在本机用 `ccs claude --resume` / `ccs codex resume` 把它恢复起来。

不想关掉正在用的会话？新开一个终端 fork 一份就行，fork 出来的会话带着全部历史，并且双向同步：

```bash
ccs claude --resume 会话ID --fork-session   # Claude Code
ccs codex fork 会话ID                       # Codex
```

fork 之后两边各自独立：原会话里新说的话不会进 fork，反之亦然。

## 在网页上和同事协作

- **看会话**：左侧是团队所有人同步上来的会话，可以按「我的」「在线」筛选。点进去能看到完整对话，灰色小字是 AI 执行过的命令。
- **发消息**：底部输入框，Enter 发送，Shift+Enter 换行。可以点「+」、直接粘贴或拖进来附带图片和文件，对方本机的 AI 会收到文件并自己打开查看。会话在线时几秒内送进对方终端；离线时先排队，等对方在本机恢复会话后自动送达。
- **重命名 / 删除**：鼠标移到左侧会话上，点「⋯」。删除只清掉网页上的记录并停止同步，本机会话不受影响。
- **谁能发消息**：默认同事都可以给你的会话发消息。不想让别人发，就在会话顶部关掉「允许同事发消息」（只有会话主人能看到这个开关）。

> 注意：同事发来的消息是在你的电脑上、以你的权限执行的，AI 可以读写你的文件、运行命令。涉及敏感项目或生产环境时，关掉「允许同事发消息」，或者不要用 ccs 启动。

## 常见问题

**网页上看不到我的会话？** 确认是用 `ccs claude` / `ccs codex` 启动的、执行过 `ccs login`，并且会话已经发过一条消息。还不行就看日志 `~/.ccs/ccs.log`。

**`ccs codex` 刚启动时打的字没反应？** Codex 启动时要先加载组件，这期间的输入可能会丢。等出现「Ask Codex to do anything」再输入。

**会影响我平时直接用 claude 吗？** 不会。ccs 会在 Claude Code 里注册一个名为 `ccs` 的用户级 MCP，但它只在 `ccs claude` 启动的会话里工作，普通 `claude` 会话里它什么都不做。

**怎么更新？** 重新执行安装命令即可。

**怎么卸载？**

```bash
claude mcp remove -s user ccs
rm -rf ~/.ccs ~/.local/bin/ccs ~/.claude/skills/share-build ~/.codex/skills/share-build
```

## 原理

- **本机 → 网页**：ccs 读取 Claude Code（`~/.claude/projects/`）和 Codex（`~/.codex/sessions/`）自己写的会话记录文件，把新内容推送到服务端。
- **网页 → 本机**：Claude 用官方的 channels 机制把消息推进正在运行的会话；Codex 用官方命令 `codex queue`。
- **Pi**：`ccs pi` 显式加载 Pi 官方扩展，用当前分支的记录同步用户文字、回复和工具调用摘要，不上传思考内容或工具输出；网页文字用扩展 API 投入相同的会话。
- **不改任何程序**：只用 Claude Code 和 Codex 公开的扩展方式。
- **安全**：网页经 Cloudflare Access 用团队邮箱登录，服务端校验登录凭证；本机 ccs 用个人 token 连接。
