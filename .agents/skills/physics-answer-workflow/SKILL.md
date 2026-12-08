---
name: physics-answer-workflow
description: 课堂物理试卷参考答案生成、严格校验与三件套交付总工作流。无论使用自动化脚本还是代理直答生成初中物理答案，必须激活本技能并强制通过 deliver-answer 门禁与三件套归档规则。
---

# 物理试卷参考答案交付工作流（v2 内核入口）

## 强制原则（不可绕过）

1. **禁止整卷盲敲自由 Markdown 直接交付**：优先按单题结构构建 `AnswerIR`（`tools/answer-kernel/schema.mjs`），分离 `scratchpad`（推理与读图笔记）与交付答案字段，通过 `tools/answer-kernel/render-ir-to-md.mjs` 确定性生成 Markdown。
2. **禁止跳过必经交付咽喉**：无论工作流运行还是代理直答，产出 `.md` 后**必须**通过以下两条命令验收零错误后方可交付：
   - `node tools/latex-renderer/validate-answer-markdown.mjs <answer.md> --strict-lint`
   - `npm --prefix tools/latex-renderer run deliver -- <answer.md> <answer.pdf> --subject-pack junior-physics-answer --profile classroom --keep-review`
   - `node tools/latex-renderer/export-answer-docx.mjs --markdown <answer.md>`
3. **计算题必须过结构化算术与量纲校验**：使用 `tools/answer-kernel/physics-calc-verifier.mjs` 核验所有数值换算与量纲守恒。
4. **交付目录洁净边界**：
   - `正式交付/<卷名>/` **只放三件套**：`.md`、`.pdf`、`.docx`。
   - `.delivery-manifest.json`、`.snapshot.json`、`.review/` 与比对报告**必须**移入 `交付过程归档/<卷名>-过程材料/`。
5. **禁止往 103 KB 旧散文规范追加条文**：发现新错题或新排版问题，按 `docs/strategy/spec-v2-migration-map.md` 固化到 Lint 规则、IR 渲染器或对应微型 Skill。

## 按题型按需加载的微型技能

- 计算题与公式口径：`physics-calculation`
- 电表/刻度尺/停表读数：`physics-meter-reading`
- 滑轮/杠杆/摩擦力/位移：`physics-mechanics-pulley`
- 故障电路与实验探究：`physics-circuit-experiment`
- 国标中英文正斜体与符号：`physics-symbol-typography`
