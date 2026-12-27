# <img src="./icon.svg" width="36" height="36" alt=""> WorkBuddy for New API

将 WorkBuddy 账号接入 New API。一个独立的 Node.js 服务负责上游授权、续期、自动签到、模型列表、对话和用量查询。New API 加载 [plugin.js](./plugin.js) 后负责渠道路由和协议转换。

| 配置项 | 值 |
| --- | --- |
| 地区入口 | `workbuddy` · `WorkBuddyAuthPlugin` |
| New API 插件键 | `mp_workbuddy` |
| 插件图标 | `WorkBuddy.Color` · [彩色 SVG](./icon.svg) |
| Docker 内网地址 | `http://newapi-workbuddy:8787` |
| 示例模型 | `auto`，实际可用性以账号为准 |

## 1. 在能打开浏览器的设备登录

使用 Node.js 24 和 npm。在私人终端中运行以下命令。

```sh
git clone https://github.com/CelPlume/newapi-workbuddy.git
cd newapi-workbuddy
npm ci --ignore-scripts
npm test
npm run login
npm run key
```

打开终端给出的链接，在同一台设备的浏览器中完成 WorkBuddy 授权。最后一条命令会显示本地生成的渠道密钥，仅将它填入 New API。不要分享授权链接、账号文件或密钥。程序使用上游浏览器授权入口，不需要读取已有客户端会话。

状态默认保存在 `~/.local/state/newapi-workbuddy/`，可用绝对路径环境变量 `STATE_DIR` 覆盖。该目录下的 `account.json`、`channel.key` 和 `checkin.json` 仅授权给服务用户读写，并放在仓库之外。每个地区、每个账号都要使用独立目录。重新登录前先停服务，登录后再启动。

## 2. 启动服务

**同机运行**。执行 `npm start`，默认仅监听 `127.0.0.1:8787`。可用 `HOST` 和 `PORT` 调整。多个服务在同一主机直接运行时使用不同端口。运行 `curl http://127.0.0.1:8787/health` 检查进程，该接口不会调用上游。

**Docker Compose**。在运行 New API 的机器上准备同一版本代码和授权目录。跨机器时通过已核验主机身份的加密通道传输目录，确保容器内的 node 用户（UID 1000）可读写。宿主机设置 `STATE_DIR` 指向该目录，`NEW_API_NETWORK` 指向 New API 已加入、允许访问上游的 Docker 网络。

```sh
export NEW_API_NETWORK=new-api_default
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

Compose 默认不发布宿主机端口。只在受信任的网络内使用，跨主机访问请使用 TLS。一个状态目录只能由一个服务实例使用，避免并发续期覆盖令牌。

## 3. 自动签到与并发配置

服务启动后默认开启每日自动签到（按北京时间 `UTC+8` 计日），状态与最近记录写入 `STATE_DIR/checkin.json`（不保存凭证）：

- **WorkBuddy / WorkBuddy Intl**：先查询活动状态，仅在活动开启且当日未签时提交签到，已签或活动关闭时不盲发写请求。
- **Qoder / Qoder CN**：查询活动平台并领取可领积分，每 30 分钟复查当日新增活动；无头 Linux/Docker 环境需通过 `QODER_RUNTIME_INFO` 或 `QODERCN_RUNTIME_INFO` 提供官方 `runtime-info` 组件路径，未配置时会如实记录 `ineligible`，不会反复重试。
- **Trae CN**：查询签到状态后领取，并再次回读状态确认到账；若上游返回设备风控（如 `9074`）则当日不再重复提交。
- **Trae Global**：当前上游暂无已知每日签到接口，会按日记录 `inactive` 而不高频请求，保留手动触发入口以便后续接入。

常用环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `AUTO_CHECKIN` | `true` | 设为 `false` / `0` 关闭后台自动签到 |
| `CHECKIN_AT` | 空（立即） | 北京时间起始时刻，格式 `HH:MM`，例如 `09:05` |
| `CHECKIN_INTERVAL_MS` | `1800000` | 巡检与失败重试间隔（毫秒），离线错误按 1 分钟起指数退避 |
| `CHECKIN_JITTER_MS` | `0` | 定时触发前的最大随机抖动（毫秒，上限 300000） |
| `MAX_CONCURRENT` | `4` | 允许并发执行的对话请求上限，超限时返回 HTTP 429 |

如需人工查看或补签（需携带渠道密钥）：

```sh
curl -H "Authorization: Bearer <KEY>" http://127.0.0.1:8787/checkin
curl -X POST -H "Authorization: Bearer <KEY>" http://127.0.0.1:8787/checkin
```

令牌续期与模型目录刷新内部已做串行去重，对话流式请求之间可并发转发；`/v1/models`、`/quota` 与 `/checkin` 不会被进行中的对话流阻塞。

## 4. 配置 New API

1. 在管理端的插件管理中导入 `plugin.js` 并启用。支持插件目录安装的版本可将 `icon.svg` 与脚本放在一起。
2. 创建使用该提供商插件的渠道，选择 `mp_workbuddy`。Docker 同网络时使用上表内网地址，同机直接运行时填 `http://127.0.0.1:8787`。地址不加 `/v1`。密钥填 `npm run key` 显示的值。
3. 拉取模型，按需选择和设置分组、价格，再测试渠道。目录沿用供应商的 ID 和名称。需要区分同名模型时，在 New API 的模型映射里把对外 ID 指向上游 ID。
4. 通过 New API 的渠道余额查询读取上游返回的用量窗口。上游没有提供可用计量值时会显示不可用。站内计费规则由管理员单独设置。
5. 若 New API 前有 Nginx 反向代理，建议为 `/v1/` 配置 `proxy_read_timeout 600s;`、`proxy_send_timeout 600s;` 与 `proxy_buffering off;`，避免长上下文首字等待超过默认 60 秒被代理切断返回 `504`。

| 客户端请求 | 处理方式 |
| --- | --- |
| `GET /v1/models` | 账号模型目录，缓存 3 分钟，上游有时会回退到内置列表 |
| `POST /v1/chat/completions` | SSE 流式输出，或合并为单次响应，支持工具调用分片 |
| `POST /v1/responses` | New API 内置转换器转为 Chat Completions |
| `POST /v1/messages` | New API 内置转换器转为 Chat Completions |
| `GET /quota` | 服务内部的渠道余额查询，需渠道密钥 |
| `GET /checkin` | 查询当日签到状态与最近记录，需渠道密钥 |
| `POST /checkin` | 手动触发一次签到，需渠道密钥 |

## 范围与验证

实验性社区适配，仅处理文本对话及兼容的工具调用。只接受一个候选答案，单次请求最多 4 MiB。不同模型的工具、推理和用量支持情况由上游决定。仅在账号授权及服务条款允许的范围内使用。真实请求可能消耗额度。

`npm test` 使用真实依赖离线核对地区入口，并以本地模拟响应验证鉴权、额度、自动签到、并发转发、流式输出、工具调用、断线与异常。更新依赖时需重新核对内部入口与授权结构。

## 许可

- 适配代码采用 [MIT](./LICENSE)。独立社区项目，与厂商无隶属关系。
- 彩色图标采用 [MIT](./LICENSE.icon)。品牌权利归各自所有者。
- 上游认证依赖与第三方声明见 `package.json` 及已安装依赖包内的许可文件。
