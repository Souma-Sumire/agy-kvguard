# 第三方声明与开源致谢

`agy-kvguard` 基于 MIT 许可证发布，修改自 [zou172866/Antigravity-agy-dart](https://github.com/zou172866/agy-dart)。以下保留当前代码库中仍在使用的上游 MIT 组件版权声明及设计参考致谢（原上游中的 `fast/` 模块已从本仓库移除，不再包含其源码）。

## 直接复用或修改的 MIT 组件

### zou172866/Antigravity-agy-dart（MIT License）

- 仓库地址：https://github.com/zou172866/agy-dart
- 许可协议：MIT License
- 复用与修改内容：CLI 输出过滤（`hooks/filter-rules.mjs`、`hooks/cli-filter.mjs`）、前缀稳定启动上下文（`hooks/session-start.mjs`）、缓存分析与看门狗机制（`context/lib/cache-analyzer.js`、`context/lib/watchdog*.js`）、压缩交接摘要（`context/lib/handoff.js`）、配置加载（`context/lib/config.js`）及符号大纲与差异工具等核心模块。

```text
MIT License

Copyright (c) 2026 agy-dart contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Domush/antigravity-plugin-context-mode（MIT License）

- 仓库地址：https://github.com/Domush/antigravity-plugin-context-mode
- 许可协议：MIT License
- 复用与修改内容：本地 `node:sqlite` + FTS5 存储引擎（`context/lib/store.js`、`context/lib/store/`）、沙盒执行器（`context/lib/executor.js`）、MCP 工具层（`context/lib/tools.js`、`context/server.js`）及 `PreToolUse` 大文件读取保护逻辑（`hooks/pre-tool-use.mjs`）。

```text
MIT License

Copyright (c) 2026 Phillip Webber

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 上游设计参考致谢

本仓库继承的部分模块在原作者实现时参考了以下开源项目的设计思路（仅借鉴设计模式，未包含非 MIT 项目源码）：

- [mpecan/tokf](https://github.com/mpecan/tokf)（MIT）：声明式 CLI 输出过滤规则
- [uuie/agent-cache-optimizer](https://github.com/uuie/agent-cache-optimizer)（MIT）：前缀稳定排序与工具 Schema 稳定性
- [rkolesnichenko/ccdrift](https://github.com/rkolesnichenko/ccdrift)（MIT）：Transcript 缓存命中归因与 TTL 追踪
- [ooples/token-optimizer-mcp](https://github.com/ooples/token-optimizer-mcp)（MIT）：会话级文件读取去重与编辑失效
- [tobi/qmd](https://github.com/tobi/qmd)（MIT）：按标题感知的 Markdown 分块索引
- [DeusData/codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) 与 [tirth8205/code-review-graph](https://github.com/tirth8205/code-review-graph)（MIT）：按 `git HEAD` 缓存的导入热点图
- [lennartschoch/opencode-cache-compact](https://github.com/lennartschoch/opencode-cache-compact)（MIT）：压缩交接摘要设计
- [daoif/tokless](https://github.com/daoif/tokless)、[headroomlabs-ai/headroom](https://github.com/headroomlabs-ai/headroom)：代码大纲与 JSON 压缩思路
- [mksglu/context-mode](https://github.com/mksglu/context-mode)（ELv2，无源码）、[rtk-ai/rtk](https://github.com/rtk-ai/rtk)（BUSL-1.1，无源码）、[Tarquinen/opencode-dynamic-context-pruning](https://github.com/Tarquinen/opencode-dynamic-context-pruning)（AGPL-3.0，无源码）、[the-cybersapien/claude-cache](https://github.com/the-cybersapien/claude-cache)（Apache-2.0，无源码）、[huiliyi37/Tianshu-harness](https://github.com/huiliyi37/Tianshu-harness)（Apache-2.0，无源码）、[chhl-ui/PRTS-Harness](https://github.com/chhl-ui/PRTS-Harness)（Apache-2.0，无源码）：概念架构参考
