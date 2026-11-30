---
name: qq-bot-guide
description: >
  引导用户完成 QQ 开放平台机器人（q.qq.com）的登录、配置与接入，并把读到的 AppID 交给 QQ 桥接插件。
  当用户说「创建/配置 QQ 机器人」「接入 QQ 官方机器人」「q.qq.com 登录」「QQ 机器人 AppID/白名单」
  「帮我弄 QQ 机器人向导」时使用。走浏览器 + CDP：开一个可见浏览器窗口跳到 q.qq.com，
  在后台读页面状态；扫码、主体实名认证、创建机器人这些要真人的步骤交给人，AI 只做跳转、检测、读取与配置落盘。
  人机交接用轮询等待：人没在页面上确认就一直等，确认后再接手。
  NOT for: 代替人扫码 / 填身份证实名 / 提交机器人创建审核（腾讯硬门槛，程序无法代劳）；
  QQ 机器人的日常消息收发（那是 dsh-qq-relay 插件的事）。
---

# QQ 机器人向导（浏览器 + CDP）

把「从零弄一个能用的 QQ 官方机器人」拆成人机各干各的：

- **人做**：扫码登录、主体实名认证、创建机器人（填名字/头像/简介、提交审核等校验）。这些要真人、要隐私、要等腾讯审核，程序代劳不了，也不该碰。
- **AI 做**：开浏览器跳页面、在后台读 DOM/文本、检测页面状态、列已有机器人、进开发设置读 AppID/白名单、把 AppID 写进 QQ 桥接配置。纯机械活。

浏览器是**可见窗口**（人要在上面扫码、点确认）。AI 通过 CDP 在后台读同一窗口的数据，两者不冲突。
别人机器上占前台是正常的；只有在主人明确要求不占前台的会话里，才按下面的「无头模式」跑。

## 环境与脚本

| 项 | 值 |
|---|---|
| 脚本 | 本技能目录 `scripts/qq-guide.mjs`（零依赖，只用 Node 原生模块） |
| Node | 优先 PATH 里的 `node`；没有就用 DSH 自带的 `node`（本机在 `~/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe`，其他安装按实际找） |
| 浏览器 | 自动找 Edge / Chrome（Windows / macOS / Linux 都找），或用 `QQ_GUIDE_BROWSER=<绝对路径>` 指定 |
| 登录态 | `~/.qq-guide/browser-profile/`，用户专属目录（不放公共 temp）；CDP 端口随机分配，不加 `--remote-allow-origins` |
| 输出 | 每条命令一行 JSON 到 stdout；失败是 `{ok:false,error}` + 非零退出码 |

先用 `skill` 工具报告的 base directory 定位脚本，下文用 `<SKILL_DIR>` 指代它，命令模板：

```bash
node "<SKILL_DIR>/scripts/qq-guide.mjs" <command> [args...]
```

浏览器常驻：第一条命令启动浏览器，后续命令靠 `DevToolsActivePort` 自动重连，**登录态在整个向导过程中保留**。用完（或要换账号）用 `close` / `reset` 清理。

本机自动化测试、需要不占前台时，执行前设 `QQ_GUIDE_HEADLESS=1`（无窗口）。**但无窗口出不了二维码，真要人扫码时不能设。**

## 命令参考

| 命令 | 作用 | 返回要点 |
|---|---|---|
| `open [waitMs]` | 启动浏览器并导航到 q.qq.com | `url/title/needConfirm/loggedIn/text` |
| `status` | 读当前页状态 + 所有标签 | `loggedIn/needConfirm/text/tabs`；轮询判「人确认完了没」就靠它 |
| `confirm` | 自动点「确认登录」（扫码后选主体那步） | `{clicked}` |
| `bots` | 进 dashboard 列已有机器人 | `{ok,bots:["名字",...]}` |
| `dev <机器人名>` | 点开该机器人 → 开发设置 → 读 AppID/白名单 | `{ok,appid,whitelistEmpty,ips,text}` |
| `click <文字> [--contains]` | 后台真实鼠标点匹配文字的可见元素 | `{ok,x,y}`；默认精确匹配，`--contains` 为包含匹配 |
| `fill <文字>` | 填当前页第一个输入框（兼容 React） | `{ok}` |
| `nav <url> [waitMs]` | 导航到指定 URL | 同 `open` |
| `qr [输出路径]` | 只截登录二维码，放大存 PNG | `{ok,file}`；默认存当前目录 `qq-qr.png` |
| `shot [输出路径]` | 整页截图 | `{ok,file}` |
| `tabs` / `contexts` | 列标签 / 列 JS 上下文（含跨域 iframe） | 排障用 |
| `close` | 关浏览器（保留登录态 profile） | `{ok,closed:true}` |
| `reset` | 关浏览器并删登录态（换账号时用） | `{ok,profileRemoved:true}` |

## 标准流程（按顺序，人机交接）

每一步执行完**先读 `status`，判断人的那步做完没**。没做完就等（`sleep` 几秒再查），不要往下跳；做完了才接手下一命令。这就是人机交接的节奏。

**第 1 步 · 打开登录页**
```
node "<SKILL_DIR>/scripts/qq-guide.mjs" open
```
浏览器开到 q.qq.com。告诉用户：「请在浏览器里扫码登录；没账号先注册并完成主体认证。」

**第 2 步 · 等人登录（轮询）**
反复 `status`，直到 `loggedIn=true`：
- 若 `needConfirm=true`（停在「选择登录主体 → 确认登录」）：跑 `confirm` 自动点确认，再继续轮询。
- 若 `text` 里还是扫码/注册/认证页：说明人还没弄完，**继续等**，每隔几秒查一次。实名认证可能要几分钟到几小时，耐心等，不要报错误当成失败。
- `loggedIn=true`（出现「我的机器人/开发设置」等）→ 进第 3 步。

要把二维码发给人扫时：`qr <路径>` 存出清晰二维码图片，用当前会话的发图工具（如 `send_image` / `qq_send`）发给他。

**第 3 步 · 列已有机器人**
```
node "<SKILL_DIR>/scripts/qq-guide.mjs" bots
```
- `bots` 非空：把名字列给用户，问「用已有机器人，还是建新的？」
  - 选已有的 → 第 4 步。
  - 选建新的 → 告诉用户去浏览器点「创建机器人」，填名字/头像/简介、提交审核并等校验通过；人做完之前一直 `status` 轮询，看到新机器人出现再回到第 3 步。AI **不要**替人填实名、提交审核。
- `bots` 为空：只能走「建新的」这条人工路（同上）。

**第 4 步 · 读配置（选了已有机器人）**
```
node "<SKILL_DIR>/scripts/qq-guide.mjs" dev "<机器人名>"
```
拿到 `appid`。看 `whitelistEmpty`：
- 为空 = 腾讯默认允许所有来源 IP，不用配（这是大多数新号的情况）。
- 非空且需要配 → 告诉用户当前白名单内容（`ips`），问他要不要清空或加当前出口 IP。**改白名单是对外配置变更，先得到明确同意再动手**；动手用 `click` / `fill` 在页面上操作，改完再 `dev` 复核一次。

**第 5 步 · AppID 交接**
读到的 `appid` 只显示在对话里没用——要落到 QQ 桥接插件（dsh-qq-relay）的配置里才闭环。问用户是否现在写入：
- 得到同意后，按 dsh-qq-relay 的配置方式把 AppID 写进去（见该插件的「连接信息 / 环境」配置页）。
- **AppSecret 网页上是打码的，读不到，也不要想办法读**——它得本人去开发设置页复制。这点与主流桥接项目一致：密钥不回传浏览器。
- 写不进去（没装桥接插件 / 权限不够）就把 AppID 明示给用户，让他自己填。

**第 6 步 · 收尾**
`close` 关浏览器（登录态留着，下次复用）。告诉用户接下来去桥接插件里启用机器人、手机 QQ 扫码聊天。

## 必须记住的坑

- **腾讯没有「创建机器人」API**。AppID 是注册创建机器人后由腾讯发放的；AstrBot / dsh-bridge / 各 SDK 全是「人自己在网页建好 → 拿 AppID/AppSecret → 填配置」。所以建新这条路只能引导人去做，别装自动。
- **实名认证代劳不了**：要姓名、身份证号、实名手机，且必须与运营商实名一致（腾讯官方接入指南）。碰这个既违规又必定失败。
- **扫码后还有「确认登录」**：`qlogin_uid` cookie 出现不等于登录成功；要看 `loggedIn`（页面出现「我的机器人/开发设置」等），卡在确认页就用 `confirm`。
- **页面会改版**：`bots`/`dev` 靠页面文字特征和卡片尺寸识别（如「累计进群」「服务器 IP 白名单」）。腾讯改版后可能读空——这时 `status` 把 `text` 读出来给用户看，改用 `click`/`fill` 手动引导，别硬猜。
- **跨域 iframe**：登录二维码在 `xui.ptlogin2.qq.com` 的 iframe 里，普通 JS 穿不过去；`qr` 命令已用 CDP DOM domain 处理，直接用即可。
- **退出码**：命令失败是 `{ok:false,error}` + 退出码 1；把它如实报给用户，不要当成成功往下走。

## 安全边界

- 登录态存 `~/.qq-guide/`，不进公共 temp；CDP 端口随机、不开放跨源。
- 不收集、不回传 AppSecret；不读取实名信息；不写入除登录态 profile 和用户明确同意的桥接配置以外的位置。
- 改白名单、写桥接配置这类对外变更，**先问、后做**。
