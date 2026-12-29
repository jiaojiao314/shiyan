# 拾研 · 可运行本地版

把获准的网页、文档和转发线索变成可检索的阅读档案。支持原件和配图留存、待补和回执、版本化批注与议题证据。

当前 `main` 包含从实际部署迁出的阅读端、入库、离线采集、备份及调度代码。`v0.1.0` 保留早期标准库复现示例，可从旧标签或运行 `python3 code/walkthrough.py` 查看。

## 已经克隆过

在现有副本先看状态。若有本地修改，先自行提交到工作分支或备份，再更新 `main`。以下步骤假定原仓库地址正确，且本地 `main` 没有分叉。

```sh
git status --short --branch
git remote -v
git switch main
git pull --ff-only origin main
# 使用 nvm 时，先运行 nvm install && nvm use
node -v
./shiyan setup
```

## 首次安装

运行环境是 macOS、Python 3.11（含 venv 与 pip）和浏览器。项目正式支持 **Node 22 LTS**（`>=22.22.0 <23`）。[.nvmrc](.nvmrc) 和 [.node-version](.node-version) 都固定为独立发行版 **22.22.3**，发布验证使用这个版本。使用 nvm 时，进入仓库后运行 `nvm install && nvm use`。阅读服务和企微 CLI 需使用同一个 Node 可执行文件。

`./shiyan setup` 和 `npm --prefix reader test` 在安装依赖或解码之前检查 Node 版本。遇到 Node 24、26 或其他不符合要求的版本，命令会显示当前版本和切换方法并退出。切换后用 `node -v` 确认输出为 `v22.22.3`，再重试。

依赖安装需要访问 npm 和 PyPI。可在执行 setup 时用 `PYTHON` 指定解释器绝对路径。导入依赖 macOS 的 `sandbox-exec`。运行 `npm --prefix reader test` 可检查实际解码与入库，完整步骤见[隔离回归说明](tests/README.md)。

```sh
git clone https://github.com/jiaojiao314/shiyan.git
cd shiyan
./shiyan setup
mkdir -p "$HOME/.local/share"
export SHIYAN_HOME="$HOME/.local/share/shiyan-library"
./shiyan init
./shiyan start
```

打开 [http://127.0.0.1:8787/](http://127.0.0.1:8787/)。如端口已用，运行 `PORT=8790 ./shiyan start` 并打开终端显示的地址。换终端时重新设置 `SHIYAN_HOME`。已有此版本数据库时运行 `./shiyan migrate` 后再启动，先停写备份。库位于源码目录外。保存退出用 Ctrl+C。

## 从样例到实际使用

1. 打开首页的「收件箱」，把 [examples/starter.md](examples/starter.md) 从文件选择器导入。看到处理完成，打开条目，在搜索中查「排水时间」并跳到正文。
2. 导入自己的 Markdown、TXT、带文本层的 PDF，或从有权访问的原页面保存包含配图的完整离线 HTML。打开详情检查正文、图片和原件下载。网页卡片缺原件时使用该条目的「指定补件」。
3. 选中正文保存批注，并挂到新建或已有议题。再从议题打开证据，查看它对应的原版本与选段。
4. 若需要离线分析，拿详情页路径的版本 ID 执行 `./shiyan editorial --revision VERSION_ID`。规则引擎给出带选段编号的分析草稿。

[完整使用指南](GUIDE.md)包含三种导入方式、企微通知接线、补查与补件、模型扩展、回执恢复、备份及恢复。按本机配置可以只用浏览器和文件导入，每台机器的企微、快捷指令、Orca 地址及自动化身份须自行配置。

## 贡献与更新

在独立分支迭代。用自己编写的合成材料复现，记录验证范围和升级注意事项，再更新 [变更记录](CHANGELOG.md)。个人数据、配置、真实收件记录和私有备份留在源码目录之外。公开许可证待定。
