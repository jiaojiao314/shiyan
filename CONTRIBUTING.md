# 贡献指南

感谢参与拾研。贡献前请先阅读 [README](README.md) 的安装与运行说明、[变更记录](CHANGELOG.md) 以及 [隔离回归说明](tests/README.md)。贡献代码时使用合成材料，个人数据、真实收件记录、凭据、运行时目录和备份都放在源码目录之外。

## 分支命名

每项工作从最新的 `main` 创建独立分支。分支名使用小写英文和短横线，前缀表达工作类型，例如：

- `feature/<scope>` 用于新增能力
- `fix/<scope>` 用于修复缺陷
- `docs/<scope>` 用于文档和示例
- `test/<scope>` 用于测试
- `chore/<scope>` 用于依赖、构建或维护

`<scope>` 简短描述主题即可，例如 `docs/contributing-guide`。不要在 `main` 上直接提交，也不要把多个无关主题放在同一分支。

```sh
git switch main
git pull --ff-only origin main
git switch -c docs/<scope>
```

## 一个主题一个 PR

一个 PR 只解决一个可说明、可验证的主题。把功能、重构、格式化和无关修复拆成不同 PR。PR 标题应准确描述结果，正文说明背景、改动范围、验证命令、兼容性影响和需要特别复核的风险。涉及用户可见行为时同步更新 `README.md`、`GUIDE.md` 或 `CHANGELOG.md`，避免在贡献指南中重复产品使用说明。

提交 PR 前确认 diff 只包含本主题的文件，敏感文件、生成物、`SHIYAN_HOME` 内容和本机配置不会进入提交。PR 目标分支为 `main`，CI 通过且审阅意见处理完毕后再合并。不要在自己的 PR 中合并 `main`，需要同步时按下方步骤操作。

## 提交规范

提交信息使用 Conventional Commits 风格，格式为 `type(scope): summary`。`scope` 可省略，`summary` 使用简短、明确的动词短语。常用类型包括 `feat`、`fix`、`docs`、`test`、`refactor`、`build` 和 `chore`。一次提交保持一个逻辑步骤，正文可补充动机、迁移影响或验证结果。不要把临时调试输出、密钥、绝对路径或无关格式化混入提交。

示例：

```text
docs(contributing): add repository contribution workflow
fix(reader): preserve source URL during import
```

## 同步 `main`

开始工作前以及准备提交 PR 前都检查远程状态。若 `main` 有新提交，在自己的分支上用快进方式更新本地 `main`，再将它合并到工作分支并重新运行检查：

```sh
git fetch origin
git switch main
git pull --ff-only origin main
git switch <your-branch>
git merge --ff-only main
```

若无法快进，停止并先处理分支历史或请维护者协助。解决冲突后检查每个冲突文件的语义和测试，不要用整文件覆盖的方式掩盖冲突。同步提交应与主题提交分开，PR 描述中说明同步基线。

## CI 与本地验证

GitHub Actions 在 `pull_request` 上运行 `macOS regression`。工作流使用 macOS 15、Node 22.22.3 和 Python 3.11，并检查 `.nvmrc` 与 `.node-version`、`sandbox-exec`、ffmpeg、依赖安装和 pip 依赖一致性。随后它在隔离的 `SHIYAN_HOME` 中运行沙箱转换和阅读端测试、根目录 Node 测试、抖音历史 Python 测试以及 Swift 语音能力回退测试。请在 PR 的 Checks 中确认完整工作流成功，不要把被跳过的检查当作通过。

本地至少按项目环境完成以下检查：

```sh
cmp .nvmrc .node-version
test "$(node -v)" = "v$(cat .nvmrc)"
./shiyan setup
capture/.venv/bin/python -IB -m pip check
npm --prefix reader test
node --test ops/douyin/douyin-browser.test.mjs
capture/.venv/bin/python -IB -m unittest discover -s ops/douyin -v
capture/.venv/bin/python -IB tests/test_swift_media.py -v
```

需要浏览器或企微联调时，按 [tests/README.md](tests/README.md) 的隔离步骤运行。测试应使用临时库和合成样本，不连接真实账号或正式数据。

## 数据库变更

数据库结构、索引或数据语义变更必须同时提供可重复的迁移路径和回归测试。迁移应支持从当前支持的旧库升级，保持原件、媒体、批注、议题和版本关系可核验，并在失败时安全停止，不静默丢弃数据。新增字段优先采用兼容默认值，破坏性删除或重命名需在 PR 中写明过渡和回滚方案。

在本地先停止写入并备份，再在复制的库上运行迁移和 `doctor`，验证新旧数据、导出内容和服务启动。迁移代码、Schema 断言和文档要同一 PR 提交。不要提交 SQLite 文件或备份目录。正式库操作前保留可读的备份路径和迁移日志，确认恢复演练成功后再切换。

## 发布与回滚

发布前从干净的 `main` 工作树开始，确认 Node 22.22.3、CI、变更记录和必要的升级说明均已验证。维护者按项目现有版本标记方式创建版本，并在发布说明中列出用户可见变化、数据库迁移要求、已知限制和验证范围。发布包不应包含个人数据、凭据、`SHIYAN_HOME` 或临时产物。

出现回归时先停止写入和相关调度，保存日志与当前备份，判断是代码回归还是数据迁移问题。代码回滚优先在隔离分支使用 `git revert`，按从新到旧的顺序逐项回退，再运行同一套 CI 和数据检查。数据库迁移不能靠简单回退代码恢复时，使用迁移提供的逆向步骤或从迁移前备份恢复到新的隔离库，核对条目、原件、媒体和导出结果后再决定是否切换。回滚过程和最终版本写入变更记录，避免直接重写共享分支历史。

## 合并后清理

合并确认后删除远程工作分支和不再需要的本地分支，保留已合并提交可追溯。清理本地依赖、临时库、测试浏览器、日志和备份副本前，先确认正式备份已按资料敏感度保存。检查工作树无未提交改动，并让 `main` 重新快进到远程状态：

```sh
git switch main
git pull --ff-only origin main
git branch -d <your-branch>
git fetch --prune origin
```

不要删除仍被其他 PR、发布或回滚流程引用的分支和备份。若 PR 未合并或需要继续修订，保留分支并在其上继续工作。
