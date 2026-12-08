# Final Implementation Baseline

## Canonical workflow

```text
SourceExam (PDF / DOCX)
  -> DOCX dual-track: native XML/media parser + PDF conversion
  -> ordered page images
  -> Blind Candidate Markdown
  -> Visual Audit
  -> optional Reference Review + lossless graphic extraction
  -> exam-answer-ir.json (optional for PPTX)
  -> validator
  -> 四件套交付：答案.md / 答案.pdf / 答案.docx (OMML + 无损答图) / 讲评课件.pptx (16:9 + OMML)
  -> review images + delivery-specific Snapshot + Delivery Manifest 1.1
  -> Workflow Run Receipt
  -> optional Teacher Acceptance
```

本项目直接在宿主 AI 中运行（通过 `.agents/skills/physics-*/SKILL.md` 与 `tools/answer-kernel/` 生成极简 `AnswerIR v2.0` 并编译为严格合标 Markdown），不再维护自建 `tools/ai-gateway` 云端网关；校验、排版、DOCX/PPTX 导出、review 和 manifest 由 `tools/latex-renderer/` 承担。

## Truth surfaces

- 产品和执行真值：`docs/strategy/` 中 Strategy Index 列出的 Current truth。
- 提示词人类真源：`prompts/specs/platform|commons|subjects/`。
- 汇编真值：`prompts/specs/assemblies/`。
- 生成提示词：`prompts/specs/compiled/`，禁止手改；运行时经各 subject-pack manifest 的 `sourceOfTruth.humanSpec` 解析。
- 规则真源：`prompts/platform-core/` 与 `prompts/<subject-pack>/rules|profiles/`。
- 编译缓存快照：`.snapshot-cache/`；它可被后续编译替换，不能直接充当长期交付证据。
- 真实交付：用户指定输出目录；每个 PDF 同目录保留交付专属 snapshot 和 `<PDF基名>.review/`，manifest 1.1 以自身目录为相对路径锚点，绑定输入 Markdown、PDF、snapshot 和包内 review 文件集合的字节数与 SHA-256；`.pdf-review/` 仅是可选调试缓存。
- 工作流执行证据：各 AI 阶段独立 `*.summary.json`，最终 `<原卷名>.workflow-run.json` 记录输入 hash、阶段终态、当前产物及失败诊断目录。

## Retained modules

- `tools/spec-assembler`
- `tools/rule-compiler`
- `tools/answer-kernel`
- `tools/latex-renderer`
- renderer 内的 Tesseract.js OCR，仅作为明确请求时的辅助能力
- App 单项目的最小 WPF 桌面壳层，Domain/Infra 已并入 App

## Frozen and removal targets

以下能力不属于当前产品主链：synthetic 视觉观察/诊断/语义投影链、visual-evidence 聚合信任链、sample flywheel、review queue、synthetic answer generator、image-generation provider lane、Typst migration contract 和实验 answer-graphics CLI。

- 不得新增对这些模块的 schema、WPF 控件、gate 或 roadmap 承诺。
- frozen 工具、专属 schema 和 fixture 已从 active tree 删除，WPF DTO 与空项目也已独立清理（两个切片的任务定义已按政策只留 Git 历史）。
- Git 历史和 change-evidence 承担追溯；不把旧代码、临时渲染产物、`.answer-graphics/` 或根目录旧提示词复制到 active tree。

## Invariants

- active 生产 spec 不得要求模型生成已冻结的内部证据对象。
- 最终模型输出必须是完整答案 Markdown，不输出内部检查表、JSON 或分析过程。
- Blind Candidate、Visual Audit、Reference-reviewed Delivery 和 Teacher Accepted 是不同状态。
- prompt 版本正确不等于答案正确；AI 请求成功不等于题号覆盖或读图正确；PDF 成功不等于语义正确。
- Reference Review 完成后才可称 Reference-reviewed Delivery；只有教师实际验收后才可称 Teacher Accepted。
- WPF 不复制 Node 业务逻辑，不因缺少历史 review/trust 对象而扩建领域模型。
- WPF 的 deliver 成功必须核对 manifest 的 input/output、subject-pack、profile 和本次生成时间；不能接受另一份 Markdown 或旧回执留下的产物。
- 分发通道只有 stable 四类（安装版、绿色便携版、源码包、私用迁移包）；developer/operator preview 已于 2026-10-10 退场。普通用户安装版和绿色版使用带 `runtime-manifest.json` 的版本化 runtime bundle，不依赖 Git 仓库标记。当前不采用 MSIX。
- 可重复的本地安装、修复、卸载与便携启动验收由 loopback 隔离回放形成 `classroom-toolkit-ordinary-user-package-acceptance` 回执（`scripts/test-ordinary-user-package.ps1`）；该状态只证明工程操作合同，不得推导 publisher identity、线上发布、普通用户实机或 Teacher Accepted。
- 2026-08-31 裁决：普通用户安装版与绿色便携版已获明确实施授权并复用同一 runtime bundle；本地安装/修复/卸载/便携 smoke、可选 publisher identity、GitHub stable 发布和代表性普通用户验收仍是不同证据层。2026-10-13 决策更新：Authenticode 不再是 stable 发布条件；无签名发布仍须保留 SHA-256、SBOM、GitHub build provenance 和代表性非开发者验收。更新后的应用可在包哈希验证后从签名 publisher pin 转入 GitHub HTTPS 信任；已经发布的旧版应用仍要求 Authenticode，首次迁移须手动安装无签名包。缺少代表性验收时不得宣称 stable 已发布。
- 验证按变更面路由：C# 用 build+xUnit，gateway/renderer 用 focused Node 测试，subject spec/rules 用 Core；shared spec/schema、跨学科或 release 才用 Full。
- Full 的通用 renderer/layout 合同由主产品包运行一次；其他 subject-pack 必须保留独立 snapshot 和学科特异 sentinel，不复制同一输入与视觉基准。

## Compatibility and versioning

- 人类 spec 行为变化必须提升组合规范版本并重新汇编 generated artifacts。
- manifest、runtime config、compiled spec 和 acceptance checklist 的版本口径必须一致。
- delivery manifest `1.0` 保持读取兼容；新交付只写 `1.1`，并由运行 validator 强制 integrity 字段和实际文件哈希。
- 删除 frozen schema/tool 前先证明 active workflow、tests、package scripts 和 verifier 无消费者。
- 回滚只恢复本切片的 spec、工具、测试和文档，不覆盖用户原卷、`.env` 或真实交付目录。

## Milestones

1. `M0 truth-alignment`：PRD、基线、路线图、计划、backlog、spec 和 verifier 一致。
2. `M1 dead-surface-removal`（verified）：退出主链的工具、专属 schema/eval、死 DTO、未使用 diagnostics 和空项目已删除。
3. `M2 gate-tiering`（verified）：Focused/Core/Full 已分层、去重并解除 patch SDK 摩擦。
4. `M3 real-paper-regression`（verified）：2024/2025 真实错题已绑定 authority、输入/产物 hash 和独立阶段结果。
5. `M4 targeted-visual-grounding`：在真实标注和稳定 provider 前提下接入有限部件定位；保持 blocked。WPF runtime bundle 已由 2026-08-31 的独立用户授权立项，按 execution-backlog 中 WPF-RUNTIME-101 的边界执行。
6. `M5 historical-rollout`：按同一主链推进 2015-2023 真实回归。
