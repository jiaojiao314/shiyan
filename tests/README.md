# 隔离回归与复现记录

本次验证在 2026-12-29 的 MacBook Pro M4 上进行，使用 macOS 27.4 arm64。基线为 `origin/dev-ssy` 的 `c609b59`。本轮仅在隔离分支 `jiaojiao314/shiyan-sandbox-exec` 工作，未推送，未操作正式库或账号。

## PR 自动检查

[CI](../.github/workflows/ci.yml) 在 `pull_request` 事件上运行。可在 PR 的 Checks 中查看 `macOS regression`。它使用 macOS 15、Node 22.22.3 和 Python 3.11，核对版本文件、探测系统沙箱，再执行下方的 setup、pip check、两种 Node 测试入口和 Python 历史记录测试。沙箱或依赖不可用时检查直接失败。若探针通过但转换失败，请查看 npm 测试开头的 Markdown 或 HTML 解码错误。

浏览器与企微联调、Swift 音视频和备份恢复仍需单独验证。

## 如何重跑

从仓库根目录运行。唯一正式支持的运行时为独立发行版 Node 22 LTS（`>=22.22.0 <23`），发布验证使用 `.nvmrc` 固定的 22.22.3。两个 npm 包及锁文件均声明同一范围。使用 nvm 时先执行 `nvm install`、`nvm use`。另需 Python 3.11 和支持沙箱及 Swift 的 macOS。运行 setup 需要下载依赖。

```sh
cmp .nvmrc .node-version || exit 1
test "$(node -v)" = "v$(cat .nvmrc)" || exit 1
/usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)(deny file-write*)' /usr/bin/true
xcrun --find swift
xcrun swift --version
./shiyan setup
capture/.venv/bin/python -IB -m pip check
npm --prefix reader test
node --test
capture/.venv/bin/python -IB -m unittest discover -s ops/douyin -v
capture/.venv/bin/python -IB tests/test_swift_media.py -v
```

Swift 测试用系统 Tingting 语音和带 libx264 的 ffmpeg 生成临时音视频，需要本机已安装 zh_CN 语音转写模型。它同时核对音视频状态、指纹、帧表、OCR 错误数、转写片段与拒绝覆盖行为。仅凭命令返回零无法判断各轨道是否成功。

浏览器测试使用独立 Python 环境。下列命令将 Chromium 安装到该环境内。全量验证包含 `--wecom`，它会检查[企微 CLI](../ops/wecom/WORKFLOW.md) 和阅读服务共用同一 Node 22 可执行文件，并验证 PATH 中的其他程序无法替代它。省略该参数可单独验证阅读、搜索与状态。

```sh
python3.11 -m venv tests/.venv
export PLAYWRIGHT_BROWSERS_PATH="$PWD/tests/.venv/browsers"
tests/.venv/bin/python -m pip install playwright==1.66.1
tests/.venv/bin/playwright install chromium
tests/.venv/bin/python tests/reader_browser.py --wecom
```

每次浏览器测试创建临时库，由系统分配回环端口。浏览器开启 Chromium 沙箱，页面路由只放行此服务。企微流程只在临时库内生成合成分享和深读笔记，使用正式 CLI 的校验与释放逻辑，不连接企微客户端。测试完成关闭进程并清理临时库。

## 版本预检与兼容复测

`./shiyan setup` 在执行 npm ci 前检查版本。`npm --prefix reader test` 会调用 `./reader/run test`，依次检查 Node 版本、沙箱中的 Markdown 与 HTML 转换，再运行测试。根目录直接执行 `node --test` 会绕过启动脚本，单独通过这一项不足以完成发布验证。

- **拒绝检查**。在隔离副本中临时将 Homebrew Node 26.12.1 放在 PATH 首位，确认 `node -v` 后分别运行上述安装、npm 测试和 reader 直接入口。实测三者都退出 1，未进入安装、转换或测试。Node 22.17.0 和 24.14.1 的 npm 测试入口也被拒绝。
- **兼容复测**。保留 Node 22 安装的依赖，仅用独立 Node 24.14.1 从仓库根目录执行 `node --test`，39/39 通过。此项不覆盖 Node 24 安装或企微 CLI，也不计入正式验收。

Node 26.12.1 的预检输出如下。

```text
检测到 v26.12.1。需要 Node 22 LTS（>=22.22.0 <23）。请在仓库根目录按 .nvmrc 切换版本（nvm install && nvm use）。
```

## 复现与归因

- 原始 `npm --prefix reader test` 因缺少可执行的 `reader/run` 提前退出。补上测试入口后，模拟仅装 Node 依赖而无 `capture/.venv` 的环境，36 项中 20 通过、16 失败。抖音的原文、独立导入、综合稿、跨天覆盖、历史回链共 5 项失败。企微复审 9 个子项失败，另计复审父项和单群收件各 1 项。部分子测试在父项提前失败时未执行，因此总数会变化。
- 在同一工作树运行完整 setup 后，原有 37 项全部通过。缺少转换环境足以重现这组失败，未取得先前机器逐条日志，无法判定两次故障原因完全一致。保留原有业务期望，增加失败后补件、旧附件冲突、同号新版本以及日报不同日期分类的断言。
- 另从仓库根目录运行 `node --test` 时，企微复审加载模板报 `ENOENT src/pages/[...page].astro`。模板现按模块位置读取，和 npm 入口的当前目录无关。该文件参与企微版本指纹，服务和 CLI 需来自同一版本。
- 在 `854f843` 时，README 已指定 Node 22 LTS，企微 CLI 另有独立 Node 24 的硬编码要求。两个包当时未声明 engines，仓库未跟踪 CI 版本矩阵，锁文件没有要求 Node 26 的依赖。统一版本后，安装与企微 CLI 均校验 Node 22 LTS。
- 此前 Homebrew Node 26.12.1 的 11 项企微测试失败，系统沙箱拒绝读取其外部依赖 `/opt/homebrew/opt/llhttp/lib/libllhttp.9.4.dylib`。此限制只在该构建上验证过。保留沙箱策略，现由版本预检提前拒绝该运行时。

## Node 22 发布验证结果

代码版本 `cc8ac47`，Node 22.22.3、npm 10.9.8、Python 3.11.15。完整 setup 和 pip check 成功，以下检查均使用合成样本。

| 检查 | 结果 |
| --- | --- |
| sandbox-exec、xcrun | 禁网禁写探针返回 0，Xcode Swift 6.4.4 可用 |
| npm 全量 | 沙箱转换成功，39/39，零跳过，含版本声明和入口预检两项新增测试 |
| 根目录 Node | 同一套测试由根目录自动发现，39/39，零跳过 |
| Python 历史记录 | 9/9 通过 |
| Playwright 1.66.1，Chromium 161.0.8219.4 | 样例上传、打开阅读、已读重载、搜索直达高亮、恢复未读通过 |
| 企微 CLI 与阅读端 | 两端均使用 v22.22.3，错误 PATH 被拒绝。收件、去重、深读、关窗、释放与原文回链通过 |
| Swift AV | 8.24 秒合成片，6 帧、1 张帧表、无丢帧或 OCR 错误、中文转写 1 段，重复输出被拒绝 |
| 临时库备份恢复 | 导入 starter.md，迁移、备份、恢复到新库后 doctor 均正常，1 篇文章、1 个媒体文件，导出的 Markdown 逐字节一致 |

验证范围仅含这台 MacBook Pro 的隔离环境。未在协调端 Mac mini 执行命令，未验证真实账号采集或生产部署。若某个执行环境禁止启动 `sandbox-exec`，该环境无法验收导入流程，不能将受阻项目记为当地通过。若用它部署，仍需单独解决该环境限制。

## 逐项回滚点

每行的前一版本可用于对照，回退多个提交时按从新到旧的顺序在隔离分支使用 `git revert`。

| 修改 | 提交 | 前一版本 |
| --- | --- | --- |
| npm 测试入口 | `26aa97c` | `c609b59` |
| 沙箱转换检查 | `057d94d` | `26aa97c` |
| 数据库断言 | `b1dc81a` | `057d94d` |
| 日报分类断言 | `4a4a3e4` | `b1dc81a` |
| Chromium 与企微回归 | `c970591` | `4a4a3e4` |
| Swift AV 回归 | `cef6f82` | `c970591` |
| Astro 模板路径 | `52679d6` | `cef6f82` |
| 首轮验证记录 | `854f843` | `52679d6` |
| Node 22 版本声明、安装检查 | `622c8b6` | `854f843` |
| 企微共用运行时及回归 | `df3e27d` | `622c8b6` |
| 首轮 Node 22 验证说明 | `0eed9fa` | `df3e27d` |
| 版本文件、统一预检与回归 | `cc8ac47` | `0eed9fa` |

浏览器回归会在 `tests/reader_browser.py` 内创建权限为 0700 的临时 HOME 和 SHIYAN_HOME，目录由测试结束时自动清理。测试夹具来自仓库内 `tests/fixtures/`，不依赖历史机器路径或已有个人资料。
