# qq-bot-guide · QQ 机器人向导技能

一个 DSH（DeepSeek Harness）技能：引导用户完成 QQ 开放平台机器人的登录、配置与接入。

## 它做什么 / 不做什么

**人机分工**（这是这个技能的核心设计）：

| 谁 | 做什么 | 为什么 |
|---|---|---|
| 人 | 扫码登录、主体实名认证、创建机器人（填名字/头像/简介、提交审核） | 腾讯硬门槛，要真人、要隐私、要等审核，程序代劳不了 |
| AI | 开浏览器跳页面、后台读页面状态、列已有机器人、进开发设置读 AppID/白名单、把 AppID 交给桥接插件 | 纯机械活，可自动化 |

腾讯**没有**「自动创建机器人」API——AppID 是注册创建后发放的。AstrBot、dsh-bridge、各 SDK 全是「人自己建好 → 拿凭证 → 填配置」。本技能遵守同样的边界，把人工步骤老实标出来，不装自动。

## 安装

把整个目录放到 DSH 技能目录之一：

- 用户级：`~/.dsh/skills/qq-bot-guide/`
- 工作区级：`<workspace>/.dsh/skills/qq-bot-guide/`

目录结构：

```
qq-bot-guide/
├── SKILL.md              # 技能说明与流程（AI 读这个）
├── scripts/
│   └── qq-guide.mjs      # 浏览器 CDP 脚本（零依赖）
├── README.md
└── LICENSE
```

需要 Node（PATH 里的 `node`，或 DSH 自带的 node）和 Edge / Chrome（自动查找，或 `QQ_GUIDE_BROWSER` 指定）。

## 用法

装好后对 AI 说「帮我弄 QQ 机器人 / 配置 QQ 官方机器人 / 看我的 QQ 机器人 AppID」即可触发。AI 会按 `SKILL.md` 的流程：开浏览器 → 等人扫码登录（轮询）→ 列机器人 → 读配置 → 交接 AppID。

完整命令与流程见 `SKILL.md`。

## 前提与局限

- Windows / macOS / Linux 都支持（脚本按平台找浏览器）；需装 Edge 或 Chrome。
- 用户 QQ 账号需在 q.qq.com 完成注册与主体实名认证——这一步人工做。
- 账号名下最好已有机器人；没有就走人工创建，AI 在旁等结果。
- 页面改版后，基于文字特征的识别可能失效，需更新脚本特征或改手动引导。
- 白名单非空时，脚本只读不自动改；修改是对外配置变更，需用户明确同意。
- AppSecret 页面上打码，脚本不读也不会读——需本人去开发设置页复制。

## 隐私与安全

- 登录态存 `~/.qq-guide/browser-profile/`（用户专属目录，不放公共 temp）。
- CDP 端口随机分配，不加 `--remote-allow-origins`，降低本机被跨源脚本连上的风险。
- 不收集、不回传 AppSecret，不读取实名信息。
- 改白名单、写桥接配置前先征得用户同意。

## License

MIT，见 [LICENSE](./LICENSE)。
