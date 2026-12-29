# 拾研安装、接入与使用

## 1. 先选运行方式

只整理个人文件时，安装后打开本机阅读端即可。收到外部通知后自动收件时，再接入企微、快捷指令和自己的 Orca 收件任务。离线编辑规则可本机运行。模型调用由你配置并按来源授权开启。

| 组件 | 作用 | 可替换边界 |
| --- | --- | --- |
| reader | SQLite、原件库、索引、阅读、选段批注和议题 | 通过受控 JSONL 接收与查询当前态 |
| capture | 原件校验和离线 HTML、Markdown、TXT、PDF 解码 | 可替换能输出同样 manifest、blocks 及媒体的本机转换器 |
| ops | 启动边界、库检查、备份恢复、通知和定时准入 | 可把 Orca 适配层替换为同类受控任务运行器 |
| 企微和快捷指令 | 通知及授权来源、在本机写入标记 | 可换 macOS 自动化或其他获准来源 |
| 浏览器与分析 | 捕获完整正文、图像，分析绑定证据 | 使用能正常导出离线 HTML 的工具。规则引擎或经授权的模型适配器 |

阅读端只监听本机回环。适合一人本机使用。共享或跨机器接入需要另行设计身份和授权，不能把这个入口直接暴露到网络。完整源材料和媒体存在数据根下。依赖通过包管理器安装。

## 2. 从零创建资料库

按 [README](README.md) 的首次安装或已有克隆路线操作。macOS 解码依赖系统的 `sandbox-exec`，浏览器可自选。为 `SHIYAN_HOME` 选择真实绝对路径，使用不存在的目录或独占的空目录。已有库用 `migrate` 更新表和索引。其他项目的库先按原工具导出、核实原件授权，再逐批导入本地版。

```text
仓库/
  shiyan        安装、启动和操作入口
  reader/       SQLite、HTTP、搜索与界面
  capture/      HTML、文本、PDF 解码
  ops/          本地运行和调度
  config/       按需复制的配置模板
数据根/
  reader/       reader.sqlite、media、运行时、投递队列和备份
  signal/       来信标记及本地调度账
  signal.local.json  自己的任务配置（可选）
```

用 `./shiyan doctor` 检查库、外键和媒体引用。启动后访问终端显示的地址。可用浏览器刷新首页、收件箱和详情，检查空库及示例导入是否正常。

## 3. 从本机文件导入

- **浏览器上传**。在收件箱选择 `examples/starter.md`，看状态从排队到完成。换成获准的真实文档，检查详情及原件。
- **私有目录投递**。阅读端启动后，拷贝单个文件到 `$SHIYAN_HOME/reader/Drop-in/`。大型文件先在同盘私有目录备好，再移入，避免处理中读到半文件。以收件箱中逐条回执为准。
- **JSONL 收件**。适合已有来源信息或预览卡片的协作者。清单每行一条 JSON，文件权限 0600、父目录 0700，附件用清单同目录的相对路径。运行 `./shiyan receive /绝对路径/intake.jsonl`。需核对每行，混批时整体退出非零不代表全部失败。

公众号或网页应保存含图片的离线 HTML。真实来源链接最好在保存标记、canonical 或源页元信息里保留，写入来源字段时可以进行匹配。Markdown 内的外部图片链接可能只生成部分内容，建议改用获准的完整离线 HTML。带文本层的 PDF 可查看图文和文字定位，扫描图的 OCR 需另配。本版没有交付自动音视频转写环境。

### JSONL 在线索到原件间如何变化

先生成初收事件号。每次全新操作一号，重试时用原号、原 JSONL、原附件字节。下方两个示例事件号只用于说明，真实操作可用 `python3 -c 'import uuid;print(uuid.uuid4().hex)'` 生成后私存。

```json
{"event_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","kind":"article","status":"pending","title":"屋顶花园","source_key":"url:https://example.invalid/garden","source_url":"https://example.invalid/garden","source_label":"转发预览","forwarded_at":null,"message":"待取原文","reason":"仅有卡片"}
```

实读正文和全部配图后，私存原件、原清单、SHA-256 和来源。用初收号查当前态。

```sh
printf '%s\n' aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa | ./shiyan lookup
```

用返回的 `revision` 替换下面 `previous` 的占位符。附件放在清单同目录。也可直接打开待补详情，用「指定补件」上传。

```json
{"event_id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","op":"supplement","target":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","previous":"这里填刚查到的64位版本号","attachment":"garden.html"}
```

| 回执 | 后续操作 |
| --- | --- |
| `accepted` 且 `complete/full` | 核对详情页正文、配图和原件；该条从待补消项 |
| `accepted` 且 `pending/partial` | 已留存部分原件，继续在原条补齐 |
| `duplicate` | 对应旧操作的历史版本；用初收号的 `lookup` 检查当前版本 |
| `stale` 或 `target_conflict` | 停写，核对当前版本或来源再决定 |
| 无回执或状态不明 | 先查原号和本机任务状态。有原操作及原附件并核清时才原样续接 |

### 抖音收藏与综合研判（可选）

**升级后须重启阅读服务。** 详情模板和日报监听在服务启动时加载。先确认新版已部署，结束正在进行的入库，再按原有方式重启拾研阅读端。浏览器刷新无法更新旧进程。

运行 setup、init 后，抖音入口使用当前 SHIYAN_HOME，未设置时仅抖音命令默认使用 ~/.local/share/shiyan-library。采集需本机 ego-browser 的抖音登录会话、ffmpeg、ffprobe，转写需 macOS Swift 与已安装的本机中文语音模型。首次完整快照建立基线，不能反推历史收藏时间。用户画像放在私有数据根下的 douyin/profile.md。

- `./shiyan douyin record` 采集完整快照。`./shiyan douyin snapshot 新文件` 只导出。`./shiyan douyin report YYYY-MM-DD` 对比本机快照，列出实际观测区间和三类新增。
- `./shiyan douyin media 作品ID 空目录 [--kind 图文]` 读取授权媒体。`./shiyan douyin analyze 视频路径 另一空目录` 生成本机全文转写、抽帧 OCR、画面拼图和状态。
- 清理前执行 `./shiyan douyin retain 媒体目录 [分析目录]`。视频为同一作品保留候选文稿和时间范围，优先选取覆盖充分的平台 AI 文稿、平台字幕，再看本机语音和画面文字，图文和原生长文保留正文、原图与逐图 OCR。执行 `./shiyan douyin context 作品ID 版本` 复核原文，由本机 Codex 日报任务结合工作画像按[精读流程](ops/douyin/WORKFLOW.md)生成概要及精读。
- `./shiyan douyin publish 草稿.json` 核对当日作品分组、证据说明、结论与行动。写入单篇笔记和一篇带原文入口的综合稿。跨日复盘用 from、date 两个日期及覆盖区间内所有精读作品 ID 的 works 数组，保留通用综合字段，不重复传各作品。仅收录有完整精读的作品。不会将视频原件上传或存入阅读库。
- `./shiyan douyin` 补收已完成的单篇精读。新目录为数据根下的 douyin/collections 和 douyin/briefs，保留旧版 douyin.local.json 作为无原生目录时的兼容入口。首次创建日报目录会自动开始监听，从旧配置切换到原生目录时重启阅读端。日报生成和综合稿入库不要求阅读端常开。
- 单篇按 ID 去重，同一作品的原文、画像或实际精读稿变化时为新日报保存独立修订，旧综合稿仍引用原修订。原文、概要页签支持方向键、Home 和 End，历史未留原文的默认显示原精读。综合稿按日期或区间去重。不会因取消收藏而删除历史笔记。已有稿发生冲突时保留原版。备份时另保存数据根下的 douyin 目录，阅读库的 backup 不包含这些快照与原始笔记。

## 4. 接收企微通知与定时补查

只有自有机器、已授权的群和任务才配置此节。本机原生方式是快捷指令追加标记，LaunchAgent 观察文件变化并同时安排日历补查，受控适配器领取待核批次后启动 Orca。你的同一收件工作只能有一个日历配置源。实际部署中也可沿用两轮 Orca 定时、午间一轮本机补查的拆法。本仓模板将三轮都交给 LaunchAgent。

1. 在 Orca 为自己的收件 Bot 建一个本地自动化，准备[提示词模板](config/agent-prompt.zh-CN.md)。取其完整 UUID。选择一个有效的手动可运行任务，并避免为它重复设置定时器。
2. 复制配置到数据根，填入本机 CLI 路径与 UUID，核对时区。默认每天 08:00、13:30、22:00 查漏，其中 13:30、22:00 在常规收件之后处理待补。LaunchAgent 按电脑当前时区计算日历，不同时区应调整主机和配置。首次登录较晚时，遇到错过时段要看标记和原账，必要时主动做一次获准的补查。
3. 用绝对路径把快捷指令的「运行 Shell 脚本」接到 `./shiyan signal append`。脚本内先导出正确的 `SHIYAN_HOME` 并设置 Python、Node 的 PATH。按自己的通知来源选择动作，写入数据根中的标记文件。文本标记没有文章标题、链接或群内容。
4. 在本机加载生成的 plist。预期文件变化触发一次短运行。空闲不会唤醒模型。下面命令只执行一次，已有同名任务时先核实归属。

```sh
cp config/signal.example.json "$SHIYAN_HOME/signal.local.json"
# 编辑该 JSON 中的 orca.cli、automation_id 和时区
mkdir -p "$HOME/Library/LaunchAgents"
./shiyan signal plist "$HOME/Library/LaunchAgents/local.example.shiyan-intake.plist"
plutil -lint "$HOME/Library/LaunchAgents/local.example.shiyan-intake.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.example.shiyan-intake.plist"
launchctl print "gui/$(id -u)/local.example.shiyan-intake"
./shiyan signal status
```

一次通知到达后，状态应先出现新批次，Orca 有本次运行。Bot 必须先领令牌再读群，核对完成后回报。收到后一条通知时仍只承诺原快照，后续再处理新边界。任务被锁屏阻断或读群不完整时回报 blocked。后续补查仍可处理文章单项待验证，不把它算成群未核。

如果运行入口超时、令牌留下且 Bot 没回报，先查看 Orca 在途状态，核查原号回执及页面。确认没有在途、保留未决后才执行 `./shiyan signal recover`，然后依实际积欠启动下一次本机核对。遇到历史截断时，保留旧账，回到最后可信位置重叠核群并核对去重，再另建可核对的新基线。停用这个部署实例可执行 `launchctl bootout "gui/$(id -u)/local.example.shiyan-intake"`。睡眠或未登录期间的通知以系统同步和定时补查为准。

### 补原件与分析

Bot 在补件轮先做新收件，然后查看「等待补件」。按初收号查当前状态。优先可信原链且可能完成的旧件。验证码、登录限制或缺链接时停该条，必要时请本人通过正常页面验证或提供合规保存的文件。完整补件时带版本和新操作号，核对原条当前态后收尾。

`./shiyan editorial --revision VERSION_ID` 从已补齐的可见版本抽取正文选段，再运行本地编辑规则。也支持 `./shiyan editorial INPUT.json`，输入定义见 `reader/v3_editorial_schema.json` 中的 `I`。如另接模型，使用 `runEditorialPipeline(input, {db, adapter})` 的适配接口，按步骤输入返回 JSON，不启用读者进程的对外网络。通过独立、受权限限制的调用端处理模型凭据和授权后的最少材料。模型输出作为草稿，由人对照来源与选段核实。

## 5. 读、搜、批注与回到证据

阅读页显示正文、图片、版本和原件下载。搜索既可找标题也可找正文，点结果跳至选段。选正文写私注，在议题页给同一问题收集支持、反例或背景。条目升级后，旧选段能回到旧版本；出现精确位置失配时，核对旧文再显式调整锚点。

## 6. 故障与恢复

| 现象 | 检查 |
| --- | --- |
| 页面打不开 | 确认终端还在运行、端口一致、SHIYAN_HOME 可读。用 doctor 查库与媒体。 |
| 任务未启动 | 看标记数量和 Orca 是否有在途。检查 LaunchAgent、CLI 路径、UUID、主机睡眠与通知权限。 |
| 已启动但没有入库 | 查每行回执、收件箱状态和原号。恢复缺失依赖后按原事件核账，先查再补。 |
| 源网页需验证或图未齐 | 留待补原因，等待能合法取得的原件并从原条指定补件。 |
| PDF 没有文本结果 | 核对是否扫描件。可先打开原件和页图，OCR 另行办理。 |

暂停收件及写入，Ctrl+C 停本机服务，再备份。备份命令创建 SQLite 一致快照和媒体副本，剔除临时队列与访问令牌。信号账、待处理清单、快捷指令和本机配置依权限另行私存。

```sh
backup_path=$(./shiyan backup)
# 选一个此前不存在的目标目录
SHIYAN_HOME="$HOME/.local/share/shiyan-restored" ./shiyan restore "$backup_path"
SHIYAN_HOME="$HOME/.local/share/shiyan-restored" ./shiyan doctor
SHIYAN_HOME="$HOME/.local/share/shiyan-restored" PORT=8790 ./shiyan start
```

在恢复实例核当前条目、原件、配图和版本，核完才决定是否切换。备份内容含本人私注及原始资料，应按原资料敏感度保存。

## 7. 与实际部署的边界

核心阅读、搜索、批注议题、版本入库和离线转换来自运行实现，路径、权限和安装已独立化。共享版默认只在本机使用，包含可配置的实际 Orca 派发适配器。旧生产库迁移守卫、旧机器配置、私有内容、专属平台凭据和专用音视频/OCR 环境未纳入。 `v0.1.0` 的离线指南与小样例保留为历史材料。
