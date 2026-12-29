# @auto-mas/auto-mas-plugin-notification-webhook

通过 HTTP Webhook 推送任务与社区事件。

- 每个启用的 Webhook 在「通知中心 → 推送规则」里有自己的一列，可以分别设置级别、种类、冷却和标题正文模板。停用或删除后，这一列随之消失。
- 账号的「单独通知」和工作流可以指定其中一个 Webhook，不受推送规则影响。
- 默认发送 MASuzuran 的通知 JSON。需要对接固定格式的服务时，在 Webhook 的「JSON 模板」里填写要发送的 JSON，例如：

  ```json
  { "msgtype": "text", "text": { "content": "{title}\n{content}" } }
  ```

  可用的占位符有 `{title}`、`{content}`、`{body}`、`{fields}`、`{sections}`、`{field:名称}`、`{level}`、`{kind}`、`{source}`、`{script}`、`{account}`、`{queue}`、`{datetime}`、`{date}` 和 `{time}`。模板不加密保存，不要写入密钥。

在本仓运行 `corepack yarn install --immutable`、`corepack yarn typecheck` 和 `corepack yarn build`。将本仓作为 `notifications` 的官方开发工作区登记到 MASuzuran，即可在「插件配置 → 加载插件」中使用。

源码取自 [AUTO-MAS-Cordis-Notifications](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications/tree/1db34a4e6a8738d46ce611d0870ac6d4ad7ca10d/plugins/notifications)，本仓独立维护。
