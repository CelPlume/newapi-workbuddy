# <img src="./icon.svg" width="36" height="36" alt=""> WorkBuddy for New API

将 WorkBuddy 账号接入 New API。一个独立的 Node.js 服务负责上游授权、续期、模型列表、对话和用量查询。New API 加载 [plugin.js](./plugin.js) 后负责渠道路由和协议转换。无需运行 Magpie 桌面端。

| 配置项 | 值 |
| --- | --- |
| Magpie 地区入口 | `workbuddy` · `WorkBuddyAuthPlugin` |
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

状态默认保存在 `~/.local/state/newapi-workbuddy/`，可用绝对路径环境变量 `STATE_DIR` 覆盖。该目录下的 `account.json` 和 `channel.key` 是敏感明文。目录仅授权给服务用户读写，并放在仓库之外。每个地区、每个账号都要使用独立目录。重新登录前先停服务，登录后再启动。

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

## 3. 配置 New API

1. 在管理端的插件管理中导入 `plugin.js` 并启用。支持插件目录安装的版本可将 `icon.svg` 与脚本放在一起。
2. 创建使用该提供商插件的渠道，选择 `mp_workbuddy`。Docker 同网络时使用上表内网地址，同机直接运行时填 `http://127.0.0.1:8787`。地址不加 `/v1`。密钥填 `npm run key` 显示的值。
3. 拉取模型，按需选择和设置分组、价格，再测试渠道。目录沿用供应商的 ID 和名称。需要区分同名模型时，在 New API 的模型映射里把对外 ID 指向上游 ID。
4. 通过 New API 的渠道余额查询读取上游返回的用量窗口。上游没有提供可用计量值时会显示不可用。站内计费规则由管理员单独设置。

| 客户端请求 | 处理方式 |
| --- | --- |
| `GET /v1/models` | 账号模型目录，缓存 3 分钟，上游有时会回退到内置列表 |
| `POST /v1/chat/completions` | SSE 流式输出，或合并为单次响应，支持工具调用分片 |
| `POST /v1/responses` | New API 内置转换器转为 Chat Completions |
| `POST /v1/messages` | New API 内置转换器转为 Chat Completions |
| `GET /quota` | 服务内部的渠道余额查询，需渠道密钥 |

## 范围与验证

实验性社区适配，仅处理文本对话及兼容的工具调用。只接受一个候选答案，单次请求最多 4 MiB。每实例同时处理一个已认证操作，忙时返回 HTTP 429。不同模型的工具、推理和用量支持情况由上游决定。仅在账号授权及服务条款允许的范围内使用。真实请求可能消耗额度。

`npm test` 使用真实依赖离线核对地区入口，并以本地模拟响应验证鉴权、额度、流式输出、工具调用、断线与异常。另在 New API v1.0.0-rc.53 隔离实例中验证了插件导入、建渠道、余额和四种请求路径。未用真实账号验证登录及扣费。更新依赖时需重新核对内部入口与授权结构。

## 来源与许可

- 适配代码采用 [MIT](./LICENSE)。独立社区项目，与厂商无隶属关系。
- 授权与上游通信使用 [Magpie Community workbuddy](https://github.com/magpie-community/plugins/tree/559003fa607061098e9e91c002ea8e9d317be555/packages/workbuddy) 的 [@magpie-community/opencode-workbuddy-auth 0.2.91](https://www.npmjs.com/package/@magpie-community/opencode-workbuddy-auth/v/0.2.91)，按锁文件安装。上游源码与第三方声明见原项目。
- [Lobe Icons 彩色图标](https://github.com/lobehub/lobe-icons/blob/c71762f85b4eb965f369de91a1063cd5cebbd623/packages/static-svg/icons/workbuddy-color.svg) 采用 [MIT](./LICENSE.icon)。品牌权利归各自所有者。
