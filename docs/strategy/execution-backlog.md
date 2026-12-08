# Active Execution Backlog

当前主线任务为 `KERNEL-REFACTOR-201`（2026-12-08 用户明确授权连续推进生成内核重构与资产分层）。此前三个在途任务（`WPF-RUNTIME-101`、`FOUR-PIECE-DELIVERY-101`、`BASELINE-2026-101`）已按授权**挂起（paused，不删除）**，待生成内核重构闭合后再决定是否重启。`.env`、用户原卷和未列入切片的正式交付不得被改动。

## TASK KERNEL-REFACTOR-201 — 生成内核重构与规范资产分层

- status: in_progress（2026-12-08 用户明确授权）
- goal: 保留现有 PDF/DOCX/PPTX 交付外圈，彻底重构生成内核：在必经交付咽喉 `tools/latex-renderer/` 落盘确定性 Lint 硬门禁与全量归档命中报告；建立极简 `AnswerIR` + 确定性 AST 归一化与 MD 编译器 + 结构化物理计算/单位复算引擎 + 单题校验修复闭环（`tools/answer-kernel/`）；拆解 103 KB 散文规范为映射表与开放标准微型 Agent Skills（`.agents/skills/`）及离线回归记分卡。
- forbidden_write_set: 不重写 C# WPF 与分发打包链，不切 Typst 引入第二套数学后端，不扩写 103 KB 散文规范，不在验收前改动已定稿的 `正式交付/广州物理中考参考答案/`。
- truth_boundary: 离线单测、归档命中报告与合成/真题离线闭环证明确定性内核合同；真实在线盲答语义正确率仍需后续经可用网关实测并由教师验收。

## TASK VISION-101 — 有限部件级视觉定位

- status: blocked
- goal: 针对真实错题建立有限、可验证的部件定位和结构化读数。
- unlock_conditions: 视觉读数 eval 基线 verified（原 EVAL-101，任务定义已按政策只留 Git 历史）；真实部件标注 authority 可用；provider endpoint 稳定；四类对象和预算获批。
- forbidden_write_set: 通用 OCR/layout 平台、synthetic 证据链、审批队列、信任聚合系统。
- truth_boundary: 局部读数正确不自动提升整卷 trusted 或 teacher accepted。
- stop_conditions: 任一 unlock 条件缺失即保持 blocked；2026-08-02 audit 仍缺 authority、provider 稳定性和预算。

## TASK WPF-RUNTIME-101 — WPF runtime bundle 实施

- status: paused（2026-12-08 挂起，优先重构生成内核；不删除）
- goal: 实施面向普通 Windows 用户的安装版和绿色便携版，两者复用同一自包含 runtime bundle。
- current_slice: runtime root 解析、包内 Node、Inno Setup、portable ZIP、安装程序更新、版本化交付目录与本地验收。
- forbidden_write_set: 不扩建教师工作流 UI，不把 preview ZIP 改名冒充安装版，不弱化普通用户验收门。
- truth_boundary: repository-coupled publish/smoke、unsigned package hashes/SBOM/provenance、可选签名身份、GitHub stable 发布和代表性非开发者验收分别留证，不得互相外推。
- stop_conditions: 本地工程门失败则修复；stable 发布仍须先完成同一候选包的代表性非开发者验收。

## TASK FOUR-PIECE-DELIVERY-101 — 无损答图双端插入与 16:9 原生 OMML 讲评课件 PPTX

- status: paused（2026-12-08 挂起，优先重构生成内核；不删除）
- goal: 打通 DOCX/PDF 受控无损答图双端插入，建立 DOCX 原卷拆题与 `exam-answer-ir.json` 中间层，产出 16:9 / 20-24pt / 底部板书留白 / 原生 OMML `<a14:m>` / 点击出答案的 `讲评课件.pptx` 及自动化校验门禁。
- current_slice: Slice 1（DOCX/PDF 无损答图与防孤行） -> Slice 2（DOCX 拆题 IR + 16:9 原生 OMML PPTX + Verifier） -> Slice 3（2026 广州中考实战四件套验收）。
- truth_boundary: 机器校验（OMML 计数 1:1、布局零重叠、底部留白、转图抽检）证明工程合同，不自动替代教师实机课堂验收。

## TASK BASELINE-2026-101 — 2026 回归基线

- status: paused（2026-12-08 挂起，优先重构生成内核；不删除）
- goal: 基于 `习题/2026广州中考.docx` 与 `习题/2026广州中考（解析版）.docx` 触发真实 AI 跑卷，建立与 2024/2025 同级的 checked-in 回归基线 `eval/real-paper/baselines/guangzhou-physics-2026.json`，并产出 2026 广州中考四件套交付物。
- truth_boundary: 严格区分 blind、visualAudit、referenceReview 与 teacherAccepted 状态，全部输入与产物绑定 SHA-256。
