export function installScript(publicUrl) {
  const base = "'" + publicUrl.replace(/\/+$/, '').replace(/'/g, "'\\''") + "'"
  return `#!/bin/sh
set -e
if ! command -v node >/dev/null 2>&1; then echo "没找到 node：请先安装 Node.js 18 或更高版本（https://nodejs.org）" >&2; exit 1; fi
if [ "$(node -p 'Number(process.versions.node.split(".")[0])')" -lt 18 ]; then echo "node 版本太低（$(node -v)），需要 18 或更高" >&2; exit 1; fi
base=${base}
mkdir -p "$HOME/.ccs" "$HOME/.local/bin"
tmp=$(mktemp -d "$HOME/.ccs/.install.XXXXXX")
trap 'rm -rf "$tmp"' 0
trap 'exit 1' HUP INT TERM

download() {
  curl -fsSL --max-time 60 "$base/agent/$1" -o "$tmp/$1"
  if [ ! -s "$tmp/$1" ]; then echo "下载到空文件：$1" >&2; exit 1; fi
}

# 先下完所有文件；下载失败时不覆盖正在用的版本。
download attachment-format.mjs
download pi-share.ts
download ccs.mjs
node --check "$tmp/ccs.mjs"

# 只给装了的工具添加 skill；Pi 可以在首次启动前安装。
set --
for d in "$HOME/.claude" "$HOME/.codex"; do
  if [ -d "$d" ]; then set -- "$@" "$d"; fi
done
pi_dir="\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
case "$pi_dir" in
  '~') pi_dir="$HOME" ;;
  '~/'*) pi_dir="$HOME/\${pi_dir#'~/'}" ;;
esac
if [ -n "\${PI_CODING_AGENT_DIR:-}" ] || [ -d "$pi_dir" ] || command -v pi >/dev/null 2>&1; then
  set -- "$@" "$pi_dir"
fi
if [ "$#" -gt 0 ]; then download skill.md; fi

printf '#!/bin/sh\\nexec node "$HOME/.ccs/ccs.mjs" "$@"\\n' > "$tmp/ccs"
chmod +x "$tmp/ccs"
mv -f "$tmp/attachment-format.mjs" "$HOME/.ccs/attachment-format.mjs"
mv -f "$tmp/pi-share.ts" "$HOME/.ccs/pi-share.ts"
mv -f "$tmp/ccs.mjs" "$HOME/.ccs/ccs.mjs"
mv -f "$tmp/ccs" "$HOME/.local/bin/ccs"
for d do
  mkdir -p "$d/skills/share-build"
  cp "$tmp/skill.md" "$d/skills/share-build/SKILL.md"
  echo "已安装 share-build skill 到 $d/skills/share-build"
done
echo "ccs 已安装到 ~/.local/bin/ccs（需要 Node 18+）"
if ! command -v tmux >/dev/null 2>&1 && command -v brew >/dev/null 2>&1; then
  echo "安装 tmux（ccs 用它托管会话：关掉终端窗口会话也不会结束）…"
  HOMEBREW_NO_AUTO_UPDATE=1 brew install tmux >/dev/null 2>&1 || true
fi
command -v tmux >/dev/null 2>&1 || echo "提示：没检测到 tmux。没有它，关掉终端窗口会话就会结束，网页上也执行不了 /compact 等内置命令；请先装上（brew install tmux）"
`
}
