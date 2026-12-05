# 原生模型伴生扩展 0.2.0

独立维护的 Powertools 伴生插件，接入 Magpie 等 OpenAI 兼容服务。支持 Chat Completions / Responses、推理档位、模型上下文和仅编排选项。模型显示名称不拼接接口地址，服务地址和 API Key 可保存复用。

## 依赖

- 支持 **Native Provider API v1** 的 `cocihateu/agy-powertools` fork。
- 支持动态伴生桥接的 `cocihateu/agy-lab` fork。
- 原版 Antigravity 没有本插件需要的宿主接口，单独安装 Sidecar 不会改变原生模型目录。

本插件不含 Powertools 副本，不导入其内部模块，不构建 Electron，不修改宿主安装文件，不注册全局重启器。`native-provider.cjs` 仅调用 `registerNativeModelProvider` 和 `registerSettingsPanel`。Lab 调用独立安装的 Powertools 公共 API，再加载本插件。

## 安装与启用

把解压后的 `agy-powertools-mods-native-models/` 放在目标 Lab 的 `gemini/config/plugins/` 下，与 `agy-powertools/` 平级。也可在源码目录运行：

```powershell
node scripts/install.mjs --plugins-dir "$env:APPDATA\AGY Lab\gemini\config\plugins"
```

安装器不会覆盖已有目录，不修改全局配置；通过 Customizations 启用。按照 Lab fork 的 `docs/NATIVE_COMPANIONS.md` 配置宿主桥接。然后在 Lab 托盘选择 **伴生模型连接…**。保存模型后重启目标 Lab；原生选择器和 Orchestrator 使用该目录。

旧 0.1.x 数据可通过 Lab 桥接配置的 `dataDir` 指向原插件数据目录继续使用；不要重新编号连接。原地址和加密 Key 的格式保持兼容。

## 独立更新

关闭目标 Lab，备份并替换本插件目录，重新启动。Powertools 的更新只替换它自己的目录；本插件文件不会被覆盖。API v1 的破坏性修改必须升级主版本，不能静默改变语义。

该源码可在独立仓库发布，也可由 Lab fork 的 `companions/` 目录单独构建 ZIP；插件没有编译进 Lab 的 ASAR。更新此插件或 Powertools 不需要重打 Lab 宿主。

## 开发与验证

```sh
npm test
npm run build
```

`native-provider.json` 是接口声明，`plugin.json` 是宿主插件元数据。运行包只包含本插件代码和 MIT 来源引擎，不包含测试、真实凭据、Powertools 或 Electron。

## 数据、权限与卸载

API Key 在 Windows 使用 DPAPI 加密，其他平台可用环境变量。本插件只调用配置的服务；请求携带对话和工具结果，不转发 Google 身份头。工具执行仍由宿主审批和执行。管理窗口使用隔离 preload/调用方校验；Sidecar 使用宿主 SDK 鉴权。无 TLS MITM、无账号切换、无自动允许工具。

插件 API 返回的模型列表不含地址和密钥；服务设置中可编辑地址，已保存 Key 不回显。停用后模型生成应失败关闭，需重启刷新模型目录。卸载请在 Customizations 操作，持久数据可单独保留。

MIT，来源见 `THIRD_PARTY_NOTICES.md`。
