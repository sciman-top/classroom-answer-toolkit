# Answer Kernel v2 (`tools/answer-kernel`)

极简、确定性的课堂物理答案生成内核与资产沉淀库，直接复用于现有 `tools/latex-renderer/` 交付链（PDF/DOCX/PPTX）。

## 核心职责

- `schema.mjs`：极简 `AnswerIR v2.0` 结构校验与原卷小问槽位 1:1 覆盖检查；物理隔离 `scratchpad` 与交付字段。
- `physics-calc-verifier.mjs`：确定性初中物理算术与量纲向量 `[M,L,T,I,Θ]` 守恒复算引擎。
- `render-ir-to-md.mjs`：确定性 `AnswerIR -> Markdown` 编译器与 AST 符号归一化器（全角引号、摄氏度 `\,{}^\circ\mathrm{C}`、`\frac/\dfrac` 统一、中文下标 `\text{}`、5 题分组、不孤行）。
- `solve-and-repair.mjs`：单题隔离校验与有界局部修复循环（≤3 轮），绝不重写已通过题目；未决项显式转入 `needsHumanReview`。
- `compile-ir.mjs`：一键编译与严格校验 CLI。
- `probe-structured-output.mjs`：最小云端网关 Strict JSON Schema 探测工具（需显式 `--allow-cloud-egress`）。
- `scorecard.mjs`：离线扫描全部历史归档的回归记分卡。
- `golden-cases/`：L4 活体错题回归夹具目录（每踩一次新坑沉淀为一个 `.json` 夹具，自动纳入 `npm test`）。

## 常用命令

```powershell
# 运行内核单测与全量 golden-cases 回归
npm --prefix tools/answer-kernel test

# 输出全部归档的离线回归记分卡
npm --prefix tools/answer-kernel run scorecard

# 编译一份 AnswerIR 并生成严格合标 Markdown 与人工复核清单
node tools/answer-kernel/compile-ir.mjs <answer-ir.json> --out-md <answer.md> --review-out <queue.json>

# 经必经咽喉严格门禁交付 PDF
npm --prefix tools/latex-renderer run deliver -- <answer.md> <answer.pdf> --subject-pack junior-physics-answer --profile classroom --strict-lint

# （网关可用时）单次最小探测 Strict JSON Schema 支持度
node tools/answer-kernel/probe-structured-output.mjs --allow-cloud-egress
```
