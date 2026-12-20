---
name: hud
description: 查看、配置或排查本机 Codex 终端的 Claude HUD 风格状态栏。适用于上下文、额度、工具调用、子代理和待办显示问题。
---

用 `codex-hud live --thread "$CODEX_THREAD_ID"` 查看展开面板。加上 `--native` 可核对原生页脚。回放取自本地记录，说明额度快照的时间。原生页脚优先使用 Codex 提供的当前额度。按 300 分钟和 10,080 分钟识别窗口，周额度可能出现在主窗口。

修改前用 `codex-hud config` 和 `codex-hud schema 关键词` 确认设置。只调整用户要改的字段。用 `codex-hud preview --native display.showTools=true display.contextValue=both` 预览示例。用户已要求修改时，用 `codex-hud set` 加相同的键值保存，再回读真实会话核对。用 `codex-hud undo` 撤销上次配置变更。

排查时用 `codex-hud doctor`。启动器只在当前进程注册 MCP，单独运行 `codex mcp get weekly-hud` 可能查不到该服务。当前服务名为 `weekly-hud`，工具名为 `statusline`。调用工具只能得到资源地址。界面通过 `resources/read` 读取内容。加载启动别名后，在交互终端直接输入 `codex` 默认进入 full 模式，各组之间不留空行。面板先显示本机配置，收到会话数据后切换成实时值。`codex-hud native` 最多显示三行，`--no-alt-screen` 最多显示一行。不要为刷新显示而中断正在运行的任务。

完整说明见项目根目录的 `README.md`。报告用 `codex-hud report` 生成，不附原始日志、凭据或提示词。
