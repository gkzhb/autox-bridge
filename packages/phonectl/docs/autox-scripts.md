# 任意 AutoX 脚本：Rhino / Node

此功能与 `exec` / `shell` 的 Android shell 命令执行不同：源码由 **AutoX 自身原生引擎**执行，不是 Termux Node，不需要 Shizuku、rish、HTTP 配对或监听服务。不安装/升级 AutoX，不修改权限，不自动 fallback 或重跑。

## CLI

在 Termux 安装包后直接使用 `phonectl`；仓库开发先 `pnpm --filter phonectl run build`，用 `pnpm phonectl` 代替命令名。

```sh
phonectl --json script run --engine rhino --file ./task.js
phonectl --json script run --engine node --file ./task.mjs
phonectl --json script run --engine rhino --script 'console.log("hello")'
phonectl --json script run --engine node --script 'import os from "node:os"; await Promise.resolve(); console.log(os.platform())'

# 默认 rhino，默认最多等待 30 秒
phonectl --json script run --script 'console.log("hello")'
# 长驻脚本只要启动收据，不等待结束
phonectl --json script run --engine node --file ./service.mjs --no-wait
# 后续查询上次返回的 requestId；不执行代码，不重跑任务
phonectl --json script status <requestId>
```

`--file` / `--script` **严格二选一**。`--engine` 仅接受 `rhino|node`，默认 `rhino`；**输入文件名不决定引擎**。即使 `--engine rhino --file task.mjs`，复制后仍为 `source.js`；`--engine node --file task.js` 为 `source-<UUID>.mjs`。

文件必须是可读普通 UTF-8 文件；空白、非法 UTF-8、目录、FIFO、缺失文件拒绝。单文件/inline 上限 **262144 UTF-8 字节**。不从 stdin 读取，不上传目录，不执行编译/语法预处理。

`--timeout <ms>` 为 1..3600000、默认30000，限制客户端等待；也作为启动器尚未提交时的绝对过期期限。**超时不取消、不删活跃源码、不杀子引擎、不重新提交**。Intent 本身有最多8秒启动观察期限；该期限也不证明执行取消。

## API 与结果

```ts
import {runScript, scriptStatus} from 'phonectl';
import type {ScriptOptions, ScriptResult, ScriptEngine} from 'phonectl';

const result = await runScript({
  engine: 'node', file: './task.mjs', timeoutMs: 30000,
  // script: '...' 与 file 不可同时传
  wait: true,
});
if (result.state === 'unknown' || result.state === 'submitted') {
  // 自行决定何时查询；不要再次 runScript 代替查询。
  const receipt = await scriptStatus(result.requestId);
}
```

`ScriptOptions` 的公开类型用互斥联合类型约束两种输入；运行时也重复校验，JavaScript调用方不能绕过。第二个可选 `ScriptRuntime` 是文件目录/单次Intent提交的OS适配接缝，生产默认使用上述手机路径与 `am`；自定义 `launch` 必须遵守一次提交、不重试，不用于把源码改在Termux执行。

结果包含：

- 唯一 `requestId`（UUIDv4）、请求 `engine`；
- `actualEngine` 与真实 `engineId`，未观察到原生 `onStart` 时为 `null`；
- `inputMode:'file'|'inline'`、`sourceHash`（SHA256）与 `sourceBytes`，**不默认回显完整源码**；
- `state`、`timedOut`、可选 `lastKnownState` / `error`，`cleanup:'pending'|'complete'`。

| state | 严格语义 |
|---|---|
| `submitted` | 已调用一次 Intent 启动且 launcher 返回0；不是目标开始或完成 |
| `started` | 原生执行监听 `onStart` 已给出目标 engineId/引擎类；可能尚未执行第一条用户语句 |
| `completed` | 本次原生 `onSuccess`，并在返回/清理前观察到目标引擎销毁；不是 console 文本推断 |
| `failed` | 原生 `onException` 或明确的提交前/启动失败，见 `error.code` |
| `unknown` | 等待超时、Intent 结果不明或尚未收到状态；不伪造 exitCode，不自动重试 |

默认 `run` 等待**终态且清理完成**后返回；超时将本次结果冻结为 `unknown`、`timedOut:true`、`lastKnownState`，迟到回调不会修改已经返回的对象。后来显式 `script status` 可读到迟到的真实结果，不代表超时已被“改成成功”。`--no-wait` 只返回 `submitted`；用 `status` 观察 `started` / 终态。`status` 终态且清理完成后消费残留元数据，重复查询报 `SCRIPT_NOT_FOUND`；默认等待返回终态后也已消费，因此不能再查询历史完成任务。无持久任务数据库或重启恢复保证。

工具/输入错误使用 `{ok:false,error}`；拿到任务收据使用 `{ok:true,result}`，**ok 不表示脚本成功完成**。CLI：completed/submitted/started 返回0，failed返回1，等待超时unknown返回124，其他unknown返回2。没有原生进程退出码，**不提供脚本 exitCode**。错误 `SCRIPT_EXCEPTION` 可来自语法或运行时异常；和 `SCRIPT_LAUNCH_FAILED` / 不明 `SCRIPT_LAUNCH_UNCONFIRMED` 区分。错误消息最多1024 UTF-16字符（客户端再限制8192 UTF-8字节）；用户异常可能自行包含敏感内容，不应公开日志。

不采集 console/stdout/stderr，不把 console 消息当完成。日志仍归 AutoX；本接口没有日志订阅、强制取消、stop-all、跨引擎子任务树跟踪。脚本自行启动的子引擎、外部进程、已发出的网络/UI操作不随本任务结束而保证结束。

## 原生语义与文件依赖

源码**逐字节复制、原样执行**，没有函数包装、`eval` 或给用户源码插入标记：Node ESM `import` / top-level await、Rhino开头指令（包括UI模式）交给 AutoX 原生处理。原生 `ScriptFile(...).toSource()` 选择引擎；独立 Rhino bootstrap 经 `ScriptEngineService.execute(source, listener, config)` 提交一次，目标独立引擎执行，不在bootstrap中解释用户源码。

这是**单文件上传，不是项目同步**。新目录 `/sdcard/phonectl/script-<UUID>/` 是 Rhino workingDirectory；Node入口在保留的 `/sdcard/phonectl/scripts/source-<UUID>.mjs`，当前版本Node自身将cwd设为该入口父目录。**不要删除空的 `scripts/` 目录**：AutoX内嵌Node的cwd是应用进程共享状态，删除cwd会使下次Node启动在 `uv_cwd` 失败并可能终止AutoX进程。该空锚目录不是临时源码残留。原输入的相对导入、`require('./...')`、`files.cwd()`、`import.meta.url` 与原输入文件位置不同，邻接依赖不会自动复制。策略：使用 `node:` 内置模块、AutoX内置模块，或显式指定手机上已有可读依赖的绝对路径/`file:///sdcard/...` import URL；Rhino用绝对路径。不要假设能访问 Termux私有目录。需要多文件项目时先显式部署到用户拥有的共享位置，再从单文件入口绝对引用，或另用已有项目同步工具；本命令不改用户已有依赖。Node相对动态导入必须等目标结束后才可安全删入口，因此不会仅凭started删源。

UI模式保留原生指令但本轮不触发UI验收，也不声称所有UI生命周期/AutoX版本已验证。任何长期脚本会保留一个本次Rhino监视器和入口文件直到目标真正销毁；客户端退出不会杀它。目标永不结束则文件也不自动删除。App/监视器被系统杀死可能留下本次目录，不能保证崩溃后清理。不要按通配符删除活跃目录，也不要把重启/强停AutoX当清理策略。

## 清理、单次提交与安全

每次创建新UUID请求目录和唯一入口，bootstrap原子创建 `claim`，重复启动同一launcher不会再次提交。目标提交后立即删除 `request.json`；只有**原生终态并确认目标销毁**后才删除入口、request和launcher。提交前过期/源hash错误/明确后端不可用可以立即清理。跨入原生提交调用后若异常且无法确认目标，保留源码和claim，不自动重试。每次 `run` 本身是新请求；再次运行相同内容会执行第二次，不是跨请求 exactly-once。

正常同步等待会消费本次整个UUID请求目录，Node固定 `scripts/` 空目录保留以保护进程cwd。detach/超时后，监视器清理源码与请求，只保留有界小型 `metadata.json` / `receipt.json` / `claim`，由显式 `status` 消费终态后删除；不自动无限期监听或扫目录。若Intent从未运行/监视器异常，待核实后人工清理本次UUID目录，不能宣称已清理或安全取消。

`/sdcard/phonectl/` 是用户已授权的**公共共享存储**：其他获存储能力应用可能读/改脚本/请求/收据，hash和请求字段校验只是误改/串任务防护，不能抵抗恶意本机app或TOCTOU。删除不是安全擦除。**不要传密钥、口令或敏感源码**。任意脚本拥有用户授予AutoX的权限，不是沙箱；可信本机app模型不等于强认证。未新增HTTP/远程JS入口；现有Bearer认证与exec routes不变。

## 版本和证据

本机 AutoX.js **7.2.3/code723**，Node **v24.11.1**。当前APK `assets/v7modules/engines/index.js` 提供 `execScriptFile` 的 `onStart/onSuccess/onException`；Rhino普通模块只公开便捷执行API，故独立bootstrap使用实际 Java `ScriptExecutionListener`，没有捏造Rhino便捷API的回调签名。

固定官方源码参考（参考版本，不声称APK与Git逐字相同）：

- [ScriptFile.kt](https://github.com/autox-community/AutoX_aiselp/blob/f10667060f63f1d5069eb60635faefe3023ae07c/autojs/src/main/java/com/stardust/autojs/script/ScriptFile.kt)：`.js`（排除node.js）是Rhino，`.mjs` 是Node；生成名不会触发node.js特例。
- [ScriptEngineService.kt](https://github.com/autox-community/AutoX_aiselp/blob/f10667060f63f1d5069eb60635faefe3023ae07c/autojs/src/main/java/com/stardust/autojs/ScriptEngineService.kt)：独立任务、UI模式分派、原生listener。
- [RunnableScriptExecution.java](https://github.com/autox-community/AutoX_aiselp/blob/f10667060f63f1d5069eb60635faefe3023ae07c/autojs/src/main/java/com/stardust/autojs/execution/RunnableScriptExecution.java)：start/success/exception，finally销毁。
- [NodeScriptEngine.kt](https://github.com/autox-community/AutoX_aiselp/blob/f10667060f63f1d5069eb60635faefe3023ae07c/autojs/src/main/java/com/aiselp/autox/engine/NodeScriptEngine.kt)：原生ESM、promise和事件循环，异常回传，cwd。

完整验收记录位于本仓库忽略目录 `.planning/script-run/`，仅固定非敏感测试代码/收据，不作为发布内容：

- 最新四条 **CLI** 真机路径：Rhino file engine3 / inline engine5，Node file engine7 / inline engine9，全部 `completed`、`cleanup:complete`。两种文件输入刻意用相反后缀（Rhino `.mjs`、Node `.js`），证明显式engine优先；唯一marker含真实engineId、中文/引号。Node均执行 `import node:fs` 和 AutoX `engines`、top-level await，返回v24.11.1。不是Termux Node。
- 两引擎各语法错误/运行异常共4项，engine11/13/15/17，全部原生 `SCRIPT_EXCEPTION`，完成清理，没有虚构exitCode。
- Rhino有限7秒脚本、客户端4秒等待：engine19返回unknown/started；唯一marker与后续 `scriptStatus` 确认同一个engine19完成，无重试。Node detach先submitted/null，后续查询engine21完成，独立marker确认v24.11.1。两套验证脚本实际远端退出收据均0。
- 最终只读引擎检查仅有检查器自身，无本次目标/监视器；Node固定目录为空，进程cwd仍为该目录。未启动网络服务；历史8个已知端口独立TCP连接均ECONNREFUSED。本轮固定marker/探针及异常遗留请求已定向清理，保留空 `scripts/` 锚目录。

**必须披露的开发事故：**第一版曾在Node成功后删除每任务cwd；下一Node初始化触发应用自己的 `ENOENT uv_cwd` 日志，AutoX进程自行退出并在后续Intent启动时重建。首轮Rhino68/70、Node72成功，Node inline未确认且没有marker，不冒充成功、不自动重试同一请求。没有调用重启、force-stop或stop-all，但应用进程变化客观上也结束了此前历史阻塞引擎（原进程9/10/11/12）。已通过固定保留Node源目录修复，新增目录生命周期回归，并重新跑通两引擎×两输入和连续Node异常/成功启动；不隐瞒这一副作用，不把旧引擎消失称为安全定向清理。

UI、长期常驻/休眠、恶意本机app、杀进程恢复、子引擎/外部进程取消未真机验收。离线测试覆盖输入/两引擎/原样源码、原生回调与销毁边界、duplicate Intent、超时/迟到/串任务拒绝和未确认不重跑；最终串行 workspace check/build/test:types 全通过；phonectl **42/42**、autox-bridge **36/36**，实际远端退出收据0且时间晚于完整日志。脚本专属离线测试12项包含在42项中；`git diff --check` 和runner语法检查通过。未执行全局安装、npm发布或Git提交。
