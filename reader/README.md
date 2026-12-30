# 拾研 · 本机私人阅览

从私有文件 `reader/preview.url` 打开。点「收件箱」投放 SingleFile、PDF、MP4、MOV、M4A、Markdown 或文本，也可把已写完的文件移入 `reader/Drop-in/`。已有待补条目请打开它，点「为此条补原件」，上传或复制到该版专属文件夹。刷新查看结果。收件失败可重试，待核请从正确条目重新补件。

选中同段文字可划线、写私注或挂议题。手机点底部「目录与批注」。旧摘录、争议和历史依据见对应版本。旧解读和机转未经确认，只有本人在议题中确认保存才会写入判断。旧链接的查询串和片段可接在本机私有入口之后，包括 `?id=数字#read旧版本`、`?id=数字&edition=旧稿ID`、`all`、`?view=later`。

## 10 隔离验收

在 magazine 目录使用现有 Node 22.22、node:sqlite、项目内 Astro 6.4.8 和 parse5 8.1.1。无需安装。依赖本机 capture 的隔离测试包及其现有环境。不得将测试包放入真预览。测试在下面的专用根内另建临时库和随机端口，结束只移除本次临时库。

```sh
umask 077
export SHIYAN_HOME=/Users/macmini_ai-agent/shiyan-v2-85/reader/test
export SHIYAN_CONVERT=/Users/macmini_ai-agent/orca/workspaces/shiyan-intel/shiyan-v2-capture/capture/convert
mkdir -p "$SHIYAN_HOME"
./run test
```

十二组检查覆盖转发隔离、回执与迟到重放、唯一链和竞争、越权拒绝、私注与授权、迁移和权限失效、无号旧件补视频、网页与目录收件、失败及撤回、网页与文本分流、同路径不同来源、备份完整性。命令必须显式指定已存在的真实绝对目录，限制在本机 shiyan-v2-85 下。HOME、TMPDIR 和缓存均落在所选根的 reader/runtime 内。

## 私有交接

仅在独立根使用。真预览与切换由 ops 统一管理。只在本机账户内传递私有路径，禁止把材料或私有入口写入日志。目录 0700、文件 0600，拒绝软链接及多硬链接。转换器路径由 SHIYAN_CONVERT 指定。SHIYAN_GUARD 指向 ops 的绝对路径可执行文件，保留 SHIYAN_HOME，无参数，最长 5 秒。迁移导入需要它，含迁移数据的服务每个请求都复查，缺失、超时或非零整体 503，启动时不通过则停。纯隔离空库无需接旧库。

* `./run import "$SHIYAN_HOME/legacy.jsonl"` 导入 ops 已核投影。event_id 为 null，内部键取 legacy.id，保留原键、原链和未知值。legacy 的 history、evidence、editions、stories、drafts、annotations、marks、read、disputed 随版本入库。withdrawn 或 revoked 隐藏整条及关联资源。补件后从旧版回查历史依据，旧 AI 不移植。
* `PORT=0 ./run serve` 默认绑定 `127.0.0.1`，可通过 `SHIYAN_HOST` 指定监听地址（如生产 `SHIYAN_HOST=0.0.0.0`），并严格仅放行回环与私网来源 IP（`127.0.0.0/8`、`::1`、RFC1918、本地链路、IPv6 ULA），公网 IP 一律返回 403。页面与接口固定挂在根路径 `/`，不再生成随机长路径前缀；成功后原子写入 `reader/preview.url`（固定为 `http://127.0.0.1:${port}/`），重启地址永久不变。浏览器写操作需合法回环/私网/mDNS（`*.local`）Host 与同源 Origin、`X-Reader: local` 及指定内容类型。无自动外访。服务仅在运行期间监听投放目录，启动恢复队列。`./run scan` 扫描一次，`./run retry` 重新处理失败和待核文件。请使用各自唯一文件名并原子移入，不要边写边投。网页单件上限 8 GiB。SingleFile 去参数地址仅提示，撞上已有路径时待核，不能据此自动合并。
* `./run receive /绝对路径/清单.jsonl` 是 04 私有入口。仅交接已获独立许可的材料，收到原件不产生许可。UTF-8 JSONL v1 每个物理行一个对象。初收省略 op，必须含 event_id、source_key、title、source_label、forwarded_at、message、kind、status、reason。event_id 为 32 至 64 位小写十六进制持久别名。未知值用 null，转发时间为带时区 ISO 日期时间，保留原精度，留言逐字保留。kind 为 article、video、audio、pdf、text 或未知，status 为 pending 或 complete。可带已核 source_url、attachment 和 sha256。attachment 仅限清单目录内相对路径，complete 必带原件。按字节校验原件，partial 仅表示部分提取，asr 表示机转。待补卡不进入已收原件。
* 补件至少含 op=supplement、独立 event_id、target、previous、attachment，继承原转发上下文，可补不冲突的已核 source_key、source_url 或 source_label。更正含 op=correct、独立 event_id、target、previous 和全量初收字段，完整件重带附件。明确 null 清空可空字段，旧版可回查。target 始终指最初事件，previous 是当前已接受版本。target 为 null 时仅允许唯一可信完整原链，无唯一命中待核。定向补件和更正不新增转发。
* stdout 每行回执含 line（从 1 起）、status、revision、reason、business_status、grade。accepted 推进，duplicate 返回原操作当时的版本。重放先核载荷和附件摘要，再比较前版，不回退。review 和 rejected 均返回 null 版本，不能作为前版，存在此类行时退出非零。各行独立提交，其他行继续。同号变载荷、冲突或过期前版拒绝。原件按 SHA-256 存储。SQLite 事务切换当前版和搜索文本，页面从同一快照按需渲染。转换失败不切版，尚未引用的文件不对外提供。
* `./run lookup < 私有事件号文件` 仅本机账户只读核对。每行一个原始事件别名，stdout 逐行含 line、status（pending、complete、unknown）、revision、grade。回执遗失优先原样重投核对原操作版本，lookup 返回当前业务状态。
* `./run export` 导出私有 Markdown。`./run backup` 在 reader 下生成包含 SQLite 和媒体的私有副本，完成 WAL checkpoint 后原子写入 `.shiyan-archive` 封存标记，再清空授权、入口密钥和投放队列。失败的备份不会留下可恢复的封存目录。暂停写入后执行。迁移恢复仍需 ops 核对许可和投影。未加密，请勿放入同步目录。Bot 默认无授权，仅显式 `./run grant ISSUE SINCE UNTIL EXPIRES` 后可带 Bearer 令牌按 issue、as_of 查询 /v1/search、/v1/get_evidence、/v1/get_judgment。时间使用 UTC 毫秒 ISO 格式。仅提供明确挂入议题的选段及本人判断，不提供留言、私注或全文。`./run revoke ISSUE` 撤销。

### 网页补件与业务状态

article 只收转换器验过的 SingleFile HTML，必须生成可读快照。TXT、MD、Markdown 作为独立 text 材料进入，不能补掉网页。显式原链与 SingleFile 地址冲突时拒绝，去参数的地址不能用作匹配凭证。公众号同路径文章还会核对原件里已有的身份参数。其他带查询参数的链接采用严格比对，参数不同需要人工核实。拒绝时原版本不变，可换正确文件重试。

04 输入 complete 指有原件交接。回执 status 描述操作，business_status 描述**该次操作对应的版本**。grade=partial 的文件已经留存，可以打开，提取不全仍为 pending，只在收件箱待补区出现，允许再补。完整网页 grade=full 才消项。音视频 grade=asr 表示机转未校。review 与 rejected 的 revision、business_status、grade 均为 null。

同一张卡先补缺图件再补完整网页，迟到重投缺图操作仍得到 duplicate、缺图版原 revision、pending 和 partial。**04 以 lookup 原始事件号得到的当前状态为准**，不可把旧操作回执覆盖到后续版本。`./run test` 使用已授权的隔离网页，核对原件 9 图与人为移除全部插图的副本，并以仅改 SingleFile 来源注释的测试副本验证同路径不同文章拒绝。独立演练须显式传 SHIYAN_CONVERT。

### 04 公众号卡片

有原链的 wecom-mp 待补网页只写 reason，message 为 null。操作记录和卡片预览仅留私有账。04 的私有批次经 inbox04.py submit 进入接收器。已有原件按原号查回执，禁止盲重投。对原 message 为空的公众号待补件，supplement 可额外给出 article_summary（12 至 4096 字符）。只在原件转换为完整可读网页后写入精读摘要。对已有留言或旧预览不覆盖，需先独立复核；老格式仍可重放。重复操作、过期版本和同路径冲突继续按原规则处理。
