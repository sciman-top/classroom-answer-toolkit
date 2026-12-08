# 初中物理 v8.23 规范四层拆解映射表（v2 生成内核迁移真源）

> **目的**：终止继续向 103 KB 单体散文规范（`prompts/specs/compiled/试卷参考答案交付规范-初中物理-完整版-v8.23.md`，1,916 行）追加补丁的做法，将全部有效规则按“确定性优先”原则拆解到 4 个可执行层级。

---

## 一、原文章节 → 四层归宿映射表

| 原文章节（完整版 v8.23） | 原文大致行号 | 归宿层 | 执行载体（具体路径） | 现状 |
| :--- | :--- | :--- | :--- | :--- |
| 平台总则 §1–4 / 目录与交付边界 | L1–L110 | **L2/流程** | `deliver-answer.mjs` + `.agents/skills/physics-answer-workflow/SKILL.md` | 已落盘 |
| §0.1 提示词自维护约束 / §19–20 执行口令 | L230–L260, L1860–L1916 | **退役删除** | 仅留 Git 历史；不再塞给模型 | 已冻结 |
| §4 静默执行流程（Pass-0 至 Pass-13） | L450–L640 | **拆入引擎** | `tools/answer-kernel/solve-and-repair.mjs`（显式 `scratchpad` + 单题校验修复循环取代静默 Pass） | 已落盘 |
| §5–8 公式白名单、效率、电功/电热、禁写公式 | L641–L960 | **L2 + L3** | L2 硬拦截：`tools/latex-renderer/lib/answer-lint-rules.mjs` (`physics.forbidden-derived-formula`) + `physics-calc-verifier.mjs`；L3 短技能：`.agents/skills/physics-calculation/SKILL.md` | 已落盘 |
| §10 综合力学易错题专项模板（含 L1110–1115 制表符损坏示例） | L1070–L1170 | **L3** | `.agents/skills/physics-mechanics-pulley/SKILL.md`（清理损坏示例） | 已落盘 |
| §11–12 计算题风格与常见压缩模板（含 L1256/1270/1277 跨行 `$...$` 矛盾模板） | L1171–L1310 | **L1 + L2** | L1：`tools/answer-kernel/render-ir-to-md.mjs`（计算步结构化单行渲染）；L2：`physics-calc-verifier.mjs` | 已落盘 |
| §13 疑点分级与读图证据链（仪表/刻度/跨图禁借） | L1311–L1420 | **L2 + L3** | L2：`lib/` 像素测量 + `needsHumanReview` 显式清单；L3：`.agents/skills/physics-meter-reading/SKILL.md` | 已落盘 |
| §14–15 Markdown 排版与题型格式（5 题分组、不孤行、行宽、得分句） | L1421–L1674 | **L1 + L2 + L3** | L1：`render-ir-to-md.mjs` 构造保证；L2：`validate-answer-markdown.mjs` + `structure.question-order`；L3：`physics-circuit-experiment/SKILL.md` | 已落盘 |
| §16 LaTeX 规则与常见符号（含英文下标斜体、摄氏度写法不一致） | L1675–L1769 | **L1 + L2 + L3** | L1：`render-ir-to-md.mjs` AST 归一化；L2：`math.split-frac-span` / `math.naked-subscript-outside-math` / `math.raw-cjk-in-math` / `typography.*`；L3：`.agents/skills/physics-symbol-typography/SKILL.md` | 已落盘 |
| §17–18 PDF 边界与 70 条静默自检清单 | L1770–L1859 | **L2 + L4** | `validate-answer-markdown.mjs --strict-lint` + `tools/answer-kernel/scorecard.mjs` 离线回归记分卡 | 已落盘 |
| `prompts/junior-physics-answer/config.json` 中 25+ 零消费者 `formatRules` | `config.json` L29–L83 | **待退役** | 逐步由 `answer-lint-rules.mjs` 与 `render-ir-to-md.mjs` 显式代码选项取代 | 已标记 |

---

## 二、规范未明写或自相矛盾的排版口径（已设默认最佳实践，可随时一键切换）

以下 5 项在旧 v8.23 规范中缺失或前后矛盾，v2 内核已按**国家标准 GB/T 3100–3102 与课堂高可读性**给出默认配置：

1. **中文正文引号**：默认强制全角中文引号 `“”`（`render-ir-to-md.mjs` 自动归一化，`typography.ascii-quotes-in-cjk` 告警）。
2. **摄氏度写法**：统一为 `\,{}^\circ\mathrm{C}`（带空基座 `{}`，`render-ir-to-md.mjs` 自动归一化，`typography.celsius-base` 告警）。
3. **行内分式风格**：全卷必须统一，禁止混用 `\frac` 与 `\dfrac`（`render-ir-to-md.mjs` 默认 `\frac`，支持 `{ fracStyle: "dfrac" }` 一键切换；`typography.mixed-frac-style` 告警）。
4. **英文固定对象下标（如 `G_A`、`I_A`）**：按 GB/T 3102 国标推荐正体（`$G_{\mathrm{A}}$`、`$I_{\mathrm{A}}$`），已写入 `physics-symbol-typography` 技能，暂设为软建议不强阻历史档案。
5. **正式交付目录洁净度**：`正式交付/<卷名>/` 仅保留 `.md`、`.pdf`、`.docx` 三件套；`.delivery-manifest.json`、`.snapshot.json`、`.review/` 与比对报告统一归位至 `交付过程归档/<卷名>-过程材料/`。

---

## 三、每次纠错的 5 分钟固化流程（永不再犯 SOP）

今后每发现一次新错误，**禁止再往 103 KB 散文里加一句话**，必须落入以下载体之一：
1. **排版/标点/符号/分组问题** → 改 `tools/answer-kernel/render-ir-to-md.mjs`（构造消灭）；
2. **可判定违规/禁用公式/算术单位错** → 在 `tools/latex-renderer/lib/answer-lint-rules.mjs` 或 `tools/answer-kernel/physics-calc-verifier.mjs` 加规则 + 正反例单测；
3. **题型解题思路/读图步骤** → 更新对应 `.agents/skills/physics-*/SKILL.md`（单文件严格控制在 150 行内）；
4. **跑一次回归记分卡**：`npm --prefix tools/answer-kernel run scorecard` 与 `npm --prefix tools/answer-kernel test`。
