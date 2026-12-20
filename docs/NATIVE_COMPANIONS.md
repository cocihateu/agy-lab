# 独立原生模型伴生桥接

此 fork 增加可选桥接，默认关闭。不需要时保持原 Lab 行为。启用后，模型提供方来自独立伴生插件；Powertools 也从独立安装目录加载，不复制到应用 ASAR。

## 安装布局

Windows 默认目标 Lab 配置根为 `%APPDATA%/AGY Lab`：

```text
AGY Lab/
  native-companions.json
  gemini/config/plugins/
    agy-powertools/                       # 此 fork，含 api/compatibility.json
    agy-powertools-mods-native-models/     # 独立伴生包
```

两个包都需在目标宿主 Customizations 启用。Lab 本身需从此 fork 的源码构建一次；以后在 API v1 不变时，替换两个插件目录即可，不需要重打 Lab。

创建独立的桥接配置（不是全局 `config.json`）：

```json
{
  "enabled": true,
  "apiVersion": 1
}
```

默认从上述插件目录加载。也可显式提供绝对 `powertoolsDir`、`companionDir` 和 `dataDir`。例如要继续使用 0.1.x 原型的模型与 Key，`dataDir` 指向原插件数据目录；不要复制或读取其他应用的登录凭据。

可运行 `python scripts/configure_native_companions.py --profile <Lab资料绝对目录> --powertools <插件绝对目录> --companion <伴生插件绝对目录> [--data-dir <已有模型数据目录>]`。工具只创建桥接配置并备份旧文件，不修改插件启用状态、账号或全局权限。

重启目标 Lab，在托盘/应用菜单打开 **第三方模型…**。这里保存的模型进入原生模型选择器和 Orchestrator。原 Lab 的账号窗口保持上游功能，但桥接开启期间它的内置第三方连接不参与模型路由，使用伴生窗口管理模型。

## 生命周期与安全边界

- 禁用任一插件或桥接后，新的第三方生成请求失败关闭，不转发给 Google。重启刷新模型列表。
- 只有明确配置的两个目录会加载；版本、插件身份和普通文件边界检查失败时停止，不静默回退。
- 官方登录/授权/功能门槛保持原有行为；不会启用缺失的 Orchestrator 权益，不修改工具审批。
- 原生请求转发保持 Google 错误状态；伴生模型请求重新构建，只用本服务凭据。
- Powertools 的 Sidecar 在宿主管理模式只提供状态页，不执行原版重启器。主进程通过公共 API 加载界面核心并提供自身重启回调。
- 初次读取原版 Powertools 代理和语言设置作为默认；之后保存到此资料根的 `powertools/`，不写回原版设置。
- 当前数据与维护目录独立；支持 `hostCapabilities.accounts` 的宿主会通过适配器桥接 Lab 独立的 Google 账号槽与加密存储，由 Powertools 展示账号管理、侧栏切换与额度总览（不读取或复制原版登录凭据）。SSH/WSL 联合场景尚未验收，先用于本机工作区。

## 更新工作流

**Powertools**：客户端新增“检测上游更新”（只提醒）。手动同步 fork 后，Powertools Action 测试并发布 `native.N` 兼容版；客户端通过兼容版更新按钮暂存、重启、替换 Powertools 自己的目录，备份旧版。不会下载上游原包覆盖 API。

**伴生插件**：源码位于 `companions/agy-powertools-mods-native-models/`，独立 `0.3.0` 版本和 ZIP。可单独发布、替换，不编译进 Lab。

**Lab**：桥接和宿主协议改变时才重建。上游 Antigravity 升级仍可能要求适配，不能承诺永不更新。`sync-upstream.yml` 是手动同步 PR 工作流，没有定时自动同步。

合并两边功能分支后，Lab 仓库变量 `POWERTOOLS_NATIVE_REF`、Powertools 仓库变量 `LAB_NATIVE_REF` 与工作流默认回退分支均使用 `main`。原 Lab 更新器的发行源也应保持在本 fork，避免上游包覆盖桥接。

## CI 与验证

`native-companions.yml` 对 Linux/Windows 跑 Powertools 公共 API、伴生插件和三包联合测试；Linux 跑完整 Lab 上游测试。独立输出伴生 ZIP 和 Lab 构建源码 ZIP。

没有在 GitHub Actions 中打包用户机器的官方 Antigravity 二进制。Lab 安装构建仍核验用户合法取得的官方应用输入。普通 CI artifact 为测试构建，不代表已发布客户端兼容版。

本地针对性联合测试：

```sh
node --test test/native-companion-contract.test.cjs
npm --prefix companions/agy-powertools-mods-native-models test
```

`POWERTOOLS_SOURCE` 可指定相邻 Powertools fork；CI 总是检出依赖后运行此测试。缺少依赖的普通上游测试会显式 skip 联合用例。
