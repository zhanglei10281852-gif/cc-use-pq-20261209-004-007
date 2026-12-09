# VisitWitness 上门陪伴凭证取证台

社区陪伴服务的质量核查员可以用本项目复核合成的上门到访记录。派出工作台、随行终端和见证端共同写入一次试验。即使终端各自报告了到访、确认和离开，发生时刻也可能已超出派出工作台给出的授权。报告保留判断依据、原始二进制日志、制品身份、每条证据的发生时间及接收顺序。

所有标识和时刻都来自项目内的合成台架。台架只运行项目自带的 ELF 程序。判读规则用于台架试验。

## 使用环境

Linux x86-64，Node.js 22.23.4，npm 10.9.9，GCC 12.2.0，GNU Binutils 2.40。项目采用 Node.js 内置库。下面三项可以在离线环境完成。

```sh
npm run build
npm test
npm run acceptance
```

构建时核对被测 ELF 的 GNU build ID 和取证符号。采集时临时编译制品，让工作台及其子进程向 FD 3 写出二进制记录。各进程结束后清理临时文件。案卷目录应位于支持硬链接的本机文件系统，不要通过外部程序同时改动已收录文件。

## 现场案卷

```sh
node bin/visit.js collect --cabinet work --id morning --situation routine
node bin/visit.js review --cabinet work --id morning
node bin/visit.js tape --cabinet work --id morning --visit 41
node bin/visit.js frame --cabinet work --id morning --number 2
```

工况包括正常到访（`routine`）、授权撤回（`revoked`）、未见确认（`unconfirmed`）、超时后到访（`late`）和两组到访交错（`parallel`）。`review` 复核案卷摘要并从原始记录重算。每组到访的结论分为 `confirmed`、`outside-authority`、`needs-evidence`。终端时间使用单轮合成时钟的毫秒刻度。授权从发放时刻起有效，到有效期届满、撤回、会合窗口届满或已结案的最早时刻失效，失效点本身不再有效。见证在到访后、离开前，最多晚于到访 150 毫秒。确认的接触时间至少为 60 毫秒。

## 部分证据核查

一个接收批次可能同时容纳两组到访，其中一段原生日志损坏或来源断号。整批作废会让另一场次本可确认的服务重跑；直接跳过坏帧又可能把已经撤销的到访算成完成。`salvage` 先按严格流程跑同一轮真实台架，再对已核验磁带的副本施加可复算的损坏，案卷同时保留损坏磁带与同轮完好磁带：

```sh
node bin/visit.js salvage --cabinet work --id batch-a --situation parallel
node bin/visit.js salvage --cabinet work --id batch-b --situation parallel --mode erase
node bin/visit.js salvage --cabinet work --id batch-c --situation parallel --mode gap --frame 8
node bin/visit.js review  --cabinet work --id batch-a
node bin/visit.js frame   --cabinet work --id batch-a --number 8
```

`--mode` 取 `corrupt`（默认，翻转一个字节，信封身份仍可读但 CRC 失败）、`erase`（整帧清零，身份不可恢复）或 `gap`（整帧移除，暴露来源断号）；`--frame` 缺省指向最高到访编号的最后一条终端记录。损坏描述符必须能从完好字节逐字节重现损坏磁带，否则案卷无法入柜。

宽容扫描器 `wire/salvage.js` 不再因单帧失败丢弃整批：仍可独立解码的帧照常入卷，坏帧、来源断号、尾帧不全、终止帧缺失、终止帧后余字节等逐条记入 `defects`。每条缺陷按能否归因划分范围：

- 损坏帧的信封身份内部自洽，且其到访/凭号与独立核验过的 `grant` 互相印证时，缺陷只作用于该场次（`scope: "visit"`，依据 `ticket-grant-corroboration` 或 `corroborated-identity`）。其余场次的授权、到访与见证判断不依赖任何缺失资料，严格结论原样保留。
- 身份无法恢复、凭号没有对应授权，或缺陷本身是来源断号/序号冲突时，缺失位置可能属于任意场次（`scope: "batch"`）。工作台来源的缺口还可能藏着一条 `revoke`，因此所有受影响场次一律降为 `needs-evidence`。

结论为 `needs-evidence` 的场次保留 `gaps`：原始缺口的物理帧、来源、归因依据，以及不能确认的资格项（`authority-window`、`contact-sequence`、`witness-sighting`），让核查员看见是哪项判断悬而未决，而不是看到一个笼统的失败。部分案卷的 `review.mode` 为 `partial-evidence`，策略标记为 `visit-witness/partial-1`；`frame` 对坏帧同时给出损坏字节与同轮完好参照字节，对完好帧仍执行原有的原始帧复查，`extract`、`tape`、`sources`、`timing` 同样可用。`qualify` 把部分案卷单列在 `partialEvidence`，不计入五类工况的台架覆盖。


`tape` 显示接收顺序与推定的发生顺序，`frame` 解释一帧所用的派出依据，`sources` 分别显示三个来源。用 `timing` 查接收先后与发生时钟的差异。该命令统计一条记录到达时，已经收到的记录中有几条的发生时刻更晚。同一时刻不构成一次顺序倒置。`extract` 按连续帧范围给出精确字节副本及原始位置，片段保留源证据引用；对部分案卷还会标出损坏帧并对照同轮完好字节。

`compare --cabinet DIR --a ID --b ID` 比较同制品及判读规则下的证据变化和结论。`reproduce` 重跑已登记的工况并比较，接收顺序不同可以得出相同的业务结果。`list` 支持按 ID 分页，损坏文件继续可见。`qualify` 以给定案卷的制品和判读版本查看五类工况的台架覆盖，重复的同工况同字节证据合并计数。扫库上限或坏档会使覆盖结论待定。

资料文件保存完整字节和摘要。CRC32 与 SHA-256 用于检测证据损坏，目录仅面向授权本地使用者。程序以 JSON 输出结果，成功取到试次证据后可正常返回待证或超授权结论。退出码 64 表示参数问题，66 表示没有该记录，73 表示同编号已提交，1 表示采集或复核失败。

## 原生字节协议

每帧 32 字节。开头是 ASCII `VLOG`，后接版本、事件类型、来源和保留位四个字节。其余为小端无符号整数，依次是来源内发送序号、到访编号、派出凭号、相对发生时刻、按事件类型解释的附属值、前 28 字节的 CRC32。来源区分派出工作台、现场终端和见证端。每个来源的发送序号从 1 开始，独立于记录的发生时钟。字节完全相同的同序号重送只算一次；同序号不同内容、断号、尾帧不全或终止帧后还有字节都会使采集失败。

| 事件 | 取证来源 | 附属值 |
|---|---|---|
| open | 工作台 | 预计结案上限 |
| grant | 工作台 | 授权有效期上限 |
| revoke | 工作台 | 0 |
| arrive | 终端 | 0 |
| verify | 见证端 | 0 |
| depart | 终端 | 0 |
| close | 工作台 | 0 |
| end | 工作台 | 本轮声明的到访数 |

