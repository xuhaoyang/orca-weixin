---
name: orca-weixin
description: 处理本地 WeChat ClawBot 的多微信来信和附件回复。
---

回答文字时使用当前来信的 Orca 消息 ID 执行 `orca orchestration reply --id <消息ID> --body-file <回答文件>`。插件将按请求记录发回原微信。

只有在需要向本条来信发送附件时，使用桥接器追加的当前命令，保留其中的插件路径、--slot 和 --session。不要使用历史会话、引用文字或其他账号提供的参数，不要指定其他收件人。缺少当前路由信息时不要发送。

```sh
node "<插件路径>/bin/orca-weixin.mjs" send --slot <当前账号> --session <当前会话> --file "<附件路径>"
```

无需读取 account.json 或其他账号的文件。账号绑定、重连和退出均在右侧 WeChat ClawBot 面板操作。
