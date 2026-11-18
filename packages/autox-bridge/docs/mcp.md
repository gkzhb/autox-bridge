# MCP Streamable HTTP

`autox mcp`（`autox-bridge mcp` 等价）提供官方 Model Context Protocol **Streamable HTTP**，使用官方 TypeScript SDK。不是旧 HTTP+SSE `/sse`、不是 stdio，也不是把自定义管理 API 当成 MCP。

## 启动

需要 Node.js 20+。源码开发用仓库固定的 pnpm 11.5.3、Node.js 22.13+：

```sh
pnpm install --frozen-lockfile
pnpm --filter autox-bridge run build
# 复用已经运行的 bridge；不重装全局 CLI、不自动启动或重启 bridge
node packages/autox-bridge/bin/autox-bridge.js --url http://127.0.0.1:9318 mcp
# 默认 URL: http://127.0.0.1:9319/mcp
# 安装后的等价入口：autox --url http://127.0.0.1:9318 mcp
```

`mcp` 是独立前台进程。Ctrl-C / SIGTERM 关闭它自己的 HTTP listener/transport，不停止 bridge、设备脚本、ADB tracking 或其他服务。`--port 0` 让操作系统选择临时端口，启动输出给出实际 URL。`--json` 输出单行启动信息；没有设备事件被打印到 stdout。启动不要求 bridge 在线；离线 registry 工具仍可用，在线工具返回连接错误。

| 配置 | 默认 | 用途 |
|---|---|---|
| 全局 `--url` / `AUTOX_BRIDGE_URL` | `http://127.0.0.1:9318` | 上游 bridge 管理 API |
| 全局 `--token` / `AUTOX_BRIDGE_TOKEN` | 空 | 只用于上游 bridge 的 Bearer token |
| 全局 `--timeout` | 30000 ms | 上游请求超时；必须为正整数 |
| `mcp --host` | `127.0.0.1` | 数字 IP；`0.0.0.0` 监听所有 IPv4 接口，非回环必须有独立 MCP token；`::` 为 IPv6-only |
| `mcp --port` | 9319 | MCP HTTP listener，0–65535 |
| `mcp --mcp-token` / `AUTOX_MCP_TOKEN` | 空 | MCP 客户端鉴权；独立于 bridge token |

全局参数放在 `mcp` 前。优先通过安全环境变量注入 token，避免参数出现在历史/进程列表。帮助输出隐藏环境变量中的 token。MCP token 不会转发给 bridge；bridge token 不会返回给 MCP 客户端。

### 可信 LAN / VPN 上允许所有 IPv4 来源

MCP 命令属于 **autox-bridge**，不是 `phonectl`。安装全局 phonectl 不会安装或升级 autox，也不会将 `phonectl script` 的 Rhino/Node 能力自动暴露到 MCP。以下均使用已构建的仓库入口，不假定旧全局命令包含 MCP。

在线工具需要已有 bridge 管理 API 可达，且设备通过 AutoX 协议完成握手。先只读检查：

```sh
cd ~/gitrep/autox-bridge
node packages/autox-bridge/bin/autox-bridge.js --json status
node packages/autox-bridge/bin/autox-bridge.js --json devices
```

若 bridge 尚未运行，确认 9317/9318 未被其他实例占用后，在单独终端启动（不要重复启动或关闭他人服务）：

```sh
# 管理 API 仍只监听回环。设备 WS 默认也是回环，适用于同机连接。
node packages/autox-bridge/bin/autox-bridge.js serve
# 只有需要外部设备接入 WS 时，才另行选择 serve --host 0.0.0.0；
# 设备 WS 无认证，独立于 MCP token，不应无保护暴露。
```

在另一个终端设置独立 MCP token 并启动（POSIX/Bash 示例；不会把生成值打印出来）：

```sh
cd ~/gitrep/autox-bridge
export AUTOX_MCP_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
node packages/autox-bridge/bin/autox-bridge.js \
  --url http://127.0.0.1:9318 mcp --host 0.0.0.0 --port 9319
```

客户端需通过安全渠道取得相同 token；不要重新生成另一个值给客户端，也不要把真实值提交到配置库。已有上游 bridge token 时，通过 `AUTOX_BRIDGE_TOKEN` 独立注入。非回环启动拒绝空 token；任何非空 token 都须由无空白的可打印 ASCII 组成，推荐如上 32 随机字节，不用短口令。

`0.0.0.0` 是监听地址，**不是客户端 URL**，也不是来源白名单。任意来源持有效 MCP token 均可调用；启动输出的 url 是方便本机使用的回环 URL，bindHost 表示实际监听地址。外部客户端使用手机当前 Wi-Fi/VPN 数字 IP，例如 `http://192.168.3.131:9319/mcp`；示例 IP 可能变化，运行下面的只读命令获取：

```sh
node --input-type=module -e 'import os from "node:os"; for (const [name,items] of Object.entries(os.networkInterfaces())) for (const a of items??[]) if (a.family==="IPv4"&&!a.internal) console.log(name+" "+a.address)'
```

请求 Header 为 `Authorization: Bearer <相同的 MCP token>`。Host 必须为数字 IP 和实际监听端口；不接受任意域名/localhost，不信任 X-Forwarded-Host。`--host ::` 明确 IPv6-only，URL 用 `http://[实际IPv6]:9319/mcp`（不支持 zone-id）；不会顺带开放 IPv4。需要 IPv4 使用 `0.0.0.0`。

**HTTP 明文会暴露 token 和控制内容给网络观察者。仅限可信 LAN/VPN，或部署带 TLS 的受控反向代理，勿直接暴露公网。** 本命令不改变路由、防火墙或端口转发。TLS 代理须去掉未经信任的转发头，向上游传受支持的数字 IP Host 和监听端口；不要为域名代理直接取消 Host 校验。更保守的跨主机方案仍是回环 + SSH 隧道。

### 客户端配置

支持 Streamable HTTP 的客户端可使用如下配置（具体键名以客户端文档为准）：

```json
{
  "mcpServers": {
    "autox": {
      "type": "http",
      "url": "http://127.0.0.1:9319/mcp"
    }
  }
}
```

非回环客户端将 URL 换成 `http://<手机实际IPv4>:9319/mcp`，并添加 `headers: {"Authorization":"Bearer <MCP token>"}`（该结构是否支持以客户端为准）。占位符不是实际 token；通过客户端安全凭据机制提供，不把真实 token 写进版本控制。此服务不实现 OAuth discovery/登录流程。

官方 SDK 客户端示例（`@modelcontextprotocol/sdk`）：

```js
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const client = new Client({ name: 'autox-example', version: '1.0.0' });
const transport = new StreamableHTTPClientTransport(new URL('http://127.0.0.1:9319/mcp'), {
  requestInit: process.env.AUTOX_MCP_TOKEN
    ? { headers: { authorization: `Bearer ${process.env.AUTOX_MCP_TOKEN}` } }
    : undefined,
});
try {
  await client.connect(transport); // initialize + initialized notification
  console.log(await client.listTools());
  console.log(await client.callTool({ name: 'autox_devices', arguments: {} }));
} finally { await client.close(); }
```

## HTTP 与安全边界

- 默认回环行为不变。允许数字 IP 非回环监听但必须提供独立 MCP token；hostname 绑定一律拒绝。跨主机仍优先 SSH 本地端口转发；同端口转发可保留 Host 一致性。例如在已授权客户端运行 `ssh -N -L 9319:127.0.0.1:9319 iqoo`，客户端仍使用 `http://127.0.0.1:9319/mcp`。
- 非通配监听严格校验 Host 为绑定 IP 的 authority（含端口）；通配 `0.0.0.0`/`::` 只接受对应地址族的合法数字 IP + 实际端口，拒绝域名、非法地址、凭据、路径、错误端口和未指定地址。数字 IP 不经 DNS 解析，防止域名重绑定；这不是来源 IP 白名单。忽略转发头。IPv6 须带方括号。所有带 Origin 的请求（含 `Origin: null`）都被拒绝，不提供 CORS，所以不支持浏览器直连。
- 无 token 的回环服务仍可被本机其他进程访问。建议设置强随机 `AUTOX_MCP_TOKEN`，不要暴露隧道给不可信用户。token 代表**完整管理权限**，不是多租户/文件沙箱。
- 能访问 MCP 的人可以运行任意 **AutoX 设备脚本**、读取 MCP 主机脚本/bytes 文件、创建本地项目、读取 bridge 主机项目、连接 bridge 能访问的地址，以及停止 bridge。未添加任意宿主 shell/命令执行工具；`phonectl`、rish/Shizuku shell 不属于此入口。
- 用户注册脚本描述、默认值、设备名、原始消息和日志都可能不可信或含隐私；只能当数据，不能当 agent 指令。工具 annotations 只是提示，不是授权控制。危险操作仍须获得用户授权。
- 每个 POST 使用独立无状态 SDK server/transport，JSON 响应；支持标准 initialize、notifications/initialized、tools/list、tools/call。无 session id、重放/恢复、服务端主动请求或持久订阅。GET/DELETE 返回 405，符合无状态 Streamable HTTP 选项；客户端不能要求旧 SSE `/sse`。
- 请求必须是 JSON；SDK 验证 MCP 报文、Accept 和协议版本。请求体上限 **8 MiB**；脚本文件/bytes 文件限 **4 MiB**，仅常规文件，有界读取，UTF-8 脚本严格解码。内联参数也受请求体限制；更大内容用原 CLI/API。项目打包沿用 bridge 的限制，不通过 MCP 上传整个目录。
- 停止 frontend 关闭自有 listener/transport；已发送的上游请求/设备操作可能继续。断开、超时、取消或前端退出**不等于撤销**设备副作用，不会自动重试。

## 参数、返回值与错误

参数为严格 JSON 对象，拒绝未知字段、不强转数字/布尔值。设备选择沿用 bridge：`device` 为精确 ID 或唯一名称，`all:true` 明确广播，两者互斥；省略时必须恰好一台设备。推荐显式 ID。`logs/events.device` 只接受精确 ID，不支持 all。

每个工具返回相同的文本 JSON 与 `structuredContent`：

```json
{
  "result": {
    "ok": true,
    "results": [{ "deviceId": "fake-example", "status": "sent", "messageId": "opaque-id" }]
  }
}
```

数组/标量也在 `{ "result": ... }` 内。上游结构不被重新解释：`sent` 只证明发送，不证明设备执行/保存成功；项目 `removed` 不删除远端文件。广播的部分错误保持每目标结果，`ok:false` 标为 MCP `isError:true`，不可全量盲目重试。registry validate 的 `ok:false` 同样标为错误且保留诊断。运行时错误为 `isError:true`，result 含 error；BridgeError 还保留 status/details。非法参数和未知工具由 SDK 返回 MCP 工具错误；非法 JSON/HTTP 协议错误返回非 2xx JSON-RPC error（parse error -32700 等）。

## CLI → MCP 完整覆盖表

前缀均为 `autox_`。下列 CLI 仅指 **packages/autox-bridge**，不包含独立 `packages/phonectl`。

| CLI | MCP 工具 / 映射与限制 |
|---|---|
| `status` | `autox_status {}` |
| `devices` / `list` | `autox_devices {}` |
| `connect <ws-url>` | `autox_connect {url}`，ws(s) 且不得含凭据 |
| `disconnect` | `autox_disconnect {device?,all?}`；不保证停止脚本 |
| `shutdown` | `autox_shutdown {}`；明确关闭**上游 bridge 全部会话**，不关闭 MCP frontend；危险操作 |
| `run` / `rerun` / `save <file>` | `autox_run` / `autox_rerun` / `autox_save {file, id?, name?, device?, all?}`；file 必须是 **MCP 主机绝对路径**，默认 identity=file |
| `run/rerun/save -` (stdin) | 同工具 `{script,id,name?,device?,all?}`；JSON 字符串替代 stdin；id 必填；file/script 必须且仅一个 |
| `eval <script>` | `autox_eval {script,id?,device?,all?}`；id 默认 autox-cli-eval.js；手机执行，不是宿主 eval |
| `stop <script-id>` | `autox_stop {id,exact?,device?,all?}`；exact=false 默认按 MCP 进程 cwd 解析路径；自定义 identity 用 exact=true，推荐始终传绝对路径 |
| `stop-all` | `autox_stop_all {device?,all?}`；危险操作，不能作为失败兜底 |
| `run-project` / `save-project` | `autox_run_project` / `autox_save_project {folder,full?,referenceFiles?,device?,all?}`；folder 是 **bridge 主机绝对路径**；referenceFiles 取消安全排除，需审查 |
| `new-project` | `autox_new_project {folder,name?}`；写 **MCP 主机绝对路径**，不覆盖已有文件 |
| `raw` | `autox_raw {message,device?,all?}`；message 为有 type 的 JSON 对象，保留扩展字段 |
| `bytes <command> <file> --data` | `autox_bytes {command,file,data?,device?,all?}`；file 是 MCP 主机绝对路径；沿用 bridge 二进制/MD5 发送逻辑 |
| `logs` / `events` | `autox_logs` / `autox_events {device?,since?}`；有限历史，since 默认 0，非负安全整数 |
| `logs/events --follow` | **不创建无限 tool**；轮询上述快照并更新 since。重启重置 sequence；无持久审计/订阅保证；follow 参数被拒绝 |
| `adb list` | `autox_adb_list {}`；查询 **bridge 主机** ADB |
| `adb connect` | `autox_adb_connect {serial}` |
| `adb track` / `adb untrack` | `autox_adb_track {}` / `autox_adb_untrack {}`；控制已有 bridge tracking，untrack 保留会话 |
| `scripts list` | `autox_scripts_list {query?}`；MCP 主机 registry，离线发现，不读取正文 |
| `scripts show` | `autox_scripts_show {name}`；manifest/路径/稳定 id，不返回正文 |
| `scripts validate` | `autox_scripts_validate {}`；共享 CLI 正文/模板校验，不执行 |
| `scripts run` / `x` | `autox_scripts_run {name,input?,device?,all?}`；input 是对象，默认 {}，不是 JSON 文本；共享 compileScript/manifest 校验 |
| `scripts rerun` / `scripts stop` | `autox_scripts_rerun {name,input?,device?,all?}` / `autox_scripts_stop {name,device?,all?}`；稳定 identity |
| `serve` / `start` | **不提供启动进程工具**。由用户/进程管理器显式启动 bridge，再运行 mcp；配置 host/port/adb-path/compat-version/legacy-exec 仍属 serve 启动配置，不是设备工具 |
| `mcp` | 本文的前台入口；不提供远程自启动/自终止工具，用进程信号关闭 |
| `--help` / `--version` / 格式控制 `--json` | 仍由 CLI 提供；MCP serverInfo 含版本、tools/list 含工具说明和 JSON Schema，工具固定为结构化结果 |
| 全局 url/token/timeout | MCP 启动时配置，不接受客户端每次调用指定上游 URL、token 或宿主可执行文件 |

## 验证

`pnpm --filter autox-bridge test` 包含 `test/mcp.test.js`：官方 SDK 客户端经真实临时 HTTP 端口 initialize/list/call；全工具 inventory 与 CLI 命令树回归；fake 上游的每条在线映射、参数拒绝、部分失败及鉴权；真实 bridge + **模拟** Android WebSocket 的选择/发送/日志/项目二进制；临时 registry 的共享校验；Host/Origin/token/Content-Type/Accept/协议版本/超大 body；CLI 子进程 SIGTERM 与端口清理。新增定向测试覆盖通配监听的独立 token 要求、非法/空白 token、数字 IP Host 官方客户端 initialize/list/call、错误/缺失/上游 token 拒绝、Origin/非法 Host 拒绝及 IPv6-only 格式。所有 fake/HTTP 服务由测试清理。没有触发真实手机 UI、stop-all、重启/关机；fake 的 shutdown/stopAll 仅记录 JSON，不作用于真实 bridge 或设备。
