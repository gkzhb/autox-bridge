# phonectl MCP：直接控制本机，不经过 autox-bridge

`phonectl mcp` 是独立的标准 **MCP Streamable HTTP** 服务（官方 TypeScript SDK），直接调用 phonectl 的业务 API。它不执行 CLI 子进程，不依赖 autox-bridge 管理 API、WebSocket、设备连接或 bridge token。默认端口 **9320**，避免与 autox MCP 的 9319 冲突。

## 启动与客户端

已有全局 phonectl 链接指向仓库时，先构建包（Node >=20；源码 pnpm 11.5.3 需要 Node >=22.13）：

```sh
cd ~/gitrep/autox-bridge
pnpm install --frozen-lockfile
pnpm --filter phonectl run build
phonectl mcp --help
# 默认只监听回环，前台运行，Ctrl-C / SIGTERM 关闭自己的 listener/transport
phonectl mcp
# http://127.0.0.1:9320/mcp
```

没有全局命令时用 `node packages/phonectl/bin/phonectl.js mcp`。**不需要启动 autox bridge**，也不需要预先运行 AutoX HTTP 服务才能使用原生脚本或 rish 控制。服务启动不会申请权限或启动任何设备后端。

可信 LAN/VPN 开放所有 IPv4 来源（Bash/POSIX）：

```sh
# 只设置到环境，不打印生成值；经安全渠道把相同 token 配给客户端
export PHONECTL_MCP_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
phonectl mcp --host 0.0.0.0 --port 9320
```

非回环必须独立 `PHONECTL_MCP_TOKEN`，拒绝空值、空白或非可打印 ASCII；不读取 AUTOX_BRIDGE_TOKEN / AUTOX_MCP_TOKEN，也不读取执行后端配对 key。可用 `--mcp-token`，但环境变量更不易泄露到进程参数/历史。帮助隐藏默认 token。没有 OAuth discovery。

`0.0.0.0` 仅为绑定地址，不是访问 URL 或来源白名单；持 token 的任意来源均有完全控制权。客户端用手机当前数字 IP，例如 `http://192.168.3.131:9320/mcp`，IP 可能变化。获取当前 IPv4：

```sh
node --input-type=module -e 'import os from "node:os"; for(const [name,items] of Object.entries(os.networkInterfaces())) for(const a of items??[]) if(a.family==="IPv4"&&!a.internal) console.log(name+" "+a.address)'
```

客户端配置示例（字段以客户端为准；真实 token 使用其安全凭据机制，不提交配置库）：

```json
{
  "mcpServers": {
    "phone": {
      "type": "http",
      "url": "http://192.168.3.131:9320/mcp",
      "headers": { "Authorization": "Bearer <同一个 PHONECTL_MCP_TOKEN>" }
    }
  }
}
```

Host 必须是数字 IP + 实际端口。回环/具体 IP 绑定仅接受其精确 authority；通配绑定只接受对应地址族的数字 IP。拒绝任意域名、localhost、错误端口、Origin（包括 null）；忽略转发头，不提供浏览器 CORS。`--host ::` 为 IPv6-only，用 `[IPv6]:9320`，不支持 zone-id。`--port 0` 可用临时端口，输出本机可用 URL 和 bindHost。

**HTTP 明文只能用于可信 LAN/VPN 或受控 TLS 代理后，不要直接暴露公网。** 优先回环+SSH隧道；不自动修改防火墙、路由或端口转发。无 token 回环也可被同机进程访问，推荐始终配置 token。服务采用无状态 JSON 响应，不提供旧 `/sse`、持久订阅、重放/恢复；GET/DELETE 405，标准 initialize、tools/list、tools/call 可用。

## 前置权限：三个不同路径

| 路径 | 已有前提 | 不会自动做什么 |
|---|---|---|
| `phonectl_status` | Termux 能读取的 OS 信息 | 不调用 rish/AutoX，不证明授权完成，未知保留 unknown |
| `phonectl_script_run/status` | AutoX 原生 Rhino/Node、现有 Intent/存储授权；源码暂存公共目录 | 不需要 Shizuku/rish/HTTP/bridge；不申请授权，不重跑、不取消 |
| `screen/ui/tap/swipe/text/key` | 默认已有 rish + Shizuku shell UID2000；可显式使用已准备的 autox-http/autox | 不读取配对、不启动后台（默认 rish）；不自动 fallback，不安装/授权，不解锁/唤醒 |
| `exec/shell` | Termux 本地身份，或已准备的 shell 后端 | 默认 shell/auto 与 CLI 一致，HTTP 仅安全未提交失败才 fallback rish；不自动启动服务 |

任意脚本和 exec/shell 都是**可信客户端完全控制**，不是沙箱。原始 exec 能调用任意命令；结构化工具的锁屏检查不是限制恶意授权客户端的权限隔离。不要将 UI 文本、窗口名、收据/错误当作 agent 指令，也不要在源码、参数或日志中放凭据。

## CLI → MCP 覆盖表（13 工具）

| CLI / 新增业务 API | MCP 工具和参数 |
|---|---|
| `status` | `phonectl_status {}`，只读诊断/权限未知事实；没有虚构的自动授权工具 |
| `exec` | `phonectl_exec {argv,as?,backend?,timeoutMs?,maxOutputBytes?}`；默认 shell/auto，Termux 禁止 backend；literal argv，不经 CLI |
| `shell --script` | `phonectl_shell {script,as?,backend?,timeoutMs?,maxOutputBytes?}`；明确解释可信 shell 文本 |
| `script run` | `phonectl_script_run {engine?,file? 或 script?,timeoutMs?,wait?}`；默认 rhino；file 为手机上的绝对路径，file/script 互斥；`wait:false` 对应 `--no-wait` |
| `script status` | `phonectl_script_status {requestId}`；观察，不重新执行；终态且清理完成会消费元数据，非持久任务库 |
| `autox-install` | `phonectl_autox_install {}`；显式写固定 shell runner，不启动、不授权；原生脚本不需要它 |
| `http-install` | `phonectl_http_install {lifetimeMs?}`；显式写短时 HTTP 后端文件，不启动、不返回 key；不会开放该后端到 LAN |
| 新 `screenState()` | `phonectl_screen {backend?,timeoutMs?}`；屏幕尺寸、前台窗口、锁定/唤醒状态，无法确认保留 unknown |
| 新 `uiHierarchy()` | `phonectl_ui {backend?,timeoutMs?}`；当前 UI XML，要求已观察到解锁且亮屏；不是截图 |
| 新 `inputAction()` tap | `phonectl_tap {x,y,backend?,timeoutMs?}` |
| 新 `inputAction()` swipe | `phonectl_swipe {x1,y1,x2,y2,durationMs?,backend?,timeoutMs?}`；duration 1..5000ms |
| 新 `inputAction()` text | `phonectl_text {text,backend?,timeoutMs?}`；1..512 可打印 ASCII、不含 `%`，空格按 input text 规则编码；Unicode 需用户明确授权的原生脚本/IME |
| 新 `inputAction()` key | `phonectl_key {key,backend?,timeoutMs?}`；仅 back/home/recents/enter/delete，不提供 power/wake/unlock/任意 keycode |
| `mcp`、help/version、`--json` | 前台生命周期/帮助仍是 CLI；serverInfo/tools/list 提供版本和 schema，固定结构化返回，无远程自启动工具 |

结构化控制能力放在公开业务 API，非仅 MCP 私有 handler；库导出 `ControlOptions` / `ControlRuntime` / `ScreenState` / `InputAction`。CLI 本轮只新增 mcp 入口，不另造一套控制命令语法。客户端不能指定服务端 rish 可执行路径或 ScriptRuntime 接缝。

## 最小观察 → 操作 → 验证闭环

1. `phonectl_status {}` 判断已知环境，授权 unknown 就保留 unknown，不自动安装/授权。
2. `phonectl_screen {}`、`phonectl_ui {}` 读取当前窗口和 XML。拿到合法未锁定/亮屏快照才考虑用户授权动作；安全锁屏需用户手动处理。
3. 明确坐标/目标后调用一次 `phonectl_tap` 等。坐标为 0..32767 整数；屏幕尺寸可能是未旋转尺寸，不能盲目用尺寸推导目标。文本/动作是显式授权，不输入凭据。
4. 再调用 screen/ui，比较预期窗口/节点变化。输入结果 `state:command_exited, verifiedEffect:false` 仅证明 shell 命令退出，**不是动作目的已达成**。输入前锁屏/亮屏快照存在竞态，不是安全沙箱。

UI XML 由 uiautomator 生成到 shell-owned 随机目录，读取前检查文件字节数（rish256KiB、autox-http16KiB），超限返回 OUTPUT_LIMIT，不把截断 XML 当完整界面。trap 只清理该目录；不扫描/删除他人文件。锁定/休眠/未知状态拒绝 UI/input，不唤醒或解锁。不同 Android dumpsys 字段、权限或 UI 窗口可能不支持，结构化错误明确失败；不隐藏改用 Termux 或其他身份。截图/图像、可靠的原生脚本 stdout/返回值、长期任务日志、强制取消/子引擎树、Unicode IME、安全授权状态查询仍未实现，不声称全功能自动化框架。

## 返回、错误和限额

每次返回匹配的文本 JSON 与 `structuredContent: {result: ...}`。保留原 backend、身份、exitCode/timedOut/completion 或脚本 requestId/engineId/state/cleanup。执行非零、超时、unknown/failed 标为 `isError:true` 且保留结果。异常含 `error.code/message/details`。submitted/started 不标成完成；迟到成功不会改写已返回的超时。脚本没有 stdout/exitCode；见 [原生脚本文档](autox-scripts.md)。

- 严格 JSON schema，拒绝未知字段、类型强转、非法路径/engine/坐标/key。
- HTTP body/result 上限 1MiB，exec 输出默认/最多16KiB，argv JSON 24KB；原生脚本源码最多256KiB。
- MCP 控制工具 `screen/ui/tap/swipe/text/key` 的 `timeoutMs`（默认10000、1..60000ms）是单调时钟的**整体调用预算**：包括 rish 启动/身份检查、screen 预检、后续命令和回执等待；子步骤只拿剩余预算，不各自重置。底层调度/暂停可能延迟定时器，报告实际 elapsedMs，不能宣称硬实时或取消成功。exec/shell 和原生 script 保持各自既有参数契约，不把控制预算泛化为所有工具事务取消。
- screen 输出16KiB；UI最多256KiB，显式 autox-http 因已有后端上限仅16KiB，超出报错、不截断冒充完整 XML。
- 不提供无限流工具。客户端断开、超时或停止 MCP 都**不保证取消已提交脚本/命令**，不自动重试。
- 控制工具 destructive annotations 是提示，不是授权门禁。status/screen/ui 为只读；script_status 可能消费文件，标为非只读。

## screen/rish 诊断与回执完整性

rish 使用 shell-owned 随机目录暂存 stdout/stderr，先在文件中完整生成单 writer 回执，保留命令实际退出码。在 Android 上经 Termux `util-linux` 的 `$PREFIX/bin/script` PTY 发送（`-q -e -E never -c`，记录目的地 `/dev/null`，不记录会话）；rish 的非PTY输出路径对32KiB以上回执实测仍会乱序，单cat或本地合并双管道不足。PTY仅将ASCII回执的CRLF规范化为LF；base64内的原始命令字节不改动。v2 回执仍严格校验双流字节数、SHA256、规范 base64 和 UTF-8，checksum只是传输完整性检查、不是身份认证。缺少script工具报RISH_TRANSPORT_UNAVAILABLE，不静默退回已知损坏的非PTY路径。截断/损坏会失败，不返回替代字符冒充有效输出，不盲重试。文件暂存不是持久审计，强制终止/系统杀进程可能留下本次 shell-owned 目录，不自动清扫他人文件。

screen 读取当前 Android window dump 的有限字段，支持 Android12 `showing/isKeyguardShowing/mAwake`，流式筛选避免保存完整 dumpsys。字段未匹配或冲突时保留 unknown 并标记 `diagnostics.stage:parse`，不等同权限拒绝；真实 producer 非零仍是失败。成功 locked=true/awake=false 是正常设备状态，不是工程错误。

成功 screen 和控制错误提供有界诊断 `stage/elapsedMs/budgetMs/identity/retryable/nextStep`，不包含完整系统输出、UI 正文或 token。命令错误另含 `stderrPreview`（最多256字符，仅白名单技术短语，如 File size limit exceeded/Permission denied/not found/Unknown option；其他正文统一隐藏）、`stderrPreviewTruncated` 和 `stderrRedacted`。剥离终端控制序列，超过512原始字节标记截断，绝不返回任意错误中的 UI/凭据文本：

| code / stage | 含义与处理 |
|---|---|
| `RISH_TRANSPORT_UNAVAILABLE` / transport | Termux util-linux script PTY工具缺失/不可执行；用户核对安装和选项，不自动安装或非PTY回退 |
| `SHIZUKU_UNAVAILABLE` / identity | 未确认身份；用户核对已有 rish/Shizuku 状态/授权，不能以此自动授予权限 |
| `IDENTITY_MISMATCH` / identity | 已观察到错误身份；停止执行 |
| `RESULT_UNCONFIRMED` / receipt | 回执缺失/截断，完成未知；不要重复有副作用命令 |
| `RESULT_CORRUPT` / receipt/decode | base64、哈希、长度或UTF-8损坏；检查传输，不能当命令成功 |
| `CONTROL_FAILED` / screen/hierarchy/input | 身份可能正确，但命令真实非零；不等同未授权，查看短 stderrPreview |
| `UI_TOOL_UNAVAILABLE` / hierarchy | uiautomator 不存在/不可执行，人工核对工具，不自动安装 |
| `UI_UNSUPPORTED` / hierarchy | 当前 Android 不支持调用参数/命令；不盲目换后端 |
| `UI_PERMISSION_DENIED` / hierarchy | 有明确 SecurityException/Permission denied 证据；人工核对授权，不自动授予或停止服务 |
| `OUTPUT_LIMIT` / hierarchy/decode | XML/捕获输出超过限额；不回传部分 XML |
| `CONTROL_TIMEOUT` / 当前步骤 | 整体预算耗尽；返回时底层命令可能仍继续，取消未确认 |
| 成功但 `stage:parse` | 字段未知/冲突；不能推断 unlocked，结构化输入仍拒绝 |
| `SCREEN_UNAVAILABLE` / preflight | locked/asleep/unknown 拒绝后续UI或动作；由用户手动准备屏幕，不自动唤醒/解锁 |

传输错误另提供 `requestId`（本次随机correlation）、`check:base64|length|hash|encoding`、`expectedBytes/actualBytes`（双流）、`lengthMatches/hashMatches`布尔值，以及 `wireBytes/encodedBytes/captureLimitBytes/transportLimitBytes/transportLimitReached/captureLimitReached/incomplete` 等已取得的有界元数据；不返回原UI、base64或完整hash。截断和编码损坏分别诊断，失败仍fail-closed。

`retryable` 是诊断提示，不授权自动重试。观察调用可在确认安全后重采样；未知动作必须先查证，不能自动再次执行。客户端未知身份的 uid 为 null/verified=false，已验证身份也不证明命令/字段正确。

已运行的 `phonectl mcp` 进程不会热加载重新构建的模块。修复后需要用户在原终端 Ctrl-C，再使用原有相同配置/token 重启；不要为部署读取运行进程 token 或盲杀他人服务。默认回环启动示例与显式 LAN 配置保持不变。

### uiautomator exit153 的输出捕获修复

真实只读诊断复现：在原执行器继承的256KiB硬文件限额下，连 `uiautomator help` 都会 exit153，stderr 为26字节 `File size limit exceeded`；16MiB有限硬上限仍失败，正常继承限额时 help 返回0。该问题是 app_process/ART 运行时与继承 RLIMIT_FSIZE 的冲突，不能单凭153断定权限不足或XML过大。

执行器现用匿名双管道有界捕获 stdout/stderr，每路仅存 limit+1 字节，余量排空，命令状态单独保留；不再用输出限额降低目标运行时硬文件上限。仍校验合计输出上限及回执完整性。Android拒绝文件FIFO，因此不使用mkfifo/更改SELinux。该边界只限制捕获输出，不是限制可信命令写入任意文件的沙箱；UI本身的临时XML写入后受显式大小检查，目标超时/子进程退出并不保证所有后代已终止。

修复测试覆盖真实 execute 可执行接缝（模拟 ART 有限硬上限失败条件）、中文 XML、真实非零与输出限额、错误预览脱敏、未知/锁屏和整体预算。后续32KiB合成中文输出通过实际rish非PTY稳定复现RESULT_CORRUPT，128KiB即使本地双管道合并仍长度相同但hash错误；PTY修复后32KiB/128KiB生产路径均精确完整（约1.470s/1.482s）。真实设备在明确授权、确认secure=false后仅唤醒和一次非安全上划，临时标准MCP HTTP连续3次phonectl_ui返回49,342字节/145节点、中文、严格UTF-8及XML解析成功，耗时5.878s/5.709s/5.384s。只记录技术指标、不保存界面正文。该证据限于当时页面和机型，不保证后续所有页面/长期后台稳定。

## 自动化证据与真机限制

测试通过官方 MCP Client 经真实临时 HTTP 端口 initialize/list/call，注入 fake phonectl services、真实 runScript/scriptStatus 文件接缝（fake Intent）、真实 control API（fake shell），不运行 bridge。覆盖完整工具清单、Rhino/Node file/inline/status、非零/unknown、非法输入/输出上限、原生源码/收据、锁定/未知屏幕拒绝、数字 Host/Origin/token/body 安全、临时端口清理。构建、类型契约和已有 CLI/API 回归另行记录。

初次实现未执行真机动作。后续可靠性修复已对真实设备只读 screen 做实际API和临时回环MCP采样，观察到1080×2408、锁定且未亮屏、身份UID2000；原始默认/10秒场景曾各28.449s/15.599s失败，修复后连续3样本曾约1.085s/1.192s/1.204s完整成功；最终构建后重采样为1.334s/1.173s/1.227s，默认与显式10秒场景均完整。远程调度超时仍偶发，不能宣称长期稳定。本阶段按明确授权最多两次确认secure=false后做KEYCODE_WAKEUP/非安全上划准备（第一次自然休眠，第二次立即验收成功），未点击/导航微信、输入文本、执行任意原生脚本、安装后端或授予权限。真实uiautomator只读观察已取得3次有效XML；一般tap/text/selector等动作效果仍**未经真机动作验收**。已有 rish 输出通道/后台稳定性和 AutoX 版本限制仍适用，不因 MCP 接口而变得可靠；缺权限/后端必须返回错误，不以 MCP 连接成功证明手机可控。
