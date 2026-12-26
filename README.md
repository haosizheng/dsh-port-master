# 端口管家（Port Master）

端口管家是给 DeepSeek Harness（DSH）用的 macOS 插件包 `dsh-port-master`。它把本机仍在监听的本地开发服务放进 DSH 侧栏的「端口管家」页：看清是哪个项目、哪个地址、占了多少内存、运行了多久，确认后结束它；如果插件记住了启动方式，之后可以在同一页重新开启。

> **当前状态：** 已按用户授权安装到当前 desktop profile（`dsh-port-master` 0.1.0，已启用），`port_master_scan` 与 `port_master_check_port` 两条只读工具已注册。自动化测试在 Node 20 与 DSH 自带 Electron Node 24 下均 309/309 通过，真实 macOS 端到端冒烟通过；**真实 DSH 桌面主要流程实测已通过**：插件列表/详情与图标、侧栏入口、中英文、浅色/深色、确认结束、重新开启与换端口说明、多端口确认、忘记启动方式、焦点恢复和测试数据清理均已现场检查（证据见 `docs/verification.md`）。仅支持 macOS（V1）；Windows/Linux 未实现。

## English

### Overview

Port Master is a macOS bundle for DeepSeek Harness (DSH). Its page in the DSH sidebar lists local development websites and services running on this Mac: the project, address, any other ports in use, approximate memory, and uptime. You decide what to do. Port Master never ends a service you started another way without your confirmation, and never stops unrelated services. It only cleans up services it started itself when the plugin is disabled or DSH exits normally, and never starts anything unless you ask.

### Install and use

The package is `private: true` and not in the plugin marketplace. Install from this local directory with DSH's plugin manager (Plugins → add plugin → install from local directory), or use a packed/unpacked copy of the repository. Requirements: DSH `^0.3.0-rc.4` and macOS; there are no runtime dependencies, install scripts, or build steps. `package.json` `files` ships the Host entry, `src/`, `client.js`, `cordis.patch.yml`, `locale/*.json`, `icon.svg`, this README, and `LICENSE`.

- The **Port Master** entry in the sidebar opens "Local services". The page reads a snapshot on mount, then refreshes every three seconds while the tab is visible, with Refresh at the top right.
- Each service card shows the project name, address, other ports it uses, approximate memory, uptime, where it was started, and (under Details) the working directory and start command with likely secrets redacted. One service is one launch root and its child processes; two separate servers in one project are two cards.
- **Stop service** opens an in-page confirmation listing every address that will be stopped. Cancel has initial focus; Tab stays inside the dialog; Escape and the overlay close it only when idle. If the service is still running after a short wait, a second explicit confirmation offers **Force stop** (SIGKILL). If no start method could be saved, Port Master says so after stopping and cannot reopen that service here.
- **Recently stopped** lists saved start methods. **Start again** uses the saved method, reports the address it actually observes, and explains when the original port was unavailable and the service came up somewhere else. If saving the updated method/port fails, both the actual address and the save warning stay visible. **Forget start method** deletes the saved start method, so that service cannot be reopened here afterward.
- A **Starting** section covers services that were restarted but have no detected port yet. It shows elapsed time and a log you can view. A startup timeout or failure is shown as such, never as success.
- Loading and refresh failures have readable messages and retry; there is no claim that an empty list means the machine is clean.

### Safety and limits

- Port Master scans only the current user's local TCP listeners, using macOS `lsof`/`ps`. It does not use the network or `sudo` and does not write into your project folders. Protected ports, processes, folders, DSH itself, low ports, other users' processes, databases, proxies, and system services are excluded or protected.
- A stop acts only on the confirmed service tree (its launch root and controlled descendants). Every change is re-validated with a fresh scan: an outdated target is rejected as stale and must be confirmed again. Stop sends SIGTERM first and waits a short time; only a second explicit confirmation sends SIGKILL to the same target. Success is reported only after a fresh scan shows the target gone and its old ports are no longer held by that service.
- Services started another way (for example in a terminal) are only stopped when you confirm. Only services Port Master itself started in the current DSH run are ended when the plugin is disabled/reloaded or DSH exits normally. There is no cleanup guarantee after a DSH crash; those processes reappear as external services on the next scan.
- A saved start method holds only what is needed to start again: the launch root's working directory, project name, executable and argument array, original port, framework, and timestamps. It never stores environment variables, logs, or full output. If arguments look like secrets, no start method is saved: you can still stop the service, but Start again is disabled with an explanation.
- Starting again does not restore the original terminal environment; a service that depends on it may fail, and the failure log is shown instead of a false success. If the framework does not accept a port argument, changing ports may fail rather than guessing. Port Master does not stop another program that holds the original port.
- macOS only. Remote hosts, Docker containers, databases, proxies, and system services are not managed. There is no arbitrary command box and no timer-based automatic cleanup. Memory is an approximate snapshot RSS. Logs stay in memory only (about 16 KiB per service), are never written to disk, and are not sent over the network.
- Model tools are read-only: `port_master_scan` returns a small service list without commands, working directories, PIDs, or logs, and `port_master_check_port({ port })` checks whether a port is in use before you start a server. No model tool can stop, start, restart, or forget anything. V1 does not block Bash commands and cannot force a model to call these tools; only your confirmed click changes a service's state.

### Configuration

Override the `config` on the `port-master` row in your profile; the defaults are in `src/config.js` and `cordis.patch.yml` sets `config: {}`. Invalid numbers fall back to defaults; out-of-range integers are clamped. Configuration warnings go to the Host log only.

| Field | Default | Range and meaning |
| --- | ---: | --- |
| `stopGraceMs` | `4000` | `100`–`30000`. How long to wait for exit after SIGTERM (ms). |
| `startTimeoutMs` | `20000` | `1000`–`120000`. How long to wait for an observed port after Start again (ms). A live process past the timeout stays under Starting. |
| `recentLimit` | `8` | `1`–`50`. Maximum saved start methods in Recently stopped. |
| `portSearchSpan` | `20` | `0`–`100`. How far to look for a nearby free port when the original is taken; `0` disables the search. |
| `protectedPorts` | `[]` | Up to 256 port numbers (1–65535). Listeners on these ports are protected and these ports are not chosen for restart. |
| `protectedProcesses` | `[]` | Up to 256 process names (≤256 chars) or positive safe-integer PIDs. Matching processes are never listed for stopping. |
| `protectedCwds` | `[]` | Up to 256 absolute directory paths, normalized and deduplicated. Services under them are protected. |

### Data and privacy

Saved start methods live at `storages/port-master/recipes.json` under the DSH home (`$DSH_HOME` or `~/.dsh`; the profile home when the Host provides one). Writes are atomic. The file contains only the fields needed to start again: no environment variables, logs, or full output. Scan data (PID, argv, working directory) stays in the local Host and the signed-in page; model tools receive only a whitelisted projection. Disabling or uninstalling the plugin does not delete the file; use Forget start method for individual entries, or delete the file by hand once you are sure.

### Verification and removal

Automated checks: `node --check client.js` and `npm test`. `tests/client-static.test.js` is a file-level contract check (manifest, tokens, static copy and structure, icon, metadata, README); it does not render the page or prove installed-DSH appearance, focus, or interaction. Installed-appearance, focus and interaction checks are tracked separately from these automated checks; see the status note above.

To disable or uninstall, use DSH's plugin manager. Normal disable/unload ends only services Port Master started in the current DSH run and keeps the saved start methods. After reinstalling, the page revalidates saved methods (project folder, program, port availability) and shows why unavailable entries cannot be restarted.

---

**中文说明**

## 安装

当前包标记为 `private: true`，未发布到插件市场，适合从本地目录加载：

1. 打开 DSH 的插件管理（Plugins）。
2. 选择添加插件 / 从本地目录安装，指向本仓库目录（或你自行打包并解压后的目录）。
3. 在安装确认中检查包名 `dsh-port-master`、版本 `0.1.0`、工具与页面权限；确认后启用。
4. 侧栏出现「端口管家」（英文界面为 Port Master）入口。点开后页面标题是「本地服务」；插件详情应显示「端口管家」/「Port Master」标题、说明与盾牌插头图标。

要求：DSH `^0.3.0-rc.4`，macOS。包内没有外部运行时依赖，没有安装脚本，没有构建步骤；`package.json` 的 `files` 已包含 Host 入口、`src/`、`client.js`、`cordis.patch.yml`、`locale/*.json`、`icon.svg`、`README.md` 和 `LICENSE`。

## 使用

### 页面与刷新

- 入口在 DSH 侧栏的「端口管家」；主页面标题为「本地服务」，右上角显示上次扫描时间与「刷新」按钮。
- 页面挂载后会立即读取一次快照；此后每约 3 秒刷新一次，但只在页面挂载且浏览器标签可见时进行。标签隐藏时暂停轮询，切回可见时立即刷新。
- 手动刷新、页面卸载时中止未完成的请求、定时器和监听器都会被清理。按钮在刷新或操作进行中禁用，避免重复提交。
- 读取中、读取失败（无法连接 DSH、未登录、平台不支持、服务端错误）都有独立的可读提示和重试入口；不会把「没有扫描到」说成「电脑很干净」。

### 服务卡片

每张卡片对应**一个服务**：一个启动根及其受控后代进程。一个服务监听多个端口时仍是一张卡；同一项目里分别启动的 Vite 和 Flask 是两张卡。卡片显示：

- 项目名、打开地址、其他监听端口（如有）；
- 近似内存（进程树去重后的 RSS 近似值，小于 1 MB 不显示成 0 MB）；
- 已运行时长、来源（「由端口管家启动」/「其他方式启动」）与识别到的框架；识别不了就写「本地开发服务」；
- 可展开的「详情」：工作目录与启动命令；命令中的疑似令牌、密码等参数值由服务端遮盖；
- 主要动作「结束服务」。

页面底部是「最近结束」，显示项目名、旧地址、上次使用时间和「重新开启」/「忘记启动方式」。当前无法重开时按钮禁用并在卡片上显示具体原因，例如项目目录已不存在、原启动程序缺失、启动命令可能含敏感信息、原端口和附近端口都不可用、启动记录存储不可用等。没有最近记录时显示空状态。

如果有正在启动的服务，会出现「启动中」区域：显示「仍在启动，尚未检测到端口」、开始时间、可展开的日志尾部，以及「停止等待」。重启超时但仍存活的进程会留在这里，不会被当成成功。

页面中的提示条会显示启动记录存储读取失败等不影响扫描的告警；未知告警回退到一般文案，不展示原始内部错误。

### 结束服务

点「结束服务」打开页面内模态对话框（不是浏览器原生确认框）：

- 标题写明项目，正文列出将停止的**全部地址**（一个服务监听多个端口时逐项列出，不只主地址）、近似内存和运行时长，并说明端口管家会尝试记住启动方式；若无法保存（例如命令含敏感信息），结束后将不能在这里重新开启。
- 初始焦点落在安全的「取消」按钮；Tab 焦点限制在对话框内；Escape 和点击遮罩只在非忙碌时取消；关闭后焦点回到原来的触发按钮。确认按钮在请求进行中禁用且文案变为进行中，不能重复提交。
- 服务端会在执行前重新扫描并核对目标；若目标已消失或改变，旧确认被拒绝，页面关闭弹窗、刷新并提示重新确认（仅 `stale` 走这一流程）。
- 若服务在等待几秒后仍未退出且服务端允许强制结束，弹窗不会直接强杀，而是切换到**第二次明确确认**「仍在运行，强制结束？」；只有再次点击「强制结束」才会发送 `force`。强制结束仍只针对同一服务。
- 成功结束才关闭弹窗并显示结果；是否记住启动方式会如实说明（「已记住，可重新开启」或「没有记住可用启动方式」）。失败时保留弹窗并显示可读原因。

### 重新开启、忘记启动方式与停止等待

- 「重新开启」按条目显示进行中状态（「正在重新开启…」），其他操作在请求期间禁用。请求期间页面暂停轮询，完成后重新读取快照。
- 重新开启成功后，状态里只展示响应中**实际观察到的**地址（服务结果或 `actualPort`），不会把请求的端口当成成功地址；若原端口当时不可用而换了端口，会明确说明并给出新地址，未换端口时只简短显示实际地址。随后页面刷新并出现新的服务卡片。
- 如果服务已经成功启动，但把新的启动方式/端口写回启动记录失败（例如换端口后存储写入失败），页面仍显示启动成功及实际地址，同时用警告说明新的启动方式未能保存、下次重新开启可能仍用旧方式或旧端口；不会把它说成启动失败。换端口说明与保存警告会同时保留。
- 启动超过等待时间但进程仍活着时（`startup-timeout` / `stillRunning`），页面显示「服务仍在启动，暂未检测到端口」并保留启动中卡片与日志，不显示成功。
- 启动失败时显示可读摘要和可展开的日志尾部；日志只在当前页面内存中显示，不写入本地存储。页面不提供任意命令输入框。
- 「忘记启动方式」会明确说明将删除保存的启动方式、之后无法在这里重新开启该服务，并需要页面内小确认框；「停止等待」也需要页面内确认再调用取消启动。两者与结束弹窗共享焦点、Escape、遮罩和防重复提交规则，不使用 `window.confirm` / `alert` / `prompt`。

### 给模型的只读工具

插件只注册两个只读工具，没有停止、启动或重启工具：

- `port_master_scan`：返回精简的本地服务清单（项目、地址、端口、近似内存、是否可重开等），不包含命令行、工作目录、PID、日志或敏感字段。
- `port_master_check_port({ port })`：在启动本地服务前检查某个端口是否被占用、被哪个可识别项目占用，并给出下一步建议。

同时注入一段简短的提示：启动本地网页或开发服务前先用 `port_master_check_port` 检查端口；遇到占用时告诉用户项目与端口，由用户在「端口管家」里决定，而不是不声不响地换端口。V1 不拦截 Bash 命令，也不保证模型一定会调用工具；改变服务状态始终只能由用户在页面上点击并确认。

## 安全模型

- **只扫描当前用户的本地 TCP 监听**，通过系统自带的 `lsof`/`ps` 获取进程树、启动时间、工作目录、命令、监听地址与 RSS；不访问网络，不使用 `sudo`，不向用户项目目录写入。
- **只展示符合条件的开发服务候选**：同时考虑当前用户、工作目录、开发服务证据、进程祖先与保护清单，不按端口范围或进程名「一锅端」。系统服务、PID 1、低端口（小于 1024）、其他用户的进程、数据库、代理/VPN、DSH 自身及安装/profile 目录、用户在配置中保护的端口/进程/目录都会被保护或排除。
- **一个服务 = 一个启动根及其受控后代**。结束服务只作用于该树，不顺带结束同项目的其他独立服务、整个终端进程组或无关后台任务。
- **每次变更都重新验证**：服务端先做新扫描，核对目标标识、PID 与启动时间、端口；目标过期就返回 `stale`，页面刷新并要求重新确认。结束以 SIGTERM 加有界宽限期为先；只有用户第二次明确确认才对同一目标发送 SIGKILL。只有重新扫描证明目标消失且原端口不再属于该服务，才报告成功。
- **外部服务从不自动清理**。只有由端口管家在当前 DSH 运行中启动并持有句柄的服务，才会在插件正常卸载/重载或 DSH 正常退出时被结束，并保留启动记录。终端或其他方式启动的服务只会在你确认后结束；DSH 崩溃时不承诺清理残留进程，下次扫描会把它们当作外部服务。
- **启动方式尽量少存、可核查**：启动记录只保存**启动根进程**的工作目录（例如在 monorepo 根执行 `npm run dev` 时记录根目录，而不是 Vite 子进程所在的子目录）、项目名、可直接执行的程序与参数数组、原端口、框架与时间戳。不保存环境变量、日志或完整输出。参数看起来像密钥/令牌/密码时不生成启动记录，仍允许你结束该服务，但页面上「重新开启」会禁用并说明原因。启动服务直接用 argv 数组且 `shell: false`，不经过 shell 字符串拼接。
- **不伪造结果**：端口变化后不把请求端口当结果；不能确认新监听属于本次启动的进程树之前只显示「正在启动」；识别不了框架是否接受端口参数时不乱加参数，失败就如实展示日志。
- **启动记录在本地持久化**：默认保存在 DSH 主目录（`$DSH_HOME` 或 `~/.dsh`；Host 提供 profile home 时使用 profile home）下的 `storages/port-master/recipes.json`，以原子方式写入，不写进 `cordis.patch.yml`，也不写进项目目录。存储读取/写入失败会以页面提示或在结果中如实说明，不只假装成功。
- **模型不能改状态**：模型只有只读的端口检查工具与简短提示，没有结束、启动、重启、取消启动或忘记记录的工具。页面变更走需要 DSH 登录态的 `/dsh-port-master/api` JSON 桥，所有响应（包括错误）都不带堆栈或原始内部信息。

## 限制（V1）

- 仅支持 macOS；其他平台会明确提示不可用，不声称支持 Windows/Linux。
- 重新开启不保存、也不恢复原进程的完整环境变量。依赖仅存在于原终端环境的服务可能启动失败；这时会给出日志尾部，不会谎报成功。
- 对无法识别端口参数方式的框架，如果原端口被占用，启动可能失败；不会擅自追加端口参数或结束占用端口别的服务。
- 不管理远程主机、Docker 容器内服务、数据库、代理或系统服务；不提供任意命令输入框；不按定时器自动清理；不分析内存泄漏，只展示扫描时的近似 RSS。
- 没有针对 DSH 崩溃的清理保证；只有正常卸载/退出时才会结束端口管家自己启动并持有的服务。
- 日志尾部仅在内存中临时展示（服务端最多保留约 16 KiB 尾部），不落盘、不发送到网络。页面轮询只读快照，不把轮询结果缓存到持久存储。

## 配置

可在 profile 中覆盖 `port-master` 行的 `config`。不配置时使用以下默认值；不要直接改包内默认文件，以便升级。无效数字会回退到默认值，有限范围内的越界整数会被夹到边界；配置告警只写入 Host 日志（当前页面没有展示配置告警的通道）。

| 字段 | 默认值 | 范围与说明 |
|---|---:|---|
| `stopGraceMs` | `4000` | `100`–`30000`。发送 SIGTERM 后等待退出的宽限时间（毫秒）。 |
| `startTimeoutMs` | `20000` | `1000`–`120000`。重新开启后等待观察到端口的超时（毫秒）；超时但进程仍存活会显示在「启动中」。 |
| `recentLimit` | `8` | `1`–`50`。「最近结束」最多保留的启动记录条数。 |
| `portSearchSpan` | `20` | `0`–`100`。原端口被占时，在附近寻找可用端口的跨度；`0` 表示不寻找额外端口。 |
| `protectedPorts` | `[]` | 端口号列表（`1`–`65535`，最多 256 个）。这些端口上的本地监听会受到保护，且不会被选作重开端口。 |
| `protectedProcesses` | `[]` | 进程名（不超过 256 字符）或正的安全整数 PID，最多 256 项。匹配的进程不会出现在可结束列表。 |
| `protectedCwds` | `[]` | 绝对目录路径，最多 256 项，会规范化并去重；这些目录下的服务会受到保护。 |

配置结构说明见 `src/config.js` 与其测试；`cordis.patch.yml` 默认 `config: {}`。

## 数据与隐私

- 启动记录路径：DSH 主目录下的 `storages/port-master/recipes.json`。内容仅限恢复启动所需的字段，不包含环境变量、标准输出/错误日志、完整命令行输出或扫描到的进程信息。
- 命令显示：服务端只向页面发送已遮盖敏感值的命令文本；疑似含密钥的参数不会写入启动记录。
- 日志：启动失败或仍在启动时的日志尾部只由服务端内存保留并经请求返回，页面只显示在可折叠的 `<pre>` 中，不持久化。
- 扫描数据（PID、argv、cwd）只在本机 Host 内存与已登录页面之间传递；模型工具只拿到白名单投影。

## 验证

仓库内验证命令：

```sh
node --check client.js
npm test
```

`tests/client-static.test.js` 是静态契约检查：验证 `package.json` 导出与 `files` 覆盖运行时资源、加载器 id 与无 `@deepseek-ai/dsh-client-*` 导入、仅使用允许的 DSH 主题令牌、页面顶部内边距叠加宿主的 `--dsh-frame-top-clearance`、无原生 `confirm`/`alert`/`prompt`、端点与轮询/中止/焦点/确认相关代码标记、结束确认包含全部地址、重新开启成功时的换端口说明与启动记录保存警告、文案的单复数与普通用语、卡片动作的项目化无障碍名称、SVG 的 XML 结构与约束、双语 locale 的 `meta.title`/`meta.description` 且无 `meta.detail`、以及本 README 的内容。`tests/client-logic.test.js` 在 VM 中只执行纯辅助函数（地址列表、时长单复数、重新开启结果与实际端口说明），不渲染 React。**这些检查不渲染页面，不能证明实际外观、焦点行为或真实安装后的交互。**

真实安装后的验收清单（已安装；主要流程已在真实桌面实测，瞬时加载/失败等状态以自动化测试为准，详见 `docs/verification.md`）：

1. 在插件详情和侧栏入口检查中英文标题、描述和图标，以及未出现元数据诊断或回退图。
2. 在浅色/深色主题、中文/英文和窄宽度下检查页面排版、URL 换行、可展开详情与日志、焦点可见轮廓与减少动态效果偏好。
3. 用一个可清理的临时项目和测试端口验证：扫描出现卡片、确认结束 → 进程退出且端口释放 → 「最近结束」出现记录 → 重新开启后只显示实际观察到的端口；占用原端口时不会误杀占用者。
4. 验证宽限期后仍运行的进程会进入第二次「仍在运行，强制结束？」确认；确认过期目标被拒绝并刷新；启动超时显示在「启动中」而非成功；失败时能看到日志尾部。
5. 验证键盘 Tab 循环、Escape/遮罩的忙碌保护、关闭后焦点恢复，以及「忘记启动方式」「停止等待」只出现页面内确认框。

## 卸载与禁用

在 DSH 插件管理中禁用或卸载 `dsh-port-master` 即可。正常禁用/卸载会结束端口管家在当前 DSH 运行中启动并持有的服务；其他方式启动的服务不受影响，继续运行。侧栏入口、页面、两个只读工具与提示会被移除，页面卸载会停止轮询并中止请求。

保存的启动记录位于 DSH 数据目录的 `storages/port-master/recipes.json`，禁用或卸载插件不会自动删除它。可以在页面中逐条「忘记启动方式」，或在确认不再需要后手动删除该文件。再次启用/安装后，已有启动记录仍可用于「最近结束」——页面会重新读取并校验项目目录、可执行程序与端口可用性；不可用的记录会保留条目但禁用「重新开启」并说明原因。DSH 异常崩溃后的残留进程不会被自动清理，下次启动时只在扫描结果中以外部服务出现，需要你确认后结束。
