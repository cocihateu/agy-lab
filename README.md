> **本 fork 的独立伴生桥接**：可选从独立安装目录加载 Powertools Native Provider API v1 和模型伴生插件，二者均不编译进 Lab。首次需要本 fork 的宿主构建；后续兼容插件更新无需重打宿主。详见 [桥接安装与更新](docs/NATIVE_COMPANIONS.md)。
# AGY Lab

简体中文 | [English](README.en.md)

AGY Lab 提供 Antigravity 桌面版和独立终端命令 `agy-lab`。桌面版支持 macOS（Apple Silicon 与 Intel）、Windows x64 和 Linux x64，可在原生模型选择器和 Orchestrator 中使用第三方模型，也可保存、切换多个 Google 和 ChatGPT 账号。桌面 Lab 使用独立的应用标识（`com.local.agy-lab`）、数据目录和 `agy-lab://` 登录回调。终端 Lab 也有自己的模型配置、凭据和会话。

> **云端会话不能使用 Lab 添加的第三方模型。** Antigravity 的 [Remote Agents](https://antigravity.google/docs/remote-agents/) 在 Google 的服务器上运行，无法访问本机的模型连接。

> **非官方项目。** AGY Lab 与 Google、Antigravity 或 OpenAI 无官方关联。请使用自己合法取得的官方 Antigravity 桌面应用或 `agy` CLI，在本机生成 Lab 副本。修改客户端或使用实验性订阅登录前，请自行确认适用的许可、服务条款和账号资格。只做分享，不是无风险的，请自行判断。

## 下载

| 安装包 | 怎么选 |
| --- | --- |
| [桌面标准版（ZIP）](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer.zip) | 需要 WSL 2 或 SSH 时选用。原版与包内语言服务版本一致时，可用 SSH 远程主机；Windows 还可用实验性 WSL 工作区。 |
| [桌面 Google 导入版（ZIP）](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer-Google-Import.zip) | 在标准版基础上，增加从 Refresh Token 或 JSON 备份导入 Google 账号。 |
| [桌面精简版 Lite（ZIP，约 3 MB）](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer-Lite.zip) | 只用本机工作区。纯本地工作的首选，保留 Google 登录、ChatGPT 订阅和第三方 API；不含 SSH、WSL、RT导入。 |
| [独立 CLI 安装包（ZIP）](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-CLI-Installer.zip) | 在终端里使用 `agy-lab`。需要官方 `agy 1.5.16`，可独立于桌面版安装。 |


[桌面安装](#一键安装独立版) · [CLI 安装与用法](#独立终端命令-agy-lab)

## 一键安装独立版

先准备受支持版本的官方 Antigravity，再将选好的桌面 ZIP **完整解压**到可写目录：

| 系统 | 启动安装器 | 默认安装位置 |
| --- | --- | --- |
| macOS | 双击 `Install.command` | `~/Applications/Antigravity Lab.app` |
| Windows x64 | 双击 `Install.cmd` | `%LOCALAPPDATA%\Programs\Antigravity Lab` |
| Linux x64 | 在解压目录运行 `sh Install.command` | `~/.local/opt/Antigravity Lab` |

安装器识别原版、下载并校验缺少的构建材料，在本机生成独立应用；构建完成后即可打开安装位置中的 **Antigravity Lab**，不必保留安装器。macOS 首次可能弹出 Apple 命令行工具安装窗口，装好后回到安装器按回车。Windows 和 Linux 缺少合适的 Python 时会在解压目录内准备，缺少 Node.js 时各平台也会在此准备。首次下载需要联网。

自定义位置的原版可通过 `--source` 指定。升级时安装器会保留已有的 Lab；要并排安装新版，可按提示选择另一个父目录，或传入 `--install-dir`。三个桌面包都会询问是否启用中文界面，回车保留英文；非交互安装默认使用英文。可用 `--zh` 指定自己的汉化项目，或用 `--no-zh` 关闭中文。支持的原版版本和 SSH 配置见[本地构建](#本地构建)。

制作安装器 ZIP：在仓库根目录运行 `python3 scripts/package_installer.py`。三个桌面包默认都内嵌中文资源，需要仓库旁有 `agy汉化补丁`（或用 `AGY_LAB_ZH_PROJECT` / `--zh-project` 指定）。标准版和 Google 导入版还内嵌 SSH 语言服务，需要 `build/source/linux-server-2.38.0/language_server-linux-x64`（或用 `AGY_LAB_LINUX_SERVER` / `--linux-server` 指定），脚本会按登记的哈希核验；生成精简版加 `--no-ssh`。RT 导入独立于上述资源，加 `--google-import` 并把客户端配置放在 `build/source/google-oauth-client.json` 或 `AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE`。例：

```sh
python3 scripts/package_installer.py --output dist/installers/Antigravity-Lab-Installer.zip
python3 scripts/package_installer.py --google-import --output dist/installers/Antigravity-Lab-Installer-Google-Import.zip
python3 scripts/package_installer.py --no-ssh --output dist/installers/Antigravity-Lab-Installer-Lite.zip
python3 scripts/package_cli_installer.py --output dist/installers/Antigravity-Lab-CLI-Installer.zip
```

## 独立终端命令 agy-lab

准备 [Google 官方 `agy 1.5.16`](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.16)、Python 3.9+ 和 Node.js 22+。完整解压上方的 CLI 安装包，在含有 `INSTALL-CLI.txt` 的目录运行：

| 系统 | 安装命令 |
| --- | --- |
| macOS / Linux | `python3 scripts/install_cli.py` |
| Windows | `py -3 scripts/install_cli.py` |

安装后运行 `agy-lab init`，它会创建示例配置并打印路径。若终端找不到 `agy-lab`，请用安装器打印的完整路径。默认的 `local` 模式使用 Lab 模型，无需登录 Google。

编辑 `init` 打印的 `connections.json`，把示例中的 `baseUrl` 和 `model` 换成服务商地址及模型名，`apiKeyEnv` 填保存 API Key 的环境变量名。本机免密钥服务可省略该项。每个连接有独立 ID，可选 `wireApi`（`chat` 或 `responses`）、`contextTokens` 和 `effortOverride`。配置、会话和工具状态保存在 `~/.agy-lab-cli/`，也可用 `AGY_LAB_CLI_HOME` 指定目录。

```sh
agy-lab models
agy-lab --model MODEL_ID
agy-lab --continue --model MODEL_ID -p "继续上一次任务"
```

**便携安装：** 安装时加 `--output <空目录>`，之后运行该目录下的 `agy-lab`（Windows：`agy-lab.cmd`）。可将它移到有 Node.js 22+ 的同平台机器。官方 `agy` 不在 PATH 时用 `--source <程序路径>` 指定；用 Windows x64 或 Linux x64（glibc）的官方程序作输入，也可在其他平台为它构建便携版。

`agy-lab discover <连接 ID>` 列出该服务商提供的模型及推理档位，加 `--add <模型>...` 按同一地址和密钥写入新连接；`agy-lab models --refresh` 从服务商更新已有连接的推理档位，并只补充未设置的上下文。

两种模式都按会话发送缓存路由标识，续聊沿用原标识。CLI 与桌面版使用相同的规划模式缓存处理。多个终端可同时使用同一配置目录，各自的工具调用推理记录会保留。

ChatGPT 订阅：`agy-lab chatgpt login` 在浏览器中授权（可重复执行以添加多个账号），`agy-lab chatgpt` 查看账号，`use <序号>` 切换，`logout <序号>` 移除。登录后运行 `agy-lab discover chatgpt --add <模型>`，或手动添加 `{"id": "...", "auth": "chatgpt", "model": "..."}`。凭据以密文保存在配置目录，密钥存放在系统钥匙串（macOS 钥匙串、Windows DPAPI、Linux Secret Service 的 `secret-tool`），与桌面 Lab 的账号互不相通。

**订阅模型的速度档位**：用 `agy-lab fast <模型 ID> on` 或 `agy-lab ultra-fast <模型 ID> on` 独立启用 Fast 或 Ultra Fast。以 `luna` 为例，三个 High 版的模型 ID 分别是 `agy-ext-luna-high`、`agy-ext-luna-fast-high` 和 `agy-ext-luna-ultrafast-high`。新启动的 CLI 会话可用 `agy-lab models` 查看选项，并用 `--model` 选择。`local` 和 `google` 模式均可选择；Google 模式下，Orchestrator 的规划者和执行者也可各选各的速度。两个命令都支持 `off` 隐藏相应档位，省略最后一项查看设置，或用 `test` 发起一次消耗订阅额度的请求，检查服务端是否接受并查看返回的档位字段。

Google 登录模式（`agy-lab mode google`，切回用 `agy-lab mode local`）：Google 模型与 Lab 模型出现在同一个会话里，和桌面版一样经本机分流代理，发往 Google 的请求逐字节原样转发。首次运行需要在终端里单独登录一次 Google，令牌保存在 `~/.agy-lab-cli/gemini/` 下，不读写原版 CLI 和桌面版的登录。Google 模式支持官方 agy 1.5.16 的 macOS Apple Silicon、Windows x64 和 Linux x64（glibc）版本。Windows / Linux 构建会核对官方可执行文件后为副本分配独立的登录存储；Windows 成品是本地构建的未签名副本。Linux musl 和其他架构目前只提供 `local` 模式。企业（GCP）账号使用的服务端点不同，暂不支持。Orchestrator 的主模型和执行模型都可从当前账号的普通对话模型及已添加的 Lab 模型中选择。Gemini 规划、第三方模型执行已实测跑通；终端版只提供 low / medium / high / xhigh / max 五档推理强度。

**导出 CLI 云端请求清单：** 在另一个终端运行 `agy-lab requests`，会把最近更新的一次运行导出为当前目录下的 JSON，并打印文件路径。`local` 和 `google` 用同一条命令。用 `agy-lab requests --list` 查看运行 ID 和模式，`agy-lab requests 运行ID` 导出其中一次，或用 `agy-lab requests --all --output 请求清单.json` 将全部保留记录写入指定的新文件。

每次运行单独列出请求路径、模型、CLI 收到的状态、缓存统计和已记录的逐次外部调用。`local` 记录经本机模型服务的请求，`google` 记录经分流代理的请求。清单包含模型名和工具名，不打包对话、配置或凭据文件。`request-inventories/` 保留所有正在运行的清单，以及最近 10 次已结束且有请求记录的清单。旧版 Google 清单也可导出；`local` 从更新后新启动的 CLI 开始记录。

**导出 CLI 会话错误：** 在终端运行 `agy-lab errors`，会把最近出错的会话（含子会话）导出为当前目录下的脱敏文本，并打印文件路径。`agy-lab errors --list` 列出有错误的会话；`agy-lab errors 会话ID` 导出指定会话，`agy-lab errors --all --output 错误报告.txt` 导出全部会话到指定的新文件。两个模式都直接读取 CLI 已保存的会话，范围为最近 7 天、最多 500 条错误。导出使用 Node.js 内置的 [SQLite 模块](https://nodejs.org/download/release/v22.23.0/docs/api/sqlite.html)（22.x 系列需 22.13 或更新版）。

**手机或浏览器接管当前 CLI 会话：** 在 `google` 模式登录后，运行 `agy-lab --remote-control`；可加 `--model MODEL_ID` 指定第三方模型。用同一 Google 账号打开终端显示的链接，选择运行 Lab 的电脑。保持电脑在线、终端开启；输入 `/remote-control off` 可断开远控并保留本地对话。网页中的 **Remote Conversations** 是 Google 托管的云端会话，不能用 Lab 添加的模型；`agy-lab` 也不接受云端启动参数 `--remote-agent`。[官方远控说明](https://antigravity.google/docs/remote-control/)

## 连接第三方模型

1. 打开 AGY Lab，照常使用 Google 账号登录主窗口，再打开 **AGY Lab → 账号与模型连接…**。在 Windows 和 Linux 上，这些入口位于系统托盘菜单；没有托盘（例如默认的 GNOME）时，可在应用启动器中右键点击 **Antigravity Lab → 账号与模型连接…**。
2. 选择连接方式：
   - **API Key**：输入 OpenAI 兼容服务的接口根地址和 Key，点 **获取模型**。接口地址需使用 HTTPS；未加密的 HTTP 仅接受本机和内网地址（`10.x`、`172.16–31.x`、`192.168.x`、`169.254.x`、IPv6 的 `fc00::/7` 与 `fe80::/10`，以及不带点的主机名和 `.local`、`.internal`、`.home.arpa` 域名），此时 Key 和对话在内网中明文传输。已有连接可从列表复用凭据。同一服务的目录可能包括不支持聊天的模型，可用 **测试工具** 检查工具调用兼容性。连接默认使用 Chat Completions（`/chat/completions`），服务商支持时可在列表中把接口格式切到 Responses（`/responses`），下一次请求生效；官方 OpenAI 和 ChatGPT 订阅由 Lab 自动选择，不提供此选项。每个模型还可设为 **仅编排**：只在 Orchestrator 的规划者和执行者中可选，不出现在对话的模型选择器里，重启 Lab 后生效。
   - **ChatGPT 订阅（实验性）**：点 **Sign in with ChatGPT**，在浏览器完成授权并允许订阅共享，再点 **获取订阅模型**。可用性取决于账号资格、授权和服务端支持；该连接使用订阅共享额度，达到上限后不会自动切到 API 计费。
3. 选中模型并点 **添加所选模型**，然后重启 Lab。新增或删除连接都要重启才会更新模型列表。模型与推理档位会出现在原生模型选择器及 **Settings → Models → Orchestrator Settings** 的角色列表中。

在「已添加的模型」里，ChatGPT 订阅连接可独立勾选 **同时提供 Fast 版** 和 **同时提供 Ultra Fast 版**。重启 Lab 后，模型选择器和 Orchestrator 的两个角色列表会在普通版旁显示已启用的版本，推理档位不变。勾选不会切换当前模型；取消勾选并重启会隐藏对应版本。**测试对话** 使用普通版；**测试 Fast** 和 **测试 Ultra Fast** 各发送一次加速请求，检查服务端是否接受并显示响应里的 `service_tier` 字段：`fast` 或 `priority` 表示 Fast，`ultrafast` 表示 Ultra Fast；ChatGPT 订阅后端即使实际已提速，响应也可能回显 `default`，是否提速请以实际输出速度为准。加速是否可用取决于当前账号、模型和服务端，可能消耗更多订阅额度；如果被拒绝，Lab 不会自动改用另一档重试。

推理档位按以下顺序确定：你在「已添加的模型」里通过 **推理** 手动勾选的档位 → 服务在模型列表中上报的档位 → 按模型名识别的内置档位（GPT / o 系列、GLM 5.2+、DeepSeek V4、Kimi K3、Qwen4-Max / Qwen3.8、豆包 Seed 2.1、MiniMax M3.1 Flash、Grok 4.5+、Gemini 2.5+）。选中某个档位时，Lab 在请求里带上 `reasoning_effort`；全部取消勾选则只提供不带该参数的模型本身，适用于不接受这个参数的服务。修改后重启 Lab 生效，**恢复自动识别** 可撤销手动选择。

在 **Orchestrator Settings** 里，当前账号可用的原生对话模型和已添加的 Lab 模型都可以选作主模型或执行模型。第三方模型也可以与官方模型在同一会话中交替使用。读写文件、运行命令和工具审批仍由 Antigravity 处理。

Orchestrator 用数字保存角色选择。Lab 会为停用的模型档位保留原编号，也会避开已见过的官方编号。1200–1650 的编号用完时，新档位会显示「目录已满」。如果在旧版中曾删除连接、隐藏推理档位或调整加速选项，升级后请核对一次规划者和执行者的当前选择。

在模型选择器的 **Orchestrator** 菜单中，可以为当前会话分别点选规划模型（**Orchestrator Model**）和执行模型（**Executor Model**）。自定义模式下，底栏按钮用「规划模型 → 执行模型」的紧凑形式展示（省略 `Orchestrator` 字样与思考档位，例如 `Gemini 4 Neon` 显示为 `Neon`、`ag/deepseek-v4.1-flash` 去掉渠道前缀），悬停可按角色分两行查看完整名称与思考档位（`Extra High` 简写为 `Xhigh`）；菜单行仍展示「规划模型 / 执行模型」。已点选的角色会随当前会话保存，重新打开会话或重启 Lab 都会恢复；未点选的角色以及新会话仍跟随 **Orchestrator Settings**。菜单里的 **Default (Gemini Pro)** 会让两个角色都使用官方默认值。设置尚未加载或所选模型不可用时，Lab 会提示并暂停发送。

### 请求去向与诊断

- 只有选中第三方模型的生成请求会转给对应服务。Lab 重建请求，不复制 Google 的请求头或项目元数据，但**会将生成所需的对话、代码片段及工具结果发给选定服务商**。Google 登录、额度和官方模型请求仍发往 Google；Lab 只在返回的模型目录中追加本地连接。
- **规划模式与缓存**：Lab 把变更的指令和工具限制留在生效那一轮；两处变更之间的原有规则只发送一次。两种模式的工具都已见过后，来回切换可复用此前的请求前缀。订阅工具目录按会话隔离。回退时复用仍与宿主历史一致的部分；压缩改写了历史起点时重新建立前缀。
- 官方 OpenAI Responses 通过 `allowed_tools` 限定本轮工具。使用兼容接口或订阅执行规划任务时，Lab 在本机拦截本轮禁用的工具。订阅最多让模型纠正一次，再次违规即停止。对于没有规划工具的非订阅会话，Skills、插件或规则的小改动连续出现两次后，会成为新的开头。第三方工具调用以占位签名写入会话，推理状态保存在本机，供同一服务后续调用使用。兼容 Chat 接口请求流式用量，支持 DeepSeek 的缓存命中字段；xAI 连接按会话发送 `x-grok-conv-id`。

- 登录和获取订阅模型列表不会生成回答。手动点 **测试对话** 或测试速度档位会发起一次生成；**测试工具** 成功跑完会发起两次：先让模型调用工具，再让它读取工具结果。这些是设置窗口里的测试，独立于会话请求清单。
- 如果启用了 **Best of N** 模型对比，只选一个订阅模型也会按设定的分支数分别运行。查看用量时应计入各个分支中的工具步骤。订阅接口不接受 `max_output_tokens`，因此也不能用宿主设置的单次输出上限推算订阅额度。[OpenAI 订阅接口限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
- ChatGPT 订阅只在明确未送达时自动重试，例如 DNS 查询失败、无法建立连接。请求发出后断线且送达状态不明时，Lab 会提示并停止重发。其他外部连接遇到响应前网络错误时仍最多重试 5 次（间隔 1、2、4、8、16 秒）。收到 HTTP 错误、响应中断或用户取消时均停止。
- **显示云端请求清单**：一次用户对话可以触发多次模型调用。在第三方路径的 `recentCalls` 中，可按时间、模型和会话查看每一步。`generations` 是生成尝试数（含工具纠正），`postAttempts` 是 HTTP 发送尝试数，`usageReports` 是返回用量的生成次数。输出总数已经包含推理。缓存命中率只用服务端报告了缓存读数的输入计算；`unreportedPromptTokens` 是其余已知输入量，命中率为 `null` 表示没有可计算的样本。清单不记录请求头、令牌、对话正文或文件内容。分享前请检查其中的模型名、工具名和其他环境信息。
- **导出错误信息…** 保存官方模型、ChatGPT 订阅和其他 API 的会话错误。默认选中当前会话，也可按会话 ID 选择其他会话或全部，保存为文本。报告保留实际取得的错误原因、状态码和请求编号，子代理错误归入主会话。本机只保留最近 7 天、最多 500 条已脱敏的失败记录，启动时和每小时清理。SSH 断开期间发生的错误，重连时可补查仍显示失败的会话。

API Key、ChatGPT OAuth 凭据和已保存的 Google 账号副本由 Electron `safeStorage` 保存到 Lab 用户数据目录；macOS 使用系统钥匙串，Windows 使用 DPAPI，Linux 的保护取决于 Electron 选用的系统密钥环。Linux 的后端若为 `basic_text`，仍可保存，但本地保护较弱，**账号与模型连接…** 窗口会明确提示。更多边界说明和漏洞报告方式见 [SECURITY.md](SECURITY.md)。

## 多账号

Google 和 ChatGPT 都可以保留多个账号的登录，同一时间各只使用一个「当前」账号，由你手动切换。入口都在 **账号与模型连接…** 窗口。

### Google 账号

- **记住账号**：在主窗口登录后，该账号会出现在「Google 账号」一栏并标为当前。
- **添加**：点 **添加 Google 账号**，主窗口变为未登录（原账号已保存），再在主窗口登录另一个账号。
- **导入 RT / JSON**：选择文件或粘贴单独的 Refresh Token、Cockpit 风格的「邮箱 + RT」记录，或完整的 Antigravity 个人账号备份。文件有多个账号时可逐个勾选。完整备份会先用 `access_token` 向 Google 核对；只有 RT、或 `access_token` 已过期时，Lab 会用同一授权的 RT 换取新访问令牌，并核对邮箱、客户端、`aicode` 权限和期限。文件里的邮箱只作交叉核对。导入只加密保存，不切换当前账号；点账号旁的 **切换** 才会用于主窗口，目标凭据缺失或即将过期时会先续期，续期失败不会退出当前账号。
- **自动续期**：Lab 运行时会在已保存的备用账号登录凭证到期前约 10 分钟处理续期，启动和电脑唤醒时也会检查。如果原生服务确认登录可用但没有写回新凭证，Lab 会核对实际登录的邮箱，允许在 45 分钟内切回这份登录。临时失败会在 15 分钟后重试，也可以点 **切换** 重试；如果账号旁提示重新登录，通过 **添加 Google 账号** 完成授权。
- **切换**：在目标账号一行点 **切换**。已续期的账号可直接切换。若该账号正在续期，Lab 会接着完成同一次请求；其他账号的后台续期不挡住切换。切换时主窗口会重新加载，本地历史对话由所有账号共用。
- **移除**：只在本机忘记该账号，不会撤销 Google 授权。

**发行版配置**：RT / JSON 导入是可选功能，默认构建不启用。需要时，将获准随桌面应用分发的 Google **installed** 客户端 JSON 放在 `build/source/google-oauth-client.json`，或用 `AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE` 指定位置；客户端须与 RT 的签发和原生续期一致。构建会把配置写入 Lab 副本；没有配置时界面不显示「导入 RT / JSON…」，只能使用「添加 Google 账号」原生登录。`python3 scripts/package_installer.py` 默认生成不带导入功能的安装包，加 `--google-import` 才会把配置打进 ZIP。

换账号时不要使用主窗口自带的退出登录：它会让 Google 作废该账号的凭据，之后无法再切回。

当前账号的凭据仍由语言服务管理；Lab 切换账号时只改写自己的登录条目。macOS 使用钥匙串，Windows 使用凭据管理器。Linux 多账号切换需要提供 `login` 密钥集合的 Secret Service，以及系统 Python 3 的 libsecret 绑定（例如 Debian/Ubuntu 的 `python3-gi`、`gir1.2-secret-1`）。没有 Secret Service 时，语言服务会使用 Lab 独立的本地文件存储，仍可登录单个账号，不支持多账号切换。其他账号的副本由 Lab 的 `safeStorage` 保存。macOS Apple Silicon 已用真实账号验收；macOS Intel、Windows 本地工作区与 Linux 桌面的账号切换尚未验收。WSL 工作区的登录保存在发行版内，不支持切换。

### ChatGPT 账号

- **添加**：点 **添加 ChatGPT 账号**，在浏览器授权。授权的是浏览器当前登录的 ChatGPT 账号，添加另一个账号前请先在浏览器里切换；同一账号不能重复添加。
- **切换**：在目标账号一行点 **切换**，下一次请求起使用该账号的订阅共享额度，无需重启。添加账号不会自动切换，只有第一个账号会自动成为当前。
- **移除**：退出该账号并尝试撤销授权；移除的是当前账号时，改用列表中的下一个。

已添加的订阅模型由所有 ChatGPT 账号共用。账号套餐不同时，某个模型可能在另一个账号上不可用，可用该账号重新 **获取订阅模型**。切换后首轮请求不会命中提示缓存。

## 与原版共享的规则和 Skills

Lab 启动时把全局规则 `~/.gemini/GEMINI.md` 和全局 Skills 目录链接到原版应用的同名位置，两边编辑互通；对话记录默认不共享（见下节），插件和其他配置不共享。全局 Skills 放在 `~/.gemini/config/skills/<名字>/SKILL.md`（原版 Antigravity 读取这里；`~/.gemini/skills` 也会同步，但原版不从那里加载 Skills）。原版还没有这些位置时，Lab 会把自己已有的规则或 Skills 搬过去再链接，没有则建一个空的 Skills 目录。之前的 Lab 副本与原版冲突时，改名为 `*.lab-local` 保留。修改在重启 Lab 后生效。

## 与原版同步对话记录和项目（可选）

在 **账号与模型连接 → 对话记录与项目** 中选择 **独立**（默认）或 **同步**，重启 Lab 后生效。已开启同步的用户升级后重启即可。

- **同步**：Lab 把对话、对话产物（`brain`）、批注、章节标题和对话锁（`presence`）链接到原版 `~/.gemini/antigravity/` 下的同名目录，两边看到同一份对话。Lab 原有的记录改名为 `*.lab-local` 保留，不与原版合并。对话摘要库和对话索引仍各自保存，语言服务启动时会根据对话目录重新整理。知识库和登录状态各自保存。
- **项目**：两边共用 `~/.gemini/config/projects/`，项目菜单、资源、权限和启动脚本都随项目同步，包括已保存的「Not in Project」设置。开启同步时按项目 ID 补入 Lab 已建项目；同名不同 ID 的项目都保留，重名的 Lab 项目用数字后缀区分。同一 ID 以原版为准，Lab 开启同步前的版本保存在 `config/projects.lab-local/`。
- **独立**：恢复 Lab 开启同步前的对话记录和项目；同步期间新建或修改的内容保留在原版目录。
- 同步时不要同时运行两个应用：两边可能互相覆盖对话列表或项目修改。打开 Lab 时如果检测到原版正在运行，会提示先退出原版。
- Lab 和原版登录不同的 Google 账号时，同步后两边会看到对方账号下的对话。在 Lab 里继续的第三方模型对话，在原版中打开后只能换用原版的模型。
- WSL 工作区同样遵循此设置：连接发行版时，Lab 与该发行版内原版的 `~/.gemini` 同步对话和项目，需要发行版内有 Python 3.7 或更高版本。Windows 本机和各发行版的记录彼此独立，WSL 里只会看到原版在同一发行版中的对话和项目。SSH 远程主机的记录仍然独立。

## 本地构建

需要 Python 3.9+、Node.js 22.12+ 和 `@electron/asar`。macOS 构建还需要 Xcode Command Line Tools。

1. 在仓库根目录运行 `npm ci` 按锁定版本安装构建工具；也可使用已全局安装并在 `PATH` 中的 `asar`。
2. 从 [Electron 44.9.1 官方发行页](https://github.com/electron/electron/releases/tag/v44.9.1)获取对应平台的 Electron zip 和 `SHASUMS256.txt`，放进 `build/source/`，将校验清单改名为 `electron-44.9.1-SHASUMS256.txt`。
3. 按平台运行下方命令。已有成品不会被覆盖；需要并排构建时，可用 `--output` 指定 `dist/` 下的其他输出路径。

### macOS

需要带有效 Google 签名的 Antigravity：Apple Silicon 支持 **2.35.1、2.35.2、2.36.0、2.37.0 和 2.38.0**，Intel 支持 **2.36.0、2.37.0 和 2.38.0**。Apple Silicon 默认使用 `/Applications/Antigravity.app`：

```sh
python3 scripts/build_app.py --source /Applications/Antigravity.app
```

输出为 `dist/Antigravity Lab.app`。构建脚本校验原版应用签名和 Electron 压缩包，再对副本中的启动器及语言服务进行本地签名。

构建 Intel 版时，`--source` 指向来自官方 Intel dmg 的 `Antigravity.app`，并将 `electron-v44.9.1-darwin-x64.zip` 放入 `build/source/`。构建脚本按源应用架构自动选择 Electron 压缩包；Apple Silicon 上也能构建 Intel 版，反之亦然。

Intel 版已在 Apple Silicon 上完成构建、签名校验，并确认补丁后的语言服务能在 Rosetta 下启动；尚未在 Intel Mac 上运行，登录后的功能未验收。

### Windows x64

需要 Windows x64 原版 Antigravity **2.35.1、2.35.2、2.36.0、2.37.0 或 2.38.0** 的安装目录。输出为免安装目录 `dist\Antigravity Lab\`。2.36.0 已在 Windows 上完成构建和未登录状态下的启动检查；登录后的使用（包括 Google 账号切换）尚未在 Windows 上验收：

```powershell
python scripts\build_app.py --source "$env:LOCALAPPDATA\Programs\antigravity"
```

Windows 不依赖已安装可执行文件的 Authenticode 状态：受支持版本的 `Antigravity.exe` 和 `language_server.exe` 在安装后是 `NotSigned`，但官方 NSIS 安装包本身具有有效 Google LLC 签名。构建会用版本对应的已登记哈希核验 `--source` 下的 `resources\app.asar`、`resources\bin\language_server.exe`，以及 `resources\app.asar.unpacked` 下文件相对路径和内容的确定性树哈希；并核验 ASAR 内的版本和补丁锚点。`resources\bin\` 下若出现未登记的 `.exe`、`.cmd`、`.bat`、`.ps1` 或 `.js`，构建也会停止。Electron ZIP 则使用随附的官方 SHA-256 清单核验，并检查归档内的 Electron 版本。

`--installer` 是可选的额外来源校验。只有显式传入时，脚本才会要求该 NSIS 安装包具有有效 Google LLC Authenticode 签名，且产品版本与已核验的安装目录一致。脚本不会自动寻找安装包：

```powershell
python scripts\build_app.py --source C:\path\to\antigravity --installer C:\path\to\Antigravity-x64.exe
```

如果语言服务副本没有 PE 证书表，构建会跳过证书清理；如果存在补丁后失效的尾部证书块，构建会从副本移除它并清零 PE 校验和。Windows 副本使用独立数据目录、Windows 凭据隔离、`agy-lab://` 回调、系统托盘入口及 `com.local.agy-lab` AppUserModelID。

Windows 构建只用到 Python 和 `asar`，也可以在 macOS 上对一份原版 Windows 安装目录运行同一命令（不带 `--installer`）；输入哈希在两个平台上的计算结果相同。

#### WSL 工作区（实验性）

Windows x64 上的 WSL 2 工作区支持原版 2.36.0、2.37.0 和 2.38.0。请选择带匹配版本 Linux 语言服务的**桌面标准版**或 **Google 导入版**；只用本机工作区可选 Lite。

WSL 工作区需要在构建时加入与原版一致的官方 Linux x64 语言服务（[2.38.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-4725664708952064/unsigned/language_server-linux-x64)、[2.37.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.37.0-6712985268387840/unsigned/language_server-linux-x64)、[2.36.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.36.0-5596661662220288/unsigned/language_server-linux-x64)），构建会按登记的 SHA-256 核验并补丁后随 Lab 携带：

```powershell
python scripts\build_app.py --source "$env:LOCALAPPDATA\Programs\antigravity" --linux-server C:\path\to\language_server-linux-x64
```

打开 WSL 工作区时，Lab 先用发行版内的 `bash` 探测能否直接连接 Windows 模型代理，能连就沿用直连。**Windows 10 默认 NAT 网络**下，Lab 会通过 `wsl.exe` 和发行版内的 `python3`（3.7 或更高版本）接通模型请求和桌面回调。用户保留现有网络设置即可。若助手无法启动，本次会话会使用 Google 官方端点；安装好发行版内的 Python 3 后重新打开工作区即可重试。

Lab 在发行版内使用独立的 `~/.agy-lab-server` 和 `~/.agy-lab`；全局规则和 Skills 链接到发行版内原版应用的 `~/.gemini`。2.36.0 已在 Windows + Ubuntu 上验证语言服务安装和启动。NAT 通道已用临时模型服务验证流式回复、并发、取消和桌面回调，真实 Win10 机器上的登录及模型交接仍待验收。

### Linux x64

**实验性**：可以构建并在未登录状态下启动，登录后的功能尚未在真实 Linux 桌面上验收（详见本节末尾）。支持官方 Linux x64 Antigravity **2.36.0、2.37.0 和 2.38.0**，不支持 ARM64，无需安装或启动原版。下载官方桌面包（[2.38.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-4725664708952064/linux-x64/Antigravity.tar.gz)、[2.37.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.37.0-6712985268387840/linux-x64/Antigravity.tar.gz)、[2.36.0](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.36.0-5596661662220288/linux-x64/Antigravity.tar.gz)） 和官方 `electron-v44.9.1-linux-x64.zip` 及校验清单到 `build/source/`，按前文重命名清单。解压后从仓库根目录运行：

```sh
tar -xzf build/source/Antigravity.tar.gz -C build/source
python3 scripts/build_app.py --source build/source/Antigravity-x64
"dist/Antigravity Lab/Antigravity Lab"
```

输出是免安装目录 `dist/Antigravity Lab/`，可加 `--zh /path/to/antigravity-zh` 构建中文界面。构建核验原版 ASAR、解包资源树、语言服务和 Electron ZIP；不沿用原版宿主或更新配置。不生成 deb、rpm 或 AppImage。

Linux 构建同样只用到 Python 和 `asar`，也可以在 macOS 上构建后把整个目录拷到 Linux 上运行（压缩包中的可执行权限会保留）。在 macOS 上要直接运行 Linux 的构建脚本，并用 `--output` 避开 macOS 成品的默认路径：

```sh
python3 scripts/platform_linux.py --source build/source/Antigravity-x64 --output "dist/linux/Antigravity Lab"
```

**Ubuntu 24.04 等系统上的 Chromium 沙箱**：如果启动时报 `No usable sandbox` 或创建用户命名空间时出现 `Operation not permitted`，请检查内核日志中的 AppArmor 拒绝记录及 `sysctl kernel.apparmor_restrict_unprivileged_userns`。AppArmor 可能阻止新路径下的 Electron 创建沙箱所需的用户命名空间；构建保留官方 ZIP 中 `chrome-sandbox` 的普通执行权限，但不会提升权限或设置 root SUID。不要用 `--no-sandbox` 或全局关闭限制来绕过。管理员可参考 [Chromium 的说明](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md)，仅为可信且普通用户不可修改的 Lab 可执行文件绝对路径添加带 `userns,` 的 AppArmor 配置。也可以由管理员在整套成品均由 root 管理、普通用户不可修改的安装目录中，确认 `chrome-sandbox` 来自已核验的 Electron ZIP 后，将它设为 `root:root`、模式 `4755`；不要在可写的便携目录中设置 SUID。

安装或升级后启动一次 Lab，即会更新 `~/.local/share/applications/com.local.agy-lab.desktop`（如设置 `XDG_DATA_HOME` 则使用其 `applications/`），并通过 `xdg-mime` 注册 `agy-lab://`。右键应用启动器中的 **Antigravity Lab**，即可直接选择 **账号与模型连接…**、**显示云端请求清单** 或 **导出错误信息…**。浏览器将回调 URL 作为命令行参数交给 Lab，已运行的副本通过 Electron 的单实例事件处理；原版启动器和 `antigravity://` 不变。移动成品目录后，直接运行一次新路径下的可执行文件以更新启动器。启动器目前不带图标，在应用列表中显示为通用图标。

卸载时删除成品目录和上述 `com.local.agy-lab.desktop`（Lab 不会自行移除它）；如需同时清除数据，再删除下面的数据目录。

Lab 与语言服务的数据默认位于 `~/.config/AGY Lab/`（配置了 `XDG_CONFIG_HOME` 时使用其下的 `AGY Lab/`）。与其他平台一样，只有全局规则与 Skills 可通过链接共享；会话和配置文件独立。

2.36.0 已在 Linux x64 的 Xvfb 会话中使用隔离的用户目录验证主窗口启动、语言服务启动、Lab 数据目录隔离、`agy-lab://` 注册，以及从桌面快捷项打开连接窗口。不使用系统密钥环时，连接窗口显示弱保护提示。真实账号登录与回跳、第三方模型交接及 Google 多账号切换均为**未验收**。

### SSH 远程主机（实验性）

**尚未用真实主机和真实账号验收。** 原版自带的 SSH 远程功能在 Lab 中经过改写：远端运行 Lab 打过补丁的语言服务，使用 Lab 自己的目录，与原版完全隔离。

#### 构建

macOS 和 Windows 构建需要加入官方 Linux x64 语言服务（与 WSL 共用，[2.38.0 下载](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-4725664708952064/unsigned/language_server-linux-x64)、[2.37.0 下载](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.37.0-6712985268387840/unsigned/language_server-linux-x64)、[2.36.0 下载](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.36.0-5596661662220288/unsigned/language_server-linux-x64)），构建会核验哈希并打补丁后随 Lab 携带。Linux 桌面版直接使用自带的语言服务，不需要这个参数：

```sh
python3 scripts/build_app.py --source /Applications/Antigravity.app --linux-server /path/to/language_server-linux-x64
```

一键安装包中的 `Antigravity-Lab-Installer.zip` 和 `Google-Import.zip` 已内嵌这份语言服务：macOS / Windows 上，原版与包内服务版本一致时自动启用 SSH。版本不一致时，可用 `--linux-server` 指定匹配的官方服务。`Antigravity-Lab-Installer-Lite.zip` 是精简版，不内嵌语言服务，安装时自动构建为不支持 SSH 的版本（体积约 3 MB，其余功能相同）。不需要 SSH 时也可在任意包安装时传 `--no-ssh`（三个平台都支持）：所有 SSH 连接（新建、命令行 `--ssh-host`、恢复上次的窗口、自动重连）在第一步就被拒绝并给出提示，不会开启转发，也不会生成令牌。界面里的 SSH 入口来自语言服务内置的界面，仍会显示。macOS 上 `--no-ssh` 不能和 `--linux-server` 同时使用；Windows 上 `--linux-server` 仍用于 WSL。自行构建且不带 `--linux-server`（也没有 `--no-ssh`）时，连接会在上传语言服务这一步报错。

#### 主机要求

- Linux x64，有 POSIX `sh` 和 `gzip`；不支持 arm64 和 Windows 主机。
- 支持 Antigravity 2.36.0、2.37.0 和 2.38.0。
- 使用第三方模型时，主机的 sshd 要允许 TCP 转发（`AllowTcpForwarding`），并且有 `curl` 或 `wget`。

#### 已知限制

- **首次连接要上传约 225 MB**：Lab 总是从本机上传自己的语言服务，从不在主机上下载原版；同一补丁版本之后不再重复上传。
- **第三方模型依赖这台电脑**：配置了第三方连接后，远端的全部模型请求（包括 Google）都经过本机转发。断开连接后，远端后台继续运行的代理无法调用任何模型；原版的设计是断开后照样能运行。没有第三方连接时，远端直连 Google，和原版一样。
- **不能按主机单独关闭转发**：只要 Lab 里有第三方连接，所有 SSH 主机都走转发。
- **已运行的远端服务不会切换线路**：在添加第三方连接之前启动的远端服务仍然直连 Google，要在远端窗口停止服务器后重新连接。
- **用别名连接旧版远端服务**：如果服务缺少转发标识，Lab 会提示无法确认转发。使用原地址连接一次后，相同配置的别名即可共用转发；也可以停止远端服务后重新连接。
- **端口被占用时**：如果端口还被睡眠前的旧会话占着，这次新启动的服务只用 Google 模型，等旧会话结束后重启远端服务即可。如果被其他用户的进程占用，Lab 会为该主机更换端口和令牌并提示；仍在运行的远端服务在重启前无法调用任何模型。
- **影响代理在远端执行的命令**：这些命令会继承大写的 `HTTP_PROXY`。curl、wget、apt 不读大写变量，不受影响；Go、Python 等工具访问外部 `http://` 明文地址会被拒绝（`https://` 和本机地址不受影响），需要去掉 `HTTP_PROXY` 再运行。这些命令也能读到令牌，它们本来就以你的身份运行。
- **其他**：开发用环境变量 `ANTIGRAVITY_SSH_LS_VERSION` / `ANTIGRAVITY_SSH_LS_REMOTE_PATH` 在 Lab 中无效。远端窗口可能不显示中文界面。用量插件读不到主机上的数据。

#### 工作方式

- **目录**：远端安装在 `~/.agy-lab-hub-server`，数据在 `~/.agy-lab/gemini`，登录凭据只存在 Lab 自己的位置；原版的 `~/.antigravity-hub-server`、`~/.gemini` 和其中登录的账号都不受影响。全局规则和 Skills 会链接到主机上原版的 `~/.gemini` 副本。
- **令牌**：主机上的其他用户也能连到转发端口，所以每台主机有独立的随机令牌。令牌只放在远端语言服务的 `HTTP_PROXY` 环境变量里（只有你本人和 root 能读），不出现在命令行参数中；本机加密保存在 Lab 数据目录的 `ssh-forwards.json`。本机只放行带有效令牌、发往 Cloud Code 的请求。
- **检查**：远端每次启动语言服务前，会用 `curl` 或 `wget` 做一次性检查，确认端口确实通到这台电脑，通过后才让新服务走转发。

### 可选：中文界面

中文界面来自同一作者的 [antigravity-zh](https://github.com/Fanch-hui/antigravity-zh) 项目（MIT 许可证）。本仓库只包含集成代码，不附带它的源码或词库，构建时指向一份它的检出目录即可。构建会执行该目录中的代码，如果使用其他来源的副本，请先确认来源可信：

```sh
git clone https://github.com/Fanch-hui/antigravity-zh.git /path/to/antigravity-zh
python3 scripts/build_app.py --source /Applications/Antigravity.app --zh /path/to/antigravity-zh
```

一键安装器已把汉化项目的 `src/`、`runtime/`、`locales/` 内嵌进 ZIP，安装时交互询问是否启用，无需自己检出；传入 `--zh /path/to/antigravity-zh` 则改用指定的检出目录，`--no-zh` 明确关闭。构建先运行汉化项目的界面兼容性检查，不通过即停止；Antigravity 出新版本后，需要等 antigravity-zh 适配该版本才能带中文界面构建。翻译脚本只在应用主界面文档准备就绪后运行，不开启调试端口，也不作用于内置浏览器标签页。

### 可选：上下文与用量面板

[agy-context-speed](https://github.com/Fanch-hui/agy-context-speed) 是同一作者的 Antigravity 侧边面板插件，显示上下文占用、生成速度、缓存命中和用量。它的安装脚本面向原版应用；Lab 的数据目录是独立的，所以本仓库提供一份补丁 `plugins/agy-context-speed.lab.patch`，让插件只读取 Lab 自己的会话，并增加第三方模型的统计（本会话、本周、本月的用量和等价 API 费用估算，不是订阅账单）。补丁对应上游提交 `d4344b1`：

```sh
git clone https://github.com/Fanch-hui/agy-context-speed.git
cd agy-context-speed
git switch --detach d4344b1
git apply -p1 /path/to/agy-lab/plugins/agy-context-speed.lab.patch
```

然后在 Lab 完全退出的状态下手动安装到 Lab 的数据目录（macOS 为 `~/Library/Application Support/AGY Lab/gemini/config`，Windows 为 `%APPDATA%\AGY Lab\gemini\config`，Linux 默认为 `~/.config/AGY Lab/gemini/config`）：

1. 把 `plugin.json`、`sidecars/` 和 `README.md` 复制到该目录下的 `plugins/agy-context-speed/`。
2. 在该目录的 `config.json` 里加入 `"sidecars": { "agy-context-speed/monitor": { "enabled": true } }`（已有 `sidecars` 时只添加这一项）。

不要对打过补丁的副本运行插件自带的安装脚本，它会装到原版应用的 `~/.gemini`。重新打开 Lab 后，在对话右上角的 **⋮ → Extensions → Context & Speed** 打开面板。WSL 会话的数据在发行版里，面板读不到。

### 验证与常见问题

- `npm test` 运行自动化测试，不需要 Antigravity 安装包或真实账号。测试中的本地 HTTP 服务需要能访问 `127.0.0.1`。真实登录、界面和 Orchestrator 交接需手动验收。
- `python -m unittest discover -s test -v` 运行 Python 单元测试，包括 PE / ELF 补丁和构建输入验证，不需要真实安装包或 PowerShell。
- **升级原版后构建失败**：本项目按受支持的版本、输入哈希及补丁锚点检查，不保证新版兼容。请使用支持的版本或等待对应适配，不要跳过校验。
- **macOS 提示应用无法验证**：Lab 是在本机构建、临时签名的副本，不是 Google 签名或 Apple 公证的发行版。先确认源文件和构建过程可信，再按 macOS 提示处理；不要关闭全局安全检查。

## 社区

欢迎到 [LINUX DO](https://linux.do) 社区交流使用体验、反馈问题和分享配置。

## 许可证

本项目自有源码采用 [MIT 许可证](LICENSE)。Antigravity、Electron、antigravity-zh 和 agy-context-speed 不因本仓库的许可而改变各自的授权条款。
