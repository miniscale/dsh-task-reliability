# 维护分支说明

这是 `miniscale/dsh-task-reliability` 的兼容维护分支，不代表原作者或 DSH 官方发布。
上游作者、MIT 许可证与插件专属历史保留；不包含 monorepo 其他插件。

## 来源与版本

- 原仓库：<https://github.com/baosfeng/my-dsh-plugins>，固定路径 `plugins/dsh-task-reliability`。
- 基线：npm `0.4.16` 发布提交 `2f3b2f9f7698748662104c8837d7329c83a086d7`。
- 拆分基点：`4ac51ee282514cffdfc0d861f9aa131d6746681f`，含 91 条插件相关提交。
- 根树：`f6ef1d1b1899cb5b090ef04d968b1ffd68f94d77`，与原发布插件子目录相同。
- 提取使用 `git subtree split --prefix=plugins/dsh-task-reliability --ignore-joins`。目录提取改变提交 SHA，不声称原始 SHA 未变；完整映射元数据见 [UPSTREAM.json](UPSTREAM.json)。
- 当前维护版本 `0.4.16-miniscale.1`；仅通过公开仓库固定完整提交分发，不覆盖原 npm 发布。

## 修复边界

npm `dsh-shared@0.2.0` 缺少上游入口静态导入的 `registerResidentRoute`。本分支用最小类型化本地实现替代该导入；其余任务处理不变。
路由仍由 `rootContext` 取得的根上下文持有；按根与 `kind:path` 在进程级弱引用表中去重。替换先撤旧注册和旧 effect，过期清理不得删除新路由。插件卸载不撤根路由，根卸载才清理，这是继承的常驻设计，不是“插件卸载即无路由”。
前缀 `/task-reliability/api`、显式 `anonymous` 声明及原 HTTP 信任围栏保持。匿名是宿主路由策略，并非跳过本插件的 Host、Origin、Fetch Metadata 或可选 token 检查。

## 可复现验证

要求 Node.js 24 和 `pnpm@11.28.5`。开发依赖精确锁定；测试只使用临时状态，不要求本机 profile。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm typecheck
pnpm build
pnpm test
pnpm test:routes
pnpm test:sync
pnpm smoke
git diff --exit-code HEAD --
```

保留上游覆盖率：全局行 70 / 分支 60 / 函数 65，核心模块行 88 / 分支 78 / 函数 85。新增兼容层也计入覆盖率；独立 Node 回归另测根生命周期、重载、替换、失败传播及围栏。
原兄弟目录的 `waitFor` 按 MIT 最小提取到 `test/helpers/wait.mjs`，版权归 bsfeng。不依赖整个 monorepo，也不借用已安装共享库。
产物提交到 Git；构建后必须无差异。打包 smoke 从真实归档导入运行入口并检查展示资源、全部 JS 语法和白名单。

## 安全上游同步

公开工作流可手动触发并每日检查上游 `main`。只同步固定子目录，每次 fetch 完整原始历史后，使用相同 `subtree split --ignore-joins` 算法产生候选；不 squash、不强推、不跳过冲突。
1. **只读验证 runner**：检出触发提交；安全合并候选；以冻结锁文件禁用安装脚本，运行类型、构建、上游覆盖率/行为测试、路由/同步回归及归档 smoke。构建和测试不得更改候选 HEAD、树或工作区。
2. **独立发布 runner**：仅在验证成功且有候选时运行。从触发基线重新 fetch/split/merge，核对原始上游提交、拆分提交和完整树完全一致；不安装依赖，不执行候选代码；仅此作业取得 contents:write，用非强制 push 推进 main。
3. **隔离通知 runner**：验证或发布失败时附运行链接创建/更新人工处理 issue；不检出候选，只有 issues:write。

以下控制路径上游一旦修改即停止：`.github`、`maintenance`、包与锁文件、工作区/注册表配置、覆盖率配置、测试 helper、Git 属性与子模块配置。自动合并后还会再次核对控制树。依赖、版本、门槛或同步控制更新必须人工审查，不能为自动化方便绕过。
无候选时不重复执行全量测试；独立 CI 对每次 push/PR 执行完整门禁。无候选同步成功不等于真实上游候选已通过发布链。
公开仓库并不保证 GitHub Actions 永远不受账单、额度或平台限制；以实际运行结果为准。

## 安装与回退

仅通过 DSH 插件管理器安装已通过公开 CI 的完整提交 `github:miniscale/dsh-task-reliability#<40位提交>`。不要手工改 profile、锁文件或已装 node_modules。
本包没有 install/prepare 生命周期脚本；如依赖安装被管理器列为待授权，必须单独确认。
切换来源前保留原安装信息、配置摘要和可用本地归档；失败时通过管理器恢复原固定来源。配置与任务状态不在公开仓库或归档内。
运行验收只读取状态 API，不创建、发送、取消或归档真实会话。

## 验证范围

本地已通过源码类型检查、可复现构建、289 项上游测试、38 个行为场景（209 步）和 17 项独立路由回归；覆盖率门槛未降低。
另外已通过 22 项同步离线回归与真实归档 smoke（29 个文件，运行入口从归档导入成功）；公开前检查 91 条历史、446 个历史 blob 及工作区文本，敏感内容规则未命中。公开 Actions 与运行安装结果以实际记录为准，文档不预先声称它们通过。
