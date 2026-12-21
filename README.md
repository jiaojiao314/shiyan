# 拾研复现项目

拾研把转发来的资料收成可以追溯、查找和继续讨论的阅读档案。这里保留一份中文部署指南、可执行的离线核心示例和平台接入模板。

## 三分钟开始

使用 Python 3.9+，无需安装第三方包。解压 ZIP 后进入项目根目录，运行以下命令。

```sh
python3 code/walkthrough.py
```

预期看到“通过”，打开生成的 `demo-state/index.html` 查看原件、正文及配图。每次用新的演示目录，例如 `python3 code/walkthrough.py demo-state-second`。详见 [中文复现指南](guide.html)。

## 用 Git 继续迭代

```sh
git clone --branch main ./shiyan-v0.1.0.bundle shiyan
cd shiyan
git switch --detach v0.1.0
python3 code/walkthrough.py
```

继续开发时从该标签建分支，例如 `git switch -c docs/my-notes v0.1.0`。私有 GitHub 仓库的克隆权限按仓库授权办理。

## 现网与示例

- 现网在 macOS 上接企微、快捷指令、系统监听、Orca 和本地拾研读写端，经历过固定时间补查、五分钟预检和通知即触发几次演进。
- 离线示例用命令模拟通知和派发，使用新 SQLite 文件、虚构文章和手绘合成配图。可演示并发领取、补件版本、去重回执、正文搜索、批注和议题回溯。SQLite 表及 Python CLI 是为分享重新写的示例。
- `config/` 是接入模板，部署人员需要填写本机路径，实现受控派发适配器，并选择自己的合规采集方式。这些模板不由离线演示加载。

## 贡献和发版

改动集中在共享仓。提交前用合成样例验证，更新指南及 [变更记录](CHANGELOG.md)，审查新增文件和 Git 差异。保留失败原因、验证范围和替换条件，见 [经验记录](LESSONS.md)。用同一标签导出 ZIP 与 Git bundle。报告缺陷时提供匿名的最小重现。

授权及公开许可证待定。分享权限由项目所有者决定。
