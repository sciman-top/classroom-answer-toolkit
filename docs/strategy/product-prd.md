# Product PRD

## Problem statement

教师需要把一份试卷快速转换成内容完整、公式正确、适合课堂展示和打印的参考答案。AI 可以生成候选，但真实 2024/2025 回归已经证明：整卷盲答和题目级高清视觉审计仍可能在滑轮、仪表、刻度与多小问覆盖上出错，因此产品必须把候选生成、视觉审计、权威参考复核、排版交付和教师验收分开表达。

## Goals

- 从任意明确路径读取 Source Exam（支持 PDF 与 DOCX 双轨输入），不要求迁移或入库。
- 生成并保留 Blind Candidate Markdown。
- 默认执行只依据原卷的 Visual Audit，并保留审计输入与摘要。
- 可选读取权威参考答案（PDF 或 DOCX），执行 Reference Review，输出完整校正 Markdown 和可审计差异；对作图题支持从参考答案无损提取原图并受控插入 PDF/DOCX。
- 校验题号覆盖、答案格式、LaTeX、单位、原生 OMML 公式与排版规则。
- 生成四件套正式交付物：`答案.md`、`答案.pdf`、`答案.docx`（原生 OMML + 无损答图）、可选 `讲评课件.pptx`（16:9 / 20-24pt / 底部板书留白 / 原生 OMML / 点击出答案），以及 review 页图、交付专属 snapshot、Delivery Manifest 1.1 和 Workflow Run Receipt。
- 明确报告 candidate、visual-audited、reference-reviewed、rendered 与 teacher-accepted 边界。

## Non-goals

- 不建设题库、知识图谱、标签库、试卷归档系统或通用视觉诊断平台。
- 不要求模型输出 `ProblemEvidenceBundle`、`TrackResult`、`DecisionRecord` 或其他内部证据对象。
- 不为 synthetic fixture 维护优化飞轮、审批队列或复杂信任聚合对象。
- 不把 provider HTTP 200、Visual Audit 完成、validator 通过或 PDF 渲染成功解释为答案正确。
- 不把 Reference-reviewed Delivery 自动解释为 Teacher Accepted。
- 不让 WPF 复制 Node 工具链业务逻辑；WPF 只提供本地文件入口、状态展示和产物打开能力。

## User-visible workflow

1. 教师选择 Source Exam PDF，并可选选择权威参考答案 PDF。
2. 系统把原卷渲染为有序页面图。
3. 系统使用当前 Subject Pack 生成 Blind Candidate。
4. 系统默认生成题目级高清重叠视窗并执行 Visual Audit；证据不足时保留候选并标示未决，不得用占位文本覆盖完整答案。
5. 如提供权威参考答案，系统执行 Reference Review，保留 Blind Candidate，并生成完整校正 Markdown 和差异报告。
6. 系统运行 validator、renderer、review 和 manifest 验证。
7. 系统持久化各 AI 阶段 summary 和整次 workflow receipt；失败阶段与保留诊断目录必须可定位，跳过阶段不得伪装为完成。
8. 教师查看或打印 Reference-reviewed Delivery；未进行参考复核时，交付必须明确需要人工复核。

## Acceptance criteria

- 初中物理运行规范使用当前已声明版本，运行摘要可证明 prompt 路径、版本和 SHA-256。
- 生成结果是完整 Markdown 正文，不含代码围栏、内部 JSON、证据对象或过程说明。
- renderer 在中文路径上稳定生成 Markdown、PDF、review 和 manifest。
- 固定 eval 覆盖选择题行、公式、仪表读数、图号绑定、必要推导和多图排版。
- 有参考答案时，差异可追踪到题号；未决差异不得静默放行。
- Visual Audit 必须记录 requested/provider detail、输入图数量和 hash，但这些字段不构成语义验收。
- 新生成的 Delivery Manifest 必须把实际输入 Markdown、最终 PDF、交付 snapshot 和同目录 `<PDF基名>.review/` 包内文件集合绑定到 SHA-256；任一文件缺失或篡改必须 fail closed，`.pdf-review/` 调试缓存不得成为归档依赖。
- workflow receipt 必须绑定 Source Exam、可选 Reference PDF、prompt、各阶段 summary/产物和阶段终态；参考差异必须以实际送入 Reference Review 的候选为基线。
- WPF publish smoke 必须在开发仓之外运行并绑定 commit、EXE 与 publish tree；当前 repository-coupled 形态不得产出或宣称自包含 MSIX。
- 可重复的本地安装、修复、卸载与便携启动验收由 loopback 隔离回放形成 `classroom-toolkit-ordinary-user-package-acceptance` 回执；该状态只证明工程操作合同，不得推导 publisher identity、普通用户体验、真实 provider 质量或 Teacher Accepted。
- Teacher Accepted 只能来自教师对指定交付物的实际验收，不由 repo gate 或 manifest 自动推导。

## Current evidence boundary

- 2025 广州中考：Blind Candidate 存在实质错误；Reference Review 后完成正确排版交付；三档复跑交付已于 2026-08-26 完成首次教师验收（accepted，锚点见 docs/change-evidence/20260826-teacher-acceptance-2025-guangzhou.md）。
- 2024 广州中考：题目级 4x 左右重叠视窗和 findings/merge 已接入；Q16-Q18 无参考答案回归仍失败；Reference Review 后交付正确。
- 2015-2017 源卷已入库并有修复链，但尚未形成与 2024/2025 同级的 checked-in 回归基线（M5 进行中）。
- 2026 两份冻结 PDF（源卷与解析版）处于"待授权输入"状态，不是 baseline。
- 当前主要瓶颈是真实题目/部件定位、结构化读数和真实错题基准，不是继续扩写 100 KB 级提示词。

## Decisions 2026-08-25 / 2026-08-30 / 2026-08-31

- **2026-08-31 用户明确授权普通用户安装版和绿色便携版实施，解除 WPF runtime bundle 的实现冻结。** 两种普通用户交付复用同一版本化 runtime bundle：安装版采用 per-user Inno Setup EXE，提供开始菜单、覆盖安装、更新和卸载；绿色版为解压即用 ZIP，不写注册表。二者必须内置 self-contained WPF、锁定 Node runtime、生产工具与依赖、prompts、snapshots 和健康状态所需资产，不要求 Git、PowerShell、.NET SDK 或系统 Node.js。`developer/operator preview` 保留为独立维护者交付，不得代替普通用户版本（该 preview 通道已于 2026-10-10 退场，此保留句不再有效）。当时公开 stable 发布还要求 Authenticode 身份；该签名条件由 2026-10-13 决策更新 supersede，代表性非开发者验收仍然必需。
- **2026-10-13 决策更新：** MIT 发布不要求代码签名，公开 stable 可使用无签名的安装包和应用，GitHub 候选工作流不依赖签名证书 secrets。清单明确记录 `NotSigned` 与空 publisher identity；安装器和应用内更新仍校验获准的 GitHub HTTPS 来源、字节数与 SHA-256，清单声明签名 thumbprint 时才校验 Authenticode。更新后的应用可从已签名旧 runtime 迁移到无签名新版并移除旧 publisher pin；已发布的旧版应用仍要求 Authenticode，首次迁移须手动下载并运行安装包。稳定发布继续要求 SBOM、GitHub build provenance 和代表性非开发者对同一包哈希的实测记录。无签名下载在 Windows 上可能显示“未知发布者”或 SmartScreen 警告；配置 Authenticode 可作为可选发布者身份与下载体验增强。
- **2026-11-27 用户明确授权：解锁 `BASELINE-2026-101` 并立项四件套交付（DOCX/PDF 无损答图 + 16:9 原生 OMML `讲评课件.pptx`）。** 以 `习题/2026广州中考.docx` 与 `习题/2026广州中考（解析版）.docx` 为真实样本，触发真实 AI 跑卷建立 2026 长期回归基线，同时落地 DOCX/PDF 受控无损答图双端插入、DOCX 原生拆题与 `exam-answer-ir.json` 中间层、以及 16:9 原生 OMML 讲评课件 PPTX 生成与校验。
- **Teacher Acceptance 保持产品未闭合项，不由工程门禁代替。** `2025广州中考-original-三档复跑` 是已有真实验收记录绑定的独立交付，已可称 Teacher Accepted；`eval/real-paper` 中的 2024/2025 baseline 仍分别保持 `teacherAccepted: false`，不得把前者外推给 baseline 或未来重跑。其余交付在真实验收记录存在前，最高状态只能是 reference-reviewed 或相应机器验证状态。最小真实验收协议：指定教师与试卷；记录查看版本及 manifest/hash；记录接受、拒绝或修改意见；结果写回对应 workflow receipt 或独立 acceptance record；只有记录存在且绑定产物哈希才可进入 teacher-accepted。
- **M4/VISION-101 维持 blocked。** authority、provider 稳定性与预算任一缺失即保持 blocked；代码准备度、mock 测试与本地门禁不能替代缺失的外部授权或运行预算。

## Success measures

- 参考复核后的未决差异数可追踪且不被静默丢弃。
- 2024/2025 固定错题分别报告 Blind Candidate、Visual Audit 和 Reference Review 结果。
- Focused/Core/Full 验证能按影响范围提供可解释反馈，不要求每次局部修改运行三科全量 PDF eval。
