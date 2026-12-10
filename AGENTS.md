# 工作区约定

本文件是给在本工作区工作的 AI 助手（DSH）的规则，优先级高于助手的通用习惯。

## 会话开始时：自动重新挂载 codeidx

代码索引（codeidx）建立在内存中，DSH 重启后索引会丢失。**每次会话开始，在动手定位或修改代码之前，必须先确认并恢复挂载**，不要等用户提醒：

1. 调用 `list_mounted_projects`，检查本工作区是否已挂载。
   本工作区根目录（绝对路径）：`D:\DSH-Files-v2\02-DSH开发\dsh-superagent-prototype`
2. 若未挂载，调用 `mount_project` 挂载上述路径，参数 `auto_sync: true`，
   让文件变更自动同步索引（这才构成对代码的持续跟踪）。
3. 挂载后用 `sync_project` 或 `get_repo_map` 校验索引可用再继续干活。

挂载失败时不要静默降级成 grep，直接报告失败原因。

## 代码检索的分工

- **定位与理解代码**：用 codeidx，顺序 `search_code` → `get_file_outline` → `read_symbol` → `trace_calls`。
  改一个底层函数前，先用 `trace_calls` 看清它波及哪些上层调用方。
- **查配置、文档、非代码文本**：用 `ops_grep` / `ops_read_files`。
  codeidx 会跳过 `.md`、`.yml` 等非代码文件，git 管理全部文件而 codeidx 只索引其中可解析的代码文件，
  两者是互补关系，不是重复。

## 版本管理

本仓库已用 git 管理，主分支 `main`，当前无远端。改动前先确认工作区是否 clean，
避免把无关修改混进同一个提交。

本仓库是单机自用的二次开发基线，源自上游 `deepseek-ai/dsh-superagent-prototype` 的 0.1.0
源码快照（提交 `49691d1` 记录了来源），但**此后与上游无关**：不要添加 upstream 远端，
不要提议与上游比对或合并上游更新，也不要为此消耗用户的决策时间。
