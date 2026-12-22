# DSH 会话日志防护

一个独立的 DeepSeek Harness（DSH）Host 插件，拦截空 `id` 或空 `name` 的流式工具调用，防止这些非法分片进入会话日志，并让模型重新回答。

适用于 DSH `0.2.2-rc.5`。插件只使用公开的 `llm/stream` 和 `agent/request-error` 扩展点，不修改 DSH、模型连接器或已有会话文件。

## 直接从 GitHub 安装

### 方式一：DSH 插件页面

打开 **插件（Plugins）→ 添加插件（Add plugin）**，将下面的地址作为安装来源：

```text
git+https://github.com/qingpingwan/dsh-session-log-guard.git#v1.0.0
```

`#v1.0.0` 将安装固定版本。以后升级时，将标签替换为新版本。

### 方式二：Release 压缩包

也可以在添加插件时填写以下 GitHub Release 压缩包地址：

```text
https://github.com/qingpingwan/dsh-session-log-guard/releases/download/v1.0.0/dsh-session-log-guard-1.0.0.tgz
```

### 方式三：命令行

将 `<profile>` 替换为你的 DSH profile 名称；Web 默认通常是 `web`：

```powershell
dsh plugin --profile <profile> add "git+https://github.com/qingpingwan/dsh-session-log-guard.git#v1.0.0"
```

安装后启用插件即可，**默认无需任何配置**。已有本地安装需要更换来源时，先在插件页面移除旧包，再使用上述地址安装。

## 可选配置

插件没有单独的设置页面或控制面板。在插件的配置项中可以调整：

| 配置项 | 默认值 | 含义 |
|---|---:|---|
| `maxRetries` | `2` | 当前模型步骤中，拦截非法工具调用后允许重新请求的次数；`0` 表示只拦截，不重试 |

普通使用保持默认值即可。不建议设置过大的重试次数，以免增加等待时间和模型调用费用。

## 防护原理

模型输出以流式分片到达。插件把工具调用暂存到身份信息明确后：

- `id` 和 `name` 均为非空字符串：按原顺序放行，不执行或伪造工具调用。
- 发现空 ID、空名称或不完整身份：丢弃这个工具调用的全部分片，将本次响应转换为 `MALFORMED_TOOL_CALL` 错误。
- 通过 `agent/request-error` 让当前步骤重新请求，默认最多 2 次；重试耗尽后由 DSH 显示错误。
- 普通文本和推理内容即时透传，合法工具调用保持不变。
- 重试计数从已经提交的 `assistant/attempt` 会话事件恢复，不写自定义会话事件。
- 错误 `finish` 不携带 `replayState`，确保失败尝试自身也能通过日志读取校验。

这是针对**空工具调用 ID / 名称**导致日志无法重新读取的预防措施，不能修复已经损坏的日志，也不能处理文件截断、磁盘损坏或所有可能的协议错误。

## 安全与隐私

插件没有网络请求、遥测、账号凭据或密钥配置，不读取模型 API Key，也不把会话内容发送到第三方服务。仓库不包含 `node_modules`、本地环境配置或生成的安装包。

## 开发与发布检查

```powershell
npm ci
npm run check
npm test
npm pack --dry-run
```

实现说明：`llm/stream` 中间件必须返回错误 `finish` 块，不能直接抛异常，否则会绕过 `agent/request-error` 的恢复流程。工具块暂存是必要的，因为非法身份可能直到最后的 `block-end` 才出现。

## 许可证

[MIT](LICENSE)
