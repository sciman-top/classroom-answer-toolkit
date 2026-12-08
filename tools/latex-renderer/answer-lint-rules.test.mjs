import assert from "node:assert/strict";
import test from "node:test";
import {
  checkForbiddenDerivedFormulas,
  checkSplitFracSpans,
  checkQuestionOrder,
  checkNakedSubscriptOutsideMath,
  checkRawCjkInMath,
  checkSymbolAndTypographyStandards,
  runAnswerLintRules
} from "./lib/answer-lint-rules.mjs";

test("physics.forbidden-derived-formula catches P=U^2/R, R=U^2/P, P=I^2R, Q=UIt, Q=Pt and allows stepwise & Joule's law", () => {
  const bad = [
    "16. （1）$P=\\frac{U^2}{R}=\\frac{(220\\,\\mathrm{V})^2}{550\\,\\Omega}=88\\,\\mathrm{W}$。",
    "（2）$R_2=\\dfrac{U^2}{P_{\\text{高}}}=88\\,\\Omega$。",
    "（3）$P=I^2R=(2\\,\\mathrm{A})^2\\times 10\\,\\Omega=40\\,\\mathrm{W}$。",
    "（4）$Q=UIt=220\\,\\mathrm{V}\\times 2\\,\\mathrm{A}\\times 10\\,\\mathrm{s}=4400\\,\\mathrm{J}$。",
    "（5）$Q_{\\text{电}}=Pt=100\\,\\mathrm{W}\\times 10\\,\\mathrm{s}=1000\\,\\mathrm{J}$。"
  ].join("\n");

  const findings = checkForbiddenDerivedFormulas(bad);
  assert.equal(findings.length, 5);
  assert.deepEqual(findings.map((f) => f.line), [1, 2, 3, 4, 5]);

  const good = [
    "16. （1）$I=\\frac{P}{U}=\\frac{550\\,\\mathrm{W}}{220\\,\\mathrm{V}}=2.5\\,\\mathrm{A}$。",
    "（2）$R=\\frac{U}{I}=\\frac{220\\,\\mathrm{V}}{2.5\\,\\mathrm{A}}=88\\,\\Omega$。",
    "（3）$Q=I^2Rt=(2\\,\\mathrm{A})^2\\times 10\\,\\Omega\\times 5\\,\\mathrm{s}=200\\,\\mathrm{J}$。",
    "（4）$W=UIt=220\\,\\mathrm{V}\\times 2\\,\\mathrm{A}\\times 10\\,\\mathrm{s}=4400\\,\\mathrm{J}$。",
    "（5）$Q=W=Pt=100\\,\\mathrm{W}\\times 10\\,\\mathrm{s}=1000\\,\\mathrm{J}$。"
  ].join("\n");

  assert.deepEqual(checkForbiddenDerivedFormulas(good), []);
});

test("math.split-frac-span flags broken numerator/denominator spans and passes intact fractions", () => {
  const split = [
    "$=\\frac{450\\,\\mathrm{N}}$",
    "${1.0\\times10^3\\,\\mathrm{kg/m^3}\\times10\\,\\mathrm{N/kg}}$"
  ].join("\n");

  const findings = checkSplitFracSpans(split);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].ruleId, "math.split-frac-span");

  const intact = "$V_{\\text{排}}=\\frac{450\\,\\mathrm{N}}{1.0\\times10^3\\,\\mathrm{kg/m^3}\\times10\\,\\mathrm{N/kg}}=0.045\\,\\mathrm{m^3}$。";
  assert.deepEqual(checkSplitFracSpans(intact), []);
});

test("structure.question-order supports grouped choices, multi-paper resets, and catches skips/duplicates", () => {
  const goodSinglePaper = [
    "# 物理试卷参考答案",
    "## 一、选择题",
    "1—5：B、A、A、D、A",
    "6—10：C、B、B、D、D",
    "## 二、非选择题",
    "11. 机械。",
    "12. 变大。"
  ].join("\n");
  assert.deepEqual(checkQuestionOrder(goodSinglePaper), []);

  const goodMultiPaper = [
    "# 物理试卷参考答案",
    "## 一、22号卷",
    "1. （1）$R=\\frac{U}{I}$。",
    "2. （1）作图略。",
    "## 二、23号卷",
    "1. 化学；电。",
    "2. （1）作图略。"
  ].join("\n");
  assert.deepEqual(checkQuestionOrder(goodMultiPaper), []);

  const skipped = [
    "1—5：B、A、A、D、A",
    "6—10：C、B、B、D、D",
    "11. 机械。",
    "13. 漏掉了12题。"
  ].join("\n");
  const findings = checkQuestionOrder(skipped);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 4);
});

test("math.naked-subscript-outside-math catches bare physics variables but ignores multiline math, links, code, and snake_case", () => {
  const mixed = [
    "比较 G_A 与 F_B 的大小，忽略 `R_x` 与 [图](answer_graphics/fig_1.png) 以及 exam_answer_ir。",
    "合规写法：$G_{\\mathrm{A}}$ 与 $F_{\\mathrm{B}}$。",
    "方法二：$F_{\\text{浮}}",
    "=G-\\frac{GL}{L_0}",
    "=\\frac{G(L_0-L)}{L_0}$。"
  ].join("\n");

  const findings = checkNakedSubscriptOutsideMath(mixed);
  assert.equal(findings.length, 2);
  assert.deepEqual(findings.map((f) => f.excerpt), ["G_A", "F_B"]);
});

test("math.raw-cjk-in-math catches bare CJK/punctuation in math and allows \\text{}", () => {
  const bad = "$E_{k乙}=2\\,\\mathrm{J}$，且 $F=3\\,\\mathrm{N}。$";
  const findings = checkRawCjkInMath(bad);
  assert.equal(findings.length, 2);

  const good = "$E_{k\\text{乙}}=2\\,\\mathrm{J}$，且 $F=3\\,\\mathrm{N}$。";
  assert.deepEqual(checkRawCjkInMath(good), []);
});

test("typography rules catch ASCII quotes in CJK, bare celsius base, unicode subscripts, fullwidth compare, and mixed frac", () => {
  const sample = [
    "1. 滑动变阻器\"一上一下\"接入，将 A₃ 接 C。",
    "2. 温度升高 $25\\,^\\circ\\mathrm{C}$，且 Ra＞Rb。",
    "3. $I=\\frac{U}{R}$ 且 $R=\\dfrac{U}{I}$。"
  ].join("\n");

  const findings = checkSymbolAndTypographyStandards(sample);
  const ruleIds = new Set(findings.map((f) => f.ruleId));
  assert.ok(ruleIds.has("typography.ascii-quotes-in-cjk"));
  assert.ok(ruleIds.has("typography.unicode-sub-sup"));
  assert.ok(ruleIds.has("typography.celsius-base"));
  assert.ok(ruleIds.has("typography.fullwidth-math-compare"));
  assert.ok(ruleIds.has("typography.mixed-frac-style"));

  const clean = [
    "1. 滑动变阻器“一上一下”接入，将 $A_3$ 接 C。",
    "2. 温度升高 $25\\,{}^\\circ\\mathrm{C}$，且 $R_{\\mathrm{a}} > R_{\\mathrm{b}}$。",
    "3. $I=\\frac{U}{R}$ 且 $R=\\frac{U}{I}$。"
  ].join("\n");
  assert.deepEqual(checkSymbolAndTypographyStandards(clean), []);
});

test("runAnswerLintRules returns sorted aggregate findings", () => {
  const doc = "1—5：B、A、A、D、A\n7. $P=\\frac{U^2}{R}$ 且 G_A 变大。";
  const all = runAnswerLintRules(doc);
  assert.ok(all.length >= 3);
  assert.ok(all.some((f) => f.ruleId === "structure.question-order"));
  assert.ok(all.some((f) => f.ruleId === "physics.forbidden-derived-formula"));
  assert.ok(all.some((f) => f.ruleId === "math.naked-subscript-outside-math"));
});
