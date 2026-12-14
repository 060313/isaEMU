# isaEMU · ISA 模拟系统（v0.1 可运行版）

按 `isaEMU-软件设计规格说明书.docx`、`isaEMU-软件详细设计说明书.docx`、`isaEMU-用户界面设计说明书.docx` 三份设计文档落地的实现。分层、构件编号、方法签名、错误码、事件名与文档一致；凡文档未写明的交互，已在代码注释里标明取舍。

## 一、怎么跑

```
双击 start.bat            # 起控制器并打开 http://127.0.0.1:8787
```

或分开跑：

```
node model/server.js data      # 模型进程，只创建命名管道，不监听网络端口
node controller/server.js      # 控制器，HTTP + WebSocket，自动拉起模型
node tests/selftest.js         # 28 项内核与协议自测
```

要求 Node ≥ 22.5（用到内置 `node:sqlite`）。第一次启动会在 `data/` 下建库 `isaemu.db`。

## 二、与设计文档的对应

| 文档构件 | 实现位置 |
| --- | --- |
| EmuFacade 统一门面（只暴露 request / push） | `model/facade.js` |
| ExecEngine 执行引擎（start/step/reset/inject/onRetire） | `model/exec-engine.js` |
| ExecStateStore 现场存储（脏页、唯一提交点 commit） | `model/exec-state-store.js` |
| StateService（readState/readPage/diff/series/explain） | `model/state-service.js` |
| DebugControl + BreakpointTable（命中判定只此一处） | `model/debug-control.js` |
| TraceService / TraceStore / NormalizedTrace（append/slice/compare/firstDiff/mark） | `model/trace-service.js` |
| ISASpecManager + SpecLibrary（addInstruction/checkEncoding/submitSpec/commitSpec/build） | `model/isa-spec.js` |
| LoadOrchestrator、JobOrchestrator | `model/jobs.js` |
| Workspace（14 张表） | `model/workspace.js` |
| Assembler / Linker / DisasmAdapter / ISATranslator / HostCompiler / ImageLayout | `model/adapters.js` |
| 模型进程与帧服务 | `model/server.js` |
| A1 协议网关、A3 推送、O1~O5 编排、T1 模型客户端、T2 事件适配、T3 DTO 装配、S1 会话登记 | `controller/server.js` |
| 帧编解码（8 字节头 + JSON 体） | `core/frame.js` |
| 错误码三段编码 | `core/errors.js` |
| RV32I/M 编码表、译码、反汇编 | `core/rv32.js` |
| 内置汇编器（两遍扫描、伪指令） | `core/assembler.js` |
| P0~P6 七个页面 | `view/js/pages/*.js` |
| S1 视图状态、S2 命令客户端、S3 事件适配、S4 DTO 映射 | `view/js/store.js`、`view/js/api.js`、`main.js` |

进程与协议：控制器对外 HTTP + WebSocket（命令带回执与错误码，事件带 `eventSeq` 去重），对内用 Windows 命名管道 `\\.\pipe\isaemu-facade`（Linux 下为 `$TMPDIR/isaemu-facade.sock`）连模型，帧头为 `魔数 IE | 版本 | 类型 | 大端长度`，只有帧级故障才断连。

## 三、已实现

- **UC01 ISA 规范设计**：草稿与版本分离，`checkEncoding` 按文档 3.5（三）的位运算判冲突（不枚举 2³²），提交校验、锁定版本、已发布版本不可原地修改（3105）。
- **UC02 模拟器发布**：受理作业后按 翻译 C 源码 → 宿主编译 → 自检 → 轨迹交叉校验 四段推进，每段状态经事件回推；宿主编译缺失时停在编译阶段并给出 3301，界面据此标为不可用。
- **UC04 程序编写 / UC05 汇编链接 / UC06 反汇编**：输入后 200 ms 防抖校验、只标记不阻断；保存带修订号冲突检测（3203）；汇编器为内置实现（替代 GNU as，避免 GPL 传染），支持标签、伪指令、`.text/.data/.rodata/.bss`、`.word/.byte/.asciz/.space`；反汇编带符号回填，工具不可达时降级十六进制并返回 3303。
- **UC07 程序执行**：`run.start` 只返回受理标识，推进在模型侧按每 200 条分批进行，`state.changed` 带增量与序号；断点在指令之前停（pc 不推进），观察点在写之后停；未定义编码、访存越界分别以 3404 / 3405 结束且不留下半条退休。
- **UC08 执行现场检视 / UC10 信号可视化**：一份快照派生寄存器、反汇编、内存页、波形四类视图；翻页只重读那一页；序列按桶聚合，无变化返回 flat。
- **UC09 轨迹 / UC11 比对 / UC12 首错定位**：列式存储按退休序流式追加，超 200 万条按块丢弃并置 truncated；对齐用窗口 8 的单侧跳过（同址同指令只差数据 → 直接判真分歧，不掩盖），首错给出字段级差异与前后三条上下文；归因标注随报告保存，不改轨迹本体。
- **UC03 概念演示**：执行链复用，`state.changed` 带逐步讲解文本，退出即丢弃不落库。
- 数据：SQLite 14 张表，大对象（源文件、映像、轨迹、规范体）落 `data/` 下文件，库里存路径与摘要；保存工作区与保存报告走事务，轨迹写入刻意不走事务。

## 四、没做 / 降级的地方（照实说）

1. **语言与运行时**。设计要求模型与控制器用 C++17、视图用 Vue 3。本机没有 C++ 编译器（无 g++/cl），因此 v0.1 用 Node 22 + 原生 ES 模块实现，**分层、构件名、方法签名、错误码、帧格式都按文档保留**；模型层是独立进程、只经门面访问，替换成 C++ 时只改 `model/` 一处，控制器与视图不动 —— 这正是文档"可替换"目标所要求的边界。
2. **外部工具**。binutils / GCC / Verilator / Sail 均未安装，对应能力在入口处标为不可用；汇编、链接、反汇编用内置适配器实现，行为等价、无 GPL 依赖。发布流水线真实执行翻译与自检，编译阶段按能力表跳过。
3. **压缩指令（RVC）**。取指遇到低两位非 `11` 的编码按 3404 处理，只支持 32 位指令；文档的语义保证不受影响，但待集成 RVC 扩展后需补译码表。
4. **参考轨迹来源**。真实场景由 Verilator 导出，本版用"生成参照轨迹"在指定位置注入一处差异来演示比对与首错（界面上标注为 REF 仿真侧）。导入真实轨迹只需在 `facade.makeReference` 换成读文件。
5. **持久化粒度**。轨迹记录行默认驻留内存、导出时批量写库与文件；重启进程后旧轨迹需从导出文件重新导入。规范版本已做启动恢复。
6. **回归判据是"能跑完"**。`regress.run` 逐个汇编、装载、运行样例，`pass` 的含义是跑到 `HALTED`，**没有期望值/golden 断言**，也不比对 a0 或内存。要做成真正的回归，还需一层「用例 → 期望终态」的用例描述。
7. **类结构与文档不是一对一**。文档 45 个类，代码里显式 `class` 26 个：视图九页是模块对象（`pages/*.js` 导出 `{id, onEnter, render, actions}`）而非页面类，控制器 O1~O5 五个编排器合并为 `ProtocolGateway` 的一张分派表（`meta.orchestrator` 仍标 O1~O5 便于追溯），T2 事件适配与 DTO 映射并入 `controller/server.js`。命令面与错误码不受影响，但按类逐个点名核对会对不上。
8. **两张表只建表未使用**。`trace_event`（轨迹事件）与 `manual_cache`（手册缓存）按文档 DDL 建好，本版没有对应数据源：前者未记录断点命中/异常事件，后者没有手册抓取来源。`stats().counts` 里它们是 0。
9. **未做的工程项**。多用户与权限（`app_user`/`session` 只有本地单用户）、国际化（中文硬编码）、读屏全量朗读、打印/导出样式、2 倍以上高 DPI 实测、十万条轨迹的虚拟滚动（现在是服务端切片分页，单页上限两千行）、RVC。
10. **同机多实例**。管道名带数据目录指纹（`isaemu-facade-<sha1(dataDir) 前 8 位>`），两套实例各连各的模型，不会再串数据；旧版固定管道名时会静默共用第一个实例的模型。

## 五、命令清单（`POST /api/command`，体为 `{op, payload}`）

```
ping | workspace.stat | workspace.list
session.open
spec.openDraft | spec.addInsn | spec.delInsn | spec.submit | spec.commit | spec.list | spec.publish | spec.deleteVersion
file.list | file.get | file.save | file.check | file.delete
asm.build | asm.disasm
run.start | run.pause | run.step | run.reset | run.status
state.snapshot | state.page | state.series | state.explain
bp.list | bp.set | bp.remove | bp.clear
trace.list | trace.delete | trace.clear | trace.page | trace.compare | trace.firstDiff | trace.mark | trace.makeReference | trace.export
job.poll | job.cancel | job.list | report.list
publish.list | publish.delete | publish.reveal
regress.run
```

错误码按层/构件/原因三段：1xxx 视图、2xxx 控制器、3xxx 模型；文档点名的 2101（版本不匹配）、3101（编码冲突）、3203（保存冲突）、3303（工具降级）、3408（分歧记录失效）保持原值。

## 六、界面

七个页面按用例动线排列，不按构件排列：工作区（P0）→ 设计工作台（P1）→ 程序编辑（P2）→ 执行调试（P3）→ 状态检视（P4）→ 轨迹比对（P5）→ 回归结果（P6）。深链 `#/页面`，刷新回到同一位置；离开页面释放事件订阅。

外壳参照 VS Code 的信息架构，不做像素级复刻：

| 区域 | 内容 |
|---|---|
| 标题栏 35 | 菜单（文件/编辑/运行/视图/帮助）、命令中心、主题与布局按钮 |
| 活动栏 48 | 七个页面图标，选中项左侧 2px 主色条 |
| 侧栏 240 | 资源管理器四组：工作区源文件、规范版本、轨迹、能力表；组头可折叠 |
| 页签 35 | 打开过的页面各占一个页签，可关闭；面包屑给出「工作区 › 分区 › 页面」 |
| 编辑区 | 页面本体；面板一律无圆角、1px 发丝线分隔，像分屏的编辑器组 |
| 输出面板 | `Ctrl+J` 展开，逐条记录发出去的命令、返回耗时与事件（含错误码） |
| 状态栏 22 | 内核连接、工作区、问题计数、队列；右侧状态/seq/pc/编码/端口/时钟 |

快捷键：`Ctrl+Shift+P`（或 `F1`/`Ctrl+P`）命令中心，`Ctrl+B` 侧栏，`Ctrl+J` 输出面板，`Ctrl+S` 保存，`Ctrl+W` 关页签，`Ctrl+F5` 载入并运行。

两套配色随标题栏按钮切换并记住选择：**Dark+**（VS Code 默认深色）与 **Light+**。语义不变——蓝为主色，绿一致、琥珀待确认、红失败与首错、紫 REF 侧；寄存器与十六进制一律等宽右对齐。初版界面说明书里的 `#F4F7FB`/`#1B6EF3` 浅色规格保留在 Light+ 的取值上（主色改为 VS Code 的 `#005FB8` 以保证与灰阶的对比度）。

演示/截图可用查询参数（不写偏好）：`?theme=light` 浅色打开，`?ui=palette` 展开命令中心，`?ui=panel` 展开输出面板。

## 七、删除与清理

记录是会越攒越多的，界面上给了三处入口，删除都落到底（内存 + SQLite + 磁盘文件），不是只从列表里抹掉：

| 位置 | 操作 | 备注 |
|---|---|---|
| 侧栏「轨迹」行尾的 × | 删单条 | 删的若是当前 DUT/REF，自动解引用，比对结果一并作废 |
| 轨迹比对页「删除当前 / 清空全部」 | 删当前 / 全清 | 全清同时清空 `data\traces\*.json` 与库中 `trace_run`、`trace_record` |
| 侧栏「规范版本」行尾的 ×、设计工作台「已发布版本」表末列 | 删版本 | 连带删除 `data\specs\<id>.json` 与 `spec_version` 行；以该版本为基线的草稿会解锁 |

删除前都有二次确认，删完不可恢复。版本号改为「现有最大号 + 1」，删过中间版本后不会再撞号。

## 八、发布流水线怎么算成功

`spec.publish` 先返受理标识，作业在后台跑四个阶段：`translate`（生成 C 源码）→ `compile`（宿主编译）→ `selftest`（内置回归程序）→ `crosscheck`（REF/DUT 轨迹交叉校验）。

判成功的是「自检通过 且（交叉校验一致 或无参照轨迹可跳过）」。**宿主编译器缺失不算失败**：按能力表降级，产物标 `degraded`，作业仍为 `SUCCEEDED`，界面在结果行写明「编译阶段降级」。这样在没有 GCC/Clang 的机器上，发布链路仍然走得通、看得见。

宿主编译器可用时，编译阶段是**真的调 `cc -c`** 编出 `isa_dispatch.o`（只编译不链接，不需要启动代码）；不可用则跳过，源码产物照旧生成。

## 九、发布产物落在哪

发布不是「内存里算一遍就完了」。每次发布在 `data\build\<版本号>-<校验和前 8 位>\` 下留一套可查的产物，目录名在受理回执里就返回：

| 文件 | 内容 |
|---|---|
| `isa_dispatch.c` | 由规范翻译出的译码函数，`#include "isa_ops.h"` |
| `isa_ops.h` | 每条指令的执行函数声明 |
| `isa_table.json` | 机器可读的指令表（name/mask/value/opcode），下游按位模式判冲突 |
| `isa_dispatch.o` | 宿主编译器可用时的目标文件（缺失即降级） |
| `README.txt` | 这套产物是什么、怎么用 |
| `manifest.json` | 目录清单：四阶段结果、文件大小与 sha256、产物绝对路径 |

怎么找到它（三条路，任选）：

1. 作业成功行的下方直接写着产物目录，旁边两个按钮：**打开文件夹**（`publish.reveal`，Win 用 explorer，macOS 用 open，Linux 用 xdg-open）、**看源码**（浏览器打开 `/api/artifact`）。
2. 设计工作台底部的**发布产物**面板按时间倒序列出所有产物：目录、"打开文件夹 / 看源码 / 清单"三个入口、行尾 × 删整套。
3. `data\build\` 目录本身，或命令 `publish.list`。

产物不挂在内存里的作业记录上，所以**进程重启后照样列得出来**；只有 `publish.delete` 或界面上的 × 才会连目录一起删。`/api/artifact?id=<产物>&file=<文件名>` 只接受白名单字符，路径里带 `..` 直接 400。

## 十、演示动线（一分钟）

1. 首页点「载入示例并运行」→ 自动汇编、装载、运行求和程序，跳到执行调试页看到 a0=0x37（55）。
2. 执行调试页：单步两次，寄存器变化项标底色；点反汇编序号列设断点，再运行可见停下原因。
3. 状态检视页：寄存器 / 反汇编 / 内存 / 波形四类视图同源；翻页只看那一页。
4. 轨迹比对页：点「生成参照轨迹」在第 3 条注入一处差异 → 「比对」显示首个分歧 → 「首错定位」给出写回值 0x…1 与 0x…0 的字段级差异，可记录归因。
5. 设计工作台：新增一条只固定低 7 位的指令，写入时被 3101 拦下并列出与哪些条目冲突。
6. 锁版本后点「发布并自检」：流水线四阶段跑完，结果行给出产物目录，点「打开文件夹」直接落到 `data\build\v1-<校验和>\`，里面是 `isa_dispatch.c`、`isa_ops.h`、`isa_table.json`、`README.txt`、`manifest.json`。

## 十一、仓库里的其它材料

根目录是本版实现；`需求分析/` 是同一门课程的前期材料（需求规格说明书、用例图与顺序图，按成员分目录），与代码互不影响。运行期数据（`data/`）已在 `.gitignore` 里排除，克隆下来直接 `npm start` 即可生成。

## 十二、完整性自评（2026-12-14 复核）

按文档逐项核过一轮，结论分四层，不掩饰：

| 维度 | 文档要求 | 实际 | 判定 |
|---|---|---|---|
| 用例 | 12 个（UC01~UC12） | 12 个都有页面入口、命令链路与产物 | 覆盖，四处实现偏演示（见下） |
| 设计类 | 45 个 | 显式类 26 个 + 9 个页面模块 + 1 张分派表 | 功能等价、结构不一一对应 |
| 数据表 | 14 张 | 14 张建齐，12 张有读写，2 张预留 | 部分 |
| 外部工具 | binutils / GCC / Verilator / Sail | 本机均未安装，相关阶段按能力表降级 | 未覆盖，有降级出口 |
| 命令面 | — | 53 个命令实测调用 52 次：48 成功、1 次按预期被拒（3102 同名指令）、3 次失败中 2 次为审计脚本传错字段、1 次为故意喂错汇编（3202） | 主链路可用 |
| 自测 | — | `node tests/selftest.js` 30 项全过 | — |

四处「实现偏演示」指的是：UC02 的编译阶段在本机始终降级（无 cc）；UC11 的参照轨迹由 `makeReference` 注入差异生成，不是 Verilator 导出文件的导入；UC12 的首错定位建立在上述合成轨迹上；UC10 的波形是对轨迹分桶采样的结果，不是 RTL 信号转储。

本轮复核顺手修掉的四个真问题：同名指令写入不拦（现 3102 立即拒绝）、删条目后新 id 按长度回填会覆盖在用条目（改最大号 +1）、`trace.firstDiff` 缺参报成 3408（现 2005）、同机第二实例静默共用第一实例的模型与数据（管道名加数据目录指纹）。另加启动时清理 `image` 表孤儿行，`workspace.stat` 回报 `orphanImages`。
