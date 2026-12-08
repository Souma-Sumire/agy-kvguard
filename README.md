# agy-kvguard

自用小插件，修改自[Antigravity-agy-dart](https://github.com/zou172866/agy-dart)。

用来省 token、防上下文爆炸、保住 KV 缓存的小工具，定位为与 `agy-fast` 等效率插件配合使用的纯缓存与上下文保护插件。

## 原插件自带的功能

以下核心能力继承自原插件并保留下来：

### 命令输出自动瘦身
跑编译、测试或抓日志时，终端动辄吐出几千行内容。插件会自动拦截这类长命令的输出，只把摘要和报错信息留给 AI，完整日志存进本地 SQLite 数据库，AI 需要查细节时再去里面搜。

### 拦住 AI 乱读大文件
遇到大文件时，如果 AI 打算直接全文读取，插件会先拦下来，给它一份函数和段落目录，让它只按行号读取真正需要的那一小块。

### 文档和网页本地检索
可以把本地文档目录或网页链接预先索引到本地数据库，之后 AI 只需要按关键词去查相关段落，不用每次都把整份文档塞进对话。

### 沙盒里处理大数据
遇到几万行的日志或超大的 JSON 数据，可以让 AI 直接在沙盒里运行 Python、Node.js 或命令行脚本做统计和过滤，只把算好的结果带回对话。提供 `ctx_execute`、`ctx_batch`、`ctx_index`、`ctx_search`、`ctx_resume`、`ctx_stats`、`ctx_doctor` 和 `ctx_purge` 工具。

### 上下文水位提醒与压缩后找回记忆
上下文快满时界面会给出水位提醒；执行 `/compact` 压缩对话后，插件会自动把之前的待办任务和你的约束条件捞回来，帮助 AI 接着干活不丢记忆。

### 后台 KV 缓存保活
延续了原插件的看门狗保活思路，在对话空闲期间帮忙维持缓存活性，并在插件版中改为默认开启自动保活。

## 我们新增的功能

### 输入框旁实时倒计时与保活开关
在对话输入框旁边直接显示当前 KV 缓存的剩余有效时间，并附带一个开关按钮，随时可以手动切换是否开启自动保活。

![实时倒计时与保活面板](assets/kv-countdown-active.png)

### 缓存过期发送拦截
当缓存已经过期、倒计时归零时，胶囊会切换为红色警告状态；此时如果点击发送消息，会先弹出二次确认框，避免手滑发出导致整段历史缓存重算浪费额度。

![缓存已过期警告状态](assets/kv-countdown-expired.png)

### 对话中途切换模型拦截
如果在同一个对话进行到一半时切换了模型，点击发送同样会弹出确认提示，防止误切模型打断原有缓存前缀。

![切换模型或思考强度拦截确认](assets/kv-model-switch-guard.png)

### 事件驱动改造与性能精简
将缓存计时器 sidecar 和看门狗从定时轮询改为事件驱动，并清理了大量冗余代码和旧逻辑，降低内存占用并加快插件响应速度。

## 我们去掉的功能

### 移除了自带的 fast 工具集
原插件内置了一套批量搜索、批量编辑、文件切片和并发命令检查工具（原 `fast` 模块）。本插件将这部分完全剥离，专注做上下文过滤与缓存保护，日常文件搜索和编辑交给专门的同类插件（如 `agy-fast`）处理，避免工具重复。

### 移除了冗余与历史遗留模块
去掉了原插件中与当前目标无关的遗留分支、重复封装和未使用的扩展逻辑，仅保留最核心的上下文沙盒、Hook 拦截和保活倒计时。

## 参考与配置

- 工具路由规则：[rules/AGENTS.md](rules/AGENTS.md)
- 使用说明与过滤规则示例：[skills/agy-kvguard/SKILL.md](skills/agy-kvguard/SKILL.md)
- 常见异常排查：[skills/agy-kvguard/references/error-playbook.md](skills/agy-kvguard/references/error-playbook.md)

## 许可证

本项目基于 MIT License 发布，详见 [LICENSE](LICENSE)。作为 [Antigravity-agy-dart](https://github.com/zou172866/agy-dart) 的衍生项目，本仓库完整保留了上游及所复用第三方组件的 MIT 版权声明，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
