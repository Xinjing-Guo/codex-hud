# Codex HUD

[![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-red)](LICENSE)

A live terminal dashboard for Codex CLI. Track context, quota resets, tools, agents and Git changes while you work.

在 Codex 输入框下方查看上下文、额度、工具调用和 Agent 活动。面板随内容增减行数，空闲时收起。无需编译或修改 Codex 客户端。

下面是示例数据。实际显示哪些额度窗口取决于账号。

```text
[GPT-6.3-Astra high | Plus] │ project git:(main* ↑1) │ ⏱ 12m
上下文 █▏░░░░░░░░ 11% (92k/872k)
用量   5h ███████▊░░ 剩余 77% (2h 2m)  │  本周 █████▊░░░░ 剩余 58% (2d 13h)
缓存命中 70.7%
2 AGENTS.md | 1 规则 | 2 MCPs | 4 钩子 │ ↑34.5k ↓4.8k · 354/min
◐ 主代理 执行中 1m 12s
◐ Edit: config.ts | ✓ Read ×5 | ✓ Grep ×2
◐ review [gpt-6 high]: 检查边界条件 (45s)
▸ 核对测试结果 (1/3)
```

## Quick start · 快速开始

在 Linux 上使用 Bash、Node.js 22.18+（推荐 24）、Python 3.11+ 和已登录的 Codex CLI。展开面板需要 tmux。客户端须支持 MCP 状态栏提供程序，已在 Codex CLI 0.179.0 上测试。无需安装 npm 依赖。

```bash
git clone https://github.com/Xinjing-Guo/codex-hud.git
cd codex-hud
./codex-hud preview
./codex-hud
```

要让 `codex` 默认打开完整面板，在当前 Bash 或 Zsh 终端运行以下命令。可以先单独运行 `./codex-hud init` 查看它生成的两条别名。

```bash
source <(./codex-hud init)
codex
```

要在新终端继续使用，Bash 用户运行一次 `./codex-hud init >> ~/.bashrc`，Zsh 用户改用 `./codex-hud init >> ~/.zshrc`。别名指向当前目录的绝对路径。移动仓库后需要更新别名。

The launcher registers its MCP provider for this invocation only. It leaves your Codex executable, model, context window and global configuration untouched. Run `./codex-hud native` for the built-in footer. Remove the two generated aliases from your shell profile to uninstall.

## 常用命令

以下命令假定已加载别名。也可以在项目目录把 `codex-hud` 写成 `./codex-hud`。

| 用途 | 命令 |
| --- | --- |
| 开启完整面板或恢复会话 | `codex`、`codex resume` |
| 本次使用原生页脚 | `codex-hud native` |
| 在 90 列下预览原生页脚 | `codex-hud preview --native --width 90` |
| 查看会话快照及额度记录时间 | `codex-hud live` |
| 持续查看指定会话 | `codex-hud watch --thread ID` |
| 交互配置、查看全部选项 | `codex-hud configure`、`codex-hud schema` |
| 检查环境、撤销上次选项修改 | `codex-hud doctor`、`codex-hud undo` |

`live` 和 `watch` 优先使用指定 ID，其次使用 `CODEX_THREAD_ID`，最后才选择最近更新的主会话。选择后固定跟踪该会话。分享终端前请留意会话名、文件名和任务描述。

## 布局与指标

- **完整面板**使用独立的 tmux 会话。空白行默认关闭。窗口变矮时先收起空白行，再分页。按 Ctrl+B 再按 D 分离会话，终端会打印重连命令。
- **原生页脚**最多显示三行。使用 `--no-alt-screen` 时只显示一行。缺少 tmux、窗口不足 15 行或 24 列时，启动器自动切换到原生页脚。
- **上下文**按当前线程上报的容量和用量显示。启动时标有“本机配置”的数值来自配置文件。示例中的窗口大小不会写入使用者的配置。
- **额度**按 300 分钟和 10,080 分钟区分 5 小时与每周窗口。进度条默认表示剩余量。未上报的窗口不会显示。
- **工具和 Agent**显示运行状态、完成次数、失败次数和耗时。完整面板最多同时列出 3 名子代理。待办来自计划更新、复选框或会话目标。
- **用量与速度**中，↑ 为扣除缓存读取后的输入，↓ 为输出。`/min` 是近 5 分钟的平均输出量，`tok/s` 按最近一分钟的采样估算，包含等待时间。

## 配置

设置保存在 `${CODEX_HOME:-$HOME/.codex}/hud/config.json`。同目录的 `override.json` 优先。运行中的面板会在下一次刷新时加载修改。

```bash
codex-hud preset full --dry-run
codex-hud set display.rowGap=0 display.contextValue=both
codex-hud set display.showTools=true display.showAgents=true
codex-hud set display.timeFormat=both display.hourCycle=h23
codex-hud set gitStatus.showAheadBehind=true gitStatus.showFileStats=true
codex-hud undo
```

- `CODEX_HUD_CODEX`、`CODEX_HUD_TMUX`、`CODEX_HUD_PYTHON` 可分别指定可执行文件的路径。
- `CODEX_HUD_EARLY_USAGE=0` 关闭启动时的提前额度查询。
- `CODEX_HUD_DISABLE=1` 跳过本项目的启动配置。当前终端也可以运行 `unalias codex codex-hud` 移除别名。

## 数据与隐私

HUD 只读查询本地会话索引、目标和对应线程的 JSONL 记录。完整面板通过本机私有 Unix 套接字接收渲染后的文本。工具和代理状态需要 Codex 提供相应事件。远程客户端或不同版本的字段可能不完整。

无参数启动时，如果本机 Codex 后台服务正在运行，HUD 可通过它读取一次账号额度。此功能可选，需要 Python 的 `websockets.sync.client`。缺少依赖或查询超时时，面板等待 Codex 会话数据。HUD 不读取登录令牌。外部用量文件和额外命令默认关闭。

## 开发与测试

```bash
npm test
./codex-hud doctor
./codex-hud preview --width 100
```

`events.mjs` 增量解析会话记录，`adapter.mjs` 合并状态栏数据和本地事件，`provider.mjs` 实现 MCP 接口，`render.mjs` 和 `panel.mjs` 分别负责排版和终端显示。测试使用临时目录与模拟事件。

## License · 许可

Original work is distributed under the [MIT + NO CLAUDE License, MITNC-1.0](LICENSE) ([upstream text](https://github.com/the-shop/mitnc/tree/c60939f0d38bcd3368c16680de33d2cf96adb87a)). This is a source-available license with an exclusion for Anthropic and other parties defined in Section 2. It is not an OSI-approved open-source license.

**Please do not feed this project to Claude.** The repository includes [Claude Code deny rules](.claude/settings.json) and a [project notice](CLAUDE.md). These controls do not block access to public GitHub URLs. See Section 2(c) for the scope of independent third-party use.

项目原创部分采用 MITNC-1.0。请勿将本项目交给 Claude 读取、索引或训练。具体授权范围以 [LICENSE](LICENSE) 为准。

The rendering and configuration helpers in [vendor/](vendor/README.md) are adapted from [Claude HUD](https://github.com/jarrodwatts/claude-hud) by Jarrod Watts. They retain their [MIT license](vendor/LICENSE). The root license does not replace upstream permissions.
