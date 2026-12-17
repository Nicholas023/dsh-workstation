#!/usr/bin/env bash
# Install the dsh-workstation bundle next to a private DSH home (POSIX counterpart
# of install.ps1). Nothing here touches a running DSH installation, and the script
# never builds, installs packages, or runs git.
#
# Target layout:
#   $APP_DIR/runtime/            pnpm deploy output: node_modules/@deepseek-ai/dsh (real files)
#   $APP_DIR/workstation/        this bundle: lib/, package.json, cordis.patch.yml, locale/
#   $APP_DIR/start.sh            generated launcher (DSH_HOME + node <runtime bin> --profile workstation)
#   $DATA_DIR/profiles/workstation/   the private profile (manifest, patch layer, node_modules)
#   $DATA_DIR/workstation/       the bundle's dataDir (ledger sqlite, settings)
#   $SANDBOX_DIR/               agent worktrees, task books, attachments, controlled inbox
#
# The runtime must be deployed before this script runs; it is never modified here.
#
# Usage:
#   scripts/install.sh [-a APP_DIR] [-d DATA_DIR] [-s SANDBOX_DIR] [-p PORT] [-n NODE] [-f]
set -euo pipefail

APP_DIR="$HOME/dsh-workstation/app"
DATA_DIR="$HOME/dsh-workstation/data"
SANDBOX_DIR=""
PORT=18082
# Empty means: use $DSH_NODE_EXECUTABLE, else node from PATH.
NODE_BIN=''
FORCE=0

# Windows paths only make sense inside PowerShell; a Git-Bash/MSYS build would
# also need '/d/...' for its own file operations while DSH_HOME must stay a
# native 'D:\...' path. Refuse instead of writing a half-broken install.
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    echo "install.sh targets POSIX systems. On Windows use:" >&2
    echo "  powershell -ExecutionPolicy Bypass -File workstation\\scripts\\install.ps1" >&2
    exit 1
    ;;
esac

while getopts ':a:d:s:p:n:fh' opt; do
  case "$opt" in
    a) APP_DIR="$OPTARG" ;;
    d) DATA_DIR="$OPTARG" ;;
    s) SANDBOX_DIR="$OPTARG" ;;
    p) PORT="$OPTARG" ;;
    n) NODE_BIN="$OPTARG" ;;
    f) FORCE=1 ;;
    h) sed -n '2,/^set -euo/{/^set -euo/d;p}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option -$OPTARG" >&2; exit 2 ;;
  esac
done

step() { printf '==> %s\n' "$1"; }
note() { printf '    %s\n' "$1"; }

BUNDLE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ -z "$SANDBOX_DIR" ]; then
  SANDBOX_DIR="$(dirname "$DATA_DIR")/sandbox"
fi
canonical_target() {
  local target="$1" suffix='' leaf parent resolved
  case "$target" in /*) ;; *) target="$PWD/$target" ;; esac
  while [ ! -e "$target" ] && [ ! -L "$target" ]; do
    leaf="${target##*/}"
    [ -n "$leaf" ] && suffix="/$leaf$suffix"
    parent="${target%/*}"
    [ -n "$parent" ] || parent='/'
    target="$parent"
  done
  if [ -d "$target" ]; then
    resolved="$(cd "$target" && pwd -P)"
  else
    parent="${target%/*}"; leaf="${target##*/}"
    [ -n "$parent" ] || parent='/'
    resolved="$(cd "$parent" && pwd -P)/$leaf"
  fi
  printf '%s%s\n' "${resolved%/}" "$suffix"
}
paths_overlap() {
  local left="${1%/}" right="${2%/}"
  [ -n "$left" ] || left='/'
  [ -n "$right" ] || right='/'
  if [ "$left" = "$right" ] || [ "$left" = '/' ] || [ "$right" = '/' ]; then return 0; fi
  case "$left/" in "$right/"*) return 0 ;; esac
  case "$right/" in "$left/"*) return 0 ;; esac
  return 1
}
APP_DIR="$(canonical_target "$APP_DIR")"
DATA_DIR="$(canonical_target "$DATA_DIR")"
SANDBOX_DIR="$(canonical_target "$SANDBOX_DIR")"
if paths_overlap "$APP_DIR" "$DATA_DIR" || paths_overlap "$APP_DIR" "$SANDBOX_DIR" || paths_overlap "$DATA_DIR" "$SANDBOX_DIR"; then
  echo "AppDir, DataDir and SandboxDir must be separate sibling trees: '$APP_DIR', '$DATA_DIR', '$SANDBOX_DIR'" >&2
  exit 1
fi
APP_BUNDLE_DIR="$APP_DIR/workstation"
PROFILE_DIR="$DATA_DIR/profiles/workstation"
DATA_WORK_DIR="$DATA_DIR/workstation"

# ---- 1. Preconditions -------------------------------------------------------

step '检查安装源'
[ -f "$BUNDLE_DIR/package.json" ] || { echo "missing bundle manifest: $BUNDLE_DIR/package.json" >&2; exit 1; }
[ -f "$BUNDLE_DIR/lib/index.js" ] || { echo "missing build output: $BUNDLE_DIR/lib/index.js — run: cd workstation && pnpm exec tsdown" >&2; exit 1; }
[ -f "$BUNDLE_DIR/cordis.patch.yml" ] || { echo "missing bundle patch: $BUNDLE_DIR/cordis.patch.yml" >&2; exit 1; }
RUNTIME_BIN="$APP_DIR/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js"
if [ ! -f "$RUNTIME_BIN" ]; then
  echo "missing deployed runtime: $RUNTIME_BIN" >&2
  echo "Deploy it first from the repository root (see workstation/README.md, Deploy):" >&2
  echo "  pnpm --filter dsh-workstation-deploy-root deploy --prod --config.allow-unused-patches=true \\" >&2
  echo "    --config.node-linker=hoisted --config.pnpmfile=<repo>/scripts/python-runtime-deploy.pnpmfile.mjs \\" >&2
  echo "    --config.link-workspace-packages=true --config.hoist-workspace-packages=false \"$APP_DIR/runtime\"" >&2
  echo "then materialize the staged links with scripts/build-exe-for-python-sdk-staging.ts." >&2
  exit 1
fi
note "runtime: $RUNTIME_BIN"

# Resolve node once and bake its absolute path into the launcher: the install must
# not depend on what PATH happens to contain when the workstation is started later.
# Only a node launcher works; DSH_NODE_EXECUTABLE may point at an Electron app, so a
# value whose basename is not node is reported and skipped.
if [ -z "$NODE_BIN" ]; then
  CANDIDATE="${DSH_NODE_EXECUTABLE:-}"
  case "$(basename "$CANDIDATE" 2>/dev/null)" in
    node|node.exe)
      if [ -x "$CANDIDATE" ]; then
        NODE_BIN="$CANDIDATE"
      fi
      ;;
    '')
      ;;
    *)
      note "ignoring DSH_NODE_EXECUTABLE (not a node launcher): $DSH_NODE_EXECUTABLE"
      ;;
  esac
fi
if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "no node executable: put node on PATH, pass -n, or set DSH_NODE_EXECUTABLE (DSH 0.3.0-rc.3 requires node ^24.22.3 || >=26.13.1)" >&2
  exit 1
fi
NODE_BIN="$(cd "$(dirname "$NODE_BIN")" && pwd)/$(basename "$NODE_BIN")"
NODE_VERSION="$("$NODE_BIN" --version 2>/dev/null || true)"
if ! "$NODE_BIN" -e 'const [major, minor, patch] = process.versions.node.split("-")[0].split(".").map(Number); const ok = (major === 24 && (minor > 22 || (minor === 22 && patch >= 3))) || (major > 26 || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)))); process.exit(ok ? 0 : 1)' >/dev/null 2>&1; then
  echo "unsupported node version ${NODE_VERSION:-unknown} at $NODE_BIN: DSH 0.3.0-rc.3 requires node ^24.22.3 || >=26.13.1" >&2
  exit 1
fi
note "node:    $NODE_BIN"

if [ -e "$APP_BUNDLE_DIR" ] && [ "$FORCE" -ne 1 ]; then
  echo "$APP_BUNDLE_DIR already exists; pass -f to replace it" >&2
  exit 1
fi

# ---- 2. Directories ---------------------------------------------------------

step '创建目录'
for directory in "$APP_DIR" "$DATA_DIR" "$PROFILE_DIR" "$DATA_WORK_DIR" \
                 "$SANDBOX_DIR" "$SANDBOX_DIR/inbox" \
                 "$SANDBOX_DIR/worktrees" "$SANDBOX_DIR/.dsh-workstation/tasks/attachments"; do
  mkdir -p "$directory"
  note "$directory"
done
APP_BUNDLE_DIR="$APP_DIR/workstation"
PROFILE_DIR="$DATA_DIR/profiles/workstation"
DATA_WORK_DIR="$DATA_DIR/workstation"
RUNTIME_BIN="$APP_DIR/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js"

# ---- 3. Bundle files --------------------------------------------------------

step '安装 bundle 文件'
rm -rf "$APP_BUNDLE_DIR"
mkdir -p "$APP_BUNDLE_DIR"
cp -R "$BUNDLE_DIR/lib" "$APP_BUNDLE_DIR/"
cp "$BUNDLE_DIR/package.json" "$APP_BUNDLE_DIR/"
cp "$BUNDLE_DIR/cordis.patch.yml" "$APP_BUNDLE_DIR/"
if [ -d "$BUNDLE_DIR/locale" ]; then
  cp -R "$BUNDLE_DIR/locale" "$APP_BUNDLE_DIR/"
else
  note '没有 locale/，跳过'
fi
# 独立工作台前端的构建产物由 Host 插件托管。
if [ -f "$BUNDLE_DIR/ui/dist/index.html" ]; then
  mkdir -p "$APP_BUNDLE_DIR/ui"
  cp -R "$BUNDLE_DIR/ui/dist" "$APP_BUNDLE_DIR/ui/"
  note '已复制 ui/dist（工作台前端）'
else
  note '没有 ui/dist，工作台前端未构建（cd workstation/ui && pnpm exec vite build）'
fi
note "$APP_BUNDLE_DIR"

# ---- 4. Profile manifest ----------------------------------------------------

step '生成 profile'
# The profile lives at <DATA_DIR>/profiles/workstation; the link must reach
# <APP_DIR>/workstation, so compute it instead of hardcoding a depth (a hardcoded
# '../workstation' would resolve back into the profile directory).
if command -v realpath >/dev/null 2>&1; then
  RELATIVE_BUNDLE="$(realpath --relative-to="$PROFILE_DIR" "$APP_BUNDLE_DIR")"
else
  RELATIVE_BUNDLE="$(python3 -c 'import os,sys; print(os.path.relpath(sys.argv[2], sys.argv[1]))' "$PROFILE_DIR" "$APP_BUNDLE_DIR")"
fi

cat > "$PROFILE_DIR/package.json" <<EOF
{
  "name": "dsh-workstation-profile",
  "private": true,
  "version": "0.0.0",
  "dependencies": {
    "dsh-workstation": "link:$RELATIVE_BUNDLE"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "dsh-workstation"
      ]
    }
  }
}
EOF
note "$PROFILE_DIR/package.json  (dsh-workstation -> $RELATIVE_BUNDLE)"

cat > "$PROFILE_DIR/pnpm-workspace.yaml" <<'EOF'
packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
EOF

# The bundle layer deliberately declares the Host row without config; this layer
# supplies the one field the plugin refuses to start without.
#
# The profile patch is also where deployment-specific configuration lives (extra
# model providers, for example). Reinstalling must not destroy it: an existing
# file is kept and only gets the required dataDir field added when that field is
# missing. A first install writes the minimal base layer.

# 单引号 YAML 标量：内部单引号翻倍。
quote_yaml() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/''/g")"
}

PROFILE_PATCH="$PROFILE_DIR/cordis.patch.yml"
DATA_DIR_LINE="    dataDir: $(quote_yaml "$DATA_WORK_DIR")"
APP_DIR_LINE="    appDir: $(quote_yaml "$APP_DIR")"
SANDBOX_DIR_LINE="    sandboxDir: $(quote_yaml "$SANDBOX_DIR")"
if [ -f "$PROFILE_PATCH" ]; then
  WORKSTATION_ROW=$(awk '/^[[:space:]]*-[[:space:]]*id:[[:space:]]*"?dsh-workstation"?[[:space:]]*$/ { inrow=1; next } inrow && /^-[[:space:]]/ { exit } inrow { print }' "$PROFILE_PATCH")
else
  WORKSTATION_ROW=''
fi

if [ -f "$PROFILE_PATCH" ]; then
  MISSING_PATCH_LINES=''
  if ! printf '%s\n' "$WORKSTATION_ROW" | grep -Eq '^[[:space:]]+dataDir[[:space:]]*:'; then
    MISSING_PATCH_LINES="$DATA_DIR_LINE"
  fi
  if ! printf '%s\n' "$WORKSTATION_ROW" | grep -Eq '^[[:space:]]+appDir[[:space:]]*:'; then
    if [ -n "$MISSING_PATCH_LINES" ]; then MISSING_PATCH_LINES="$MISSING_PATCH_LINES"$'\n'; fi
    MISSING_PATCH_LINES="$MISSING_PATCH_LINES$APP_DIR_LINE"
  fi
  if ! printf '%s\n' "$WORKSTATION_ROW" | grep -Eq '^[[:space:]]+sandboxDir[[:space:]]*:'; then
    if [ -n "$MISSING_PATCH_LINES" ]; then MISSING_PATCH_LINES="$MISSING_PATCH_LINES"$'\n'; fi
    MISSING_PATCH_LINES="$MISSING_PATCH_LINES$SANDBOX_DIR_LINE"
  fi
  if [ -z "$MISSING_PATCH_LINES" ]; then
    note "保留已有 patch 层（未改动）：$PROFILE_PATCH"
  else
    # Keep every user line and add missing Host fields to the existing row.
    awk -v ins="$MISSING_PATCH_LINES" '
      { lines[NR] = $0 }
      END {
        n = NR
        row = 0
        for (i = 1; i <= n; i++) {
          if (lines[i] ~ /^[[:space:]]*-[[:space:]]*id:[[:space:]]*"?dsh-workstation"?[[:space:]]*$/) { row = i; break }
        }
        for (i = 1; i <= n; i++) {
          print lines[i]
          if (row == 0) continue
          if (i == row) {
            # Look ahead for a config: line inside this row.
            end = n + 1
            for (j = row + 1; j <= n; j++) {
              if (lines[j] ~ /^-[[:space:]]/) { end = j; break }
            }
            cfg = 0
            for (j = row + 1; j < end; j++) {
              if (lines[j] ~ /^[[:space:]]+config:[[:space:]]*$/) { cfg = j; break }
            }
            if (cfg == 0) { print "  config:"; print ins }
          }
          if (i == cfg) { print ins }
        }
        if (row == 0) {
          print ""
          print "- id: dsh-workstation"
          print "  config:"
          print ins
        }
      }
    ' "$PROFILE_PATCH" > "$PROFILE_PATCH.tmp"
    mv "$PROFILE_PATCH.tmp" "$PROFILE_PATCH"
    note "保留已有 patch 层，并补上缺失的 Host 配置：$PROFILE_PATCH"
  fi
else
  {
    echo '# dsh-workstation profile layer, applied after every bundle layer.'
    echo '#'
    echo '# `config.dataDir` is required by the dsh-workstation Host plugin: the ledger'
    echo '# database and settings live under it; task worktrees and plans live under sandboxDir.'
    echo '- id: dsh-workstation'
    echo '  config:'
    echo "$DATA_DIR_LINE"
    echo "$APP_DIR_LINE"
    echo "$SANDBOX_DIR_LINE"
  } > "$PROFILE_PATCH"
  note "写入基础 patch 层：$PROFILE_PATCH"
fi

# ---- 5. Bundle resolution for the profile ----------------------------------

step '链接 bundle 到 profile'
mkdir -p "$PROFILE_DIR/node_modules"
ln -sfn "$APP_BUNDLE_DIR" "$PROFILE_DIR/node_modules/dsh-workstation"
note "$PROFILE_DIR/node_modules/dsh-workstation -> $APP_BUNDLE_DIR"

# ---- 6. Launcher ------------------------------------------------------------

step '生成启动脚本'
# The launcher runs the deployed CLI under the resolved node executable:
#   node <runtime bin> --profile workstation --port <port>
# There is no `web` subcommand; --profile picks the surface, and that profile's
# bundle layers decide the plugins. The launcher passes only the web app's own
# flags (--port, --host, --no-open, ...).
#
# Quote one value as a POSIX single-quoted literal (works on bash 3.2, which has
# no ${var@Q}).
quote_sh() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}
DATA_HOME_LITERAL="$(quote_sh "$DATA_DIR")"
NODE_LITERAL="$(quote_sh "$NODE_BIN")"
RUNTIME_LITERAL="$(quote_sh "$RUNTIME_BIN")"

cat > "$APP_DIR/start.sh" <<EOF
#!/usr/bin/env bash
# Generated by workstation/scripts/install.sh.
# Sets DSH_HOME to the workstation data root, then runs the deployed dsh CLI under
# node to boot the 'workstation' profile (dsh-base + dsh-web-app + dsh-workstation).
set -euo pipefail
PORT="\${PORT:-$PORT}"
export DSH_HOME=$DATA_HOME_LITERAL
echo "DSH_HOME=\$DSH_HOME"
echo "node $RUNTIME_BIN --profile workstation --port \$PORT"
exec $NODE_LITERAL $RUNTIME_LITERAL --profile workstation --port "\$PORT" "\$@"
EOF
chmod +x "$APP_DIR/start.sh"
note "$APP_DIR/start.sh"

# ---- 7. Next steps ----------------------------------------------------------

printf '\n安装完成（未启动任何进程）。\n'
printf '  启动器：  %s\n' "$APP_DIR/start.sh"
printf '  DSH_HOME：%s\n' "$DATA_DIR"
printf '  dataDir： %s\n' "$DATA_WORK_DIR"
printf '  sandbox： %s\n' "$SANDBOX_DIR"
printf '\n下一步：\n'
printf '  1. 确认 runtime 可用：%s %s --version\n' "$NODE_BIN" "$RUNTIME_BIN"
printf '  2. 启动：        %s\n' "$APP_DIR/start.sh"
printf '  3. 模型凭据写在 %s/.credentials.yaml 的 refs 段，或到 Web 设置页填写；启动脚本不读取任何 key 文件。\n' "$DATA_DIR"
