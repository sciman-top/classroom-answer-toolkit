import {
  createInlineMathScanner,
  maskLatexCodeSegments,
  normalizeLatexParenDelimiters,
  repairSplitMathSpans
} from "./inline-math.mjs";

/**
 * Deterministic answer-markdown lint rules.
 *
 * Each finding has:
 *   - ruleId: stable kebab-case identifier
 *   - severity: "error" | "warning"
 *   - line: 1-based line number
 *   - excerpt: compact snippet triggering the rule
 *   - message: human-readable diagnosis
 *   - fixHint: concrete repair instruction (also usable by automated fixer loops)
 */

function lineNumberAt(text, offset) {
  return text.slice(0, offset).split("\n").length;
}

function extractMathSpans(source) {
  const normalized = normalizeLatexParenDelimiters(maskLatexCodeSegments(source.replace(/\r\n/g, "\n")).text);
  const spans = [];

  const displayFree = normalized
    .replace(/\$\$([\s\S]+?)\$\$/g, (matched, tex, offset) => {
      spans.push({ tex, line: lineNumberAt(normalized, offset), display: true });
      const newlineCount = (matched.match(/\n/g) || []).length;
      return "@@LINT_DISPLAY_MATH@@" + "\n".repeat(newlineCount);
    })
    .replace(/\\\[([\s\S]+?)\\\]/g, (matched, tex, offset) => {
      spans.push({ tex, line: lineNumberAt(normalized, offset), display: true });
      const newlineCount = (matched.match(/\n/g) || []).length;
      return "@@LINT_DISPLAY_MATH@@" + "\n".repeat(newlineCount);
    });

  const scanner = createInlineMathScanner(displayFree);
  let match;
  while ((match = scanner.next()) !== null) {
    spans.push({
      tex: match[2],
      line: lineNumberAt(displayFree, match.index + match[1].length),
      display: false
    });
  }

  return spans;
}

function stripLatexTextWrappers(tex) {
  // Remove \text{...}, \textrm{...}, \mbox{...} contents (non-nested braces).
  return tex.replace(/\\(?:text|textrm|mbox)\{[^{}]*\}/gu, "");
}

function maskAllMathForProse(source) {
  const normalized = normalizeLatexParenDelimiters(maskLatexCodeSegments(source.replace(/\r\n/g, "\n")).text);
  const preserveNewlines = (matched) => "\n".repeat((matched.match(/\n/g) || []).length);

  let out = normalized
    .replace(/\$\$[\s\S]+?\$\$/g, preserveNewlines)
    .replace(/\\\[[\s\S]+?\\\]/g, preserveNewlines);

  // Use the renderer's own inline math scanner so multi-line $...$ spans are masked accurately.
  const scanner = createInlineMathScanner(out);
  const ranges = [];
  let match;
  while ((match = scanner.next()) !== null) {
    ranges.push([match.index + match[1].length, match.index + match[0].length]);
  }
  if (ranges.length > 0) {
    let result = "";
    let cursor = 0;
    for (const [start, end] of ranges) {
      result += out.slice(cursor, start) + preserveNewlines(out.slice(start, end));
      cursor = end;
    }
    result += out.slice(cursor);
    out = result;
  }

  return out
    .split("\n")
    .map((line) => line.replace(/!?\[[^\]]*\]\([^)]*\)/g, " ").replace(/`[^`]*`/g, " "));
}

export function checkForbiddenDerivedFormulas(source) {
  const findings = [];
  const spans = extractMathSpans(source);

  const subOpt = String.raw`(?:_(?:\{(?:[^{}]|\{[^{}]*\})*\}|[A-Za-z0-9]))?`;
  // Match P = U^2 / R or P = \frac{U^2}{R} (with optional subscripts on P, U, R)
  const pFromU2R = new RegExp(
    String.raw`(?:^|[=,，；;\s])P${subOpt}\s*=\s*(?:\\d?frac\{\s*U${subOpt}\s*\^\s*\{?\s*2\s*\}?\s*\}\{\s*R${subOpt}\s*\}|U${subOpt}\s*\^\s*\{?\s*2\s*\}?\s*\/\s*R${subOpt})`,
    "u"
  );
  // Match R = U^2 / P or R = \frac{U^2}{P}
  const rFromU2P = new RegExp(
    String.raw`(?:^|[=,，；;\s])R${subOpt}\s*=\s*(?:\\d?frac\{\s*U${subOpt}\s*\^\s*\{?\s*2\s*\}?\s*\}\{\s*P${subOpt}\s*\}|U${subOpt}\s*\^\s*\{?\s*2\s*\}?\s*\/\s*P${subOpt})`,
    "u"
  );
  // Match P = I^2 R (but NOT Q = I^2 R t)
  const pFromI2R = new RegExp(
    String.raw`(?:^|[=,，；;\s])P${subOpt}\s*=\s*I${subOpt}\s*\^\s*\{?\s*2\s*\}?\s*(?:\\cdot|\\times|\*)?\s*R${subOpt}(?![A-Za-z])`,
    "u"
  );
  // Match Q = UIt or Q = Pt directly (forbid bypassing W = UIt / W = Pt; allow Q = W = UIt)
  const qDirectUItOrPt = new RegExp(
    String.raw`(?:^|[=,，；;\s])Q${subOpt}\s*=\s*(?:U${subOpt}\s*(?:\\cdot|\\times)?\s*I${subOpt}\s*(?:\\cdot|\\times)?\s*t${subOpt}|P${subOpt}\s*(?:\\cdot|\\times)?\s*t${subOpt})(?![A-Za-z0-9])`,
    "u"
  );

  for (const span of spans) {
    const compact = span.tex.replace(/\s+/g, " ").trim();
    let matched = null;
    let detail = null;

    if ((matched = compact.match(pFromU2R))) {
      detail = "禁止直接使用导出式 P=U^2/R，请拆分为先用 I=U/R 求电流，再用 P=UI 求电功率。";
    } else if ((matched = compact.match(rFromU2P))) {
      detail = "禁止直接使用导出式 R=U^2/P，请拆分为先用 I=P/U 求电流，再用 R=U/I 求电阻。";
    } else if ((matched = compact.match(pFromI2R))) {
      detail = "禁止直接使用导出式 P=I^2R（焦耳定律求电热可使用 Q=I^2Rt），请用基础公式 P=UI 与 I=U/R 分步求解。";
    } else if ((matched = compact.match(qDirectUItOrPt))) {
      detail = "禁止直接写 Q=UIt 或 Q=Pt；电功请写 W=UIt / W=Pt，纯电阻电热请写 Q=W=... 或 Q=I^2Rt。";
    }

    if (matched) {
      findings.push({
        ruleId: "physics.forbidden-derived-formula",
        severity: "error",
        line: span.line,
        excerpt: matched[0].trim(),
        message: detail,
        fixHint: "改用初中物理基础公式分步表达（P=UI、I=U/R、W=UIt、W=Pt、Q=I^2Rt）。"
      });
    }
  }

  return findings;
}

export function checkSplitFracSpans(source) {
  const findings = [];
  const raw = maskLatexCodeSegments(source.replace(/\r\n/g, "\n")).text;
  const repaired = repairSplitMathSpans(raw);
  if (raw === repaired) {
    return findings;
  }

  // Locate lines where a \frac or \dfrac span ends right before a separate ${...}$ span.
  const pattern = /\$[^$\n]*\\d?frac\{[^$\n]*\}\$[ \t]*\r?\n?[ \t]*\$\{[^$\n]*\}\$/gu;
  let match;
  while ((match = pattern.exec(raw)) !== null) {
    findings.push({
      ruleId: "math.split-frac-span",
      severity: "error",
      line: lineNumberAt(raw, match.index),
      excerpt: match[0].replace(/\s+/g, " ").slice(0, 80),
      message: "\\frac / \\dfrac 的分子与分母被拆进了相邻的两个 $...$ 公式段。",
      fixHint: "将分子与分母合并到同一个 $...$ 定界符内，如 $\\frac{分子}{分母}$。"
    });
  }

  // Fallback if repairSplitMathSpans caught a more complex split form.
  if (findings.length === 0) {
    findings.push({
      ruleId: "math.split-frac-span",
      severity: "error",
      line: 1,
      excerpt: "\\frac split span",
      message: "检测到被拆分为相邻 $...$ 公式段的断链分式/根式。",
      fixHint: "将完整分式合并进单个 $...$ 公式段内。"
    });
  }

  return findings;
}

export function checkQuestionOrder(source) {
  const findings = [];
  const normalized = source.replace(/\r\n/g, "\n");
  const maskedLines = maskLatexCodeSegments(normalized).text.split("\n");
  const rawLines = normalized.split("\n");

  let expectedNext = null;
  let inAppendixSection = false;
  let lastSeenRange = null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (maskedLines[i] === "" && line.trim() !== "") {
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    // Section heading handling:
    // - Appendix sections ("待复核", "疑点", "注记", "说明") stop question numbering checks.
    // - Multi-paper headings (e.g. "## 一、22号卷", "## 二、23号卷") reset numbering per paper.
    if (/^#{1,3}\s+/u.test(trimmed)) {
      if (/待复核|疑点|注记|说明|附注|核查/u.test(trimmed)) {
        inAppendixSection = true;
        continue;
      }
      inAppendixSection = false;
      if (/号卷|试卷|卷[一二三四五\d]/u.test(trimmed)) {
        expectedNext = null;
        lastSeenRange = null;
      }
      continue;
    }

    if (inAppendixSection) {
      continue;
    }

    // Grouped choice range: "1—5：B、A、A、D、A" or "6-10: ..."
    const choiceRange = trimmed.match(/^(\d{1,3})\s*[-\u2013\u2014]\s*(\d{1,3})\s*[:：]/u);
    if (choiceRange) {
      const start = Number(choiceRange[1]);
      const end = Number(choiceRange[2]);
      if (expectedNext !== null && start !== expectedNext) {
        findings.push({
          ruleId: "structure.question-order",
          severity: "error",
          line: i + 1,
          excerpt: trimmed.slice(0, 40),
          message: `题号不连续：上一题至 ${lastSeenRange}，此处期望第 ${expectedNext} 题，实际为 ${start}—${end}。`,
          fixHint: "核对原卷题号顺序，补齐遗漏题号或修正错号。"
        });
      }
      expectedNext = end + 1;
      lastSeenRange = `${start}—${end}`;
      continue;
    }

    // Standard question lead: "11. ..." or "11．..." or "11、..."
    // Avoid matching decimals or sub-item prose without clear question boundary.
    const qLead = trimmed.match(/^(\d{1,2})\s*[.．、]\s*(.+)$/u);
    if (qLead) {
      const qNum = Number(qLead[1]);
      if (expectedNext !== null && qNum !== expectedNext) {
        findings.push({
          ruleId: "structure.question-order",
          severity: "error",
          line: i + 1,
          excerpt: trimmed.slice(0, 40),
          message: `题号不连续或乱序：上一题为 ${lastSeenRange}，此处期望第 ${expectedNext} 题，实际为第 ${qNum} 题。`,
          fixHint: "检查是否漏题、重号或把小问编号误写为大题号。"
        });
      }
      expectedNext = qNum + 1;
      lastSeenRange = String(qNum);
    }
  }

  return findings;
}

export function checkNakedSubscriptOutsideMath(source) {
  const findings = [];
  const proseLines = maskAllMathForProse(source);

  // Match physics-like variable subscripts outside math: e.g. G_A, F_B, R_x, I_1, U_总, E_k
  // Exclude snake_case multi-char identifiers like "exam_answer_ir" or "file_name"
  const nakedSubPattern = /(?<![A-Za-z0-9_])([A-Za-z])_(\{[^{}]+\}|[A-Za-z0-9\u4e00-\u9fff]{1,4})(?![A-Za-z0-9_])/gu;

  for (let i = 0; i < proseLines.length; i += 1) {
    const prose = proseLines[i];
    if (!prose.trim()) {
      continue;
    }
    let match;
    while ((match = nakedSubPattern.exec(prose)) !== null) {
      findings.push({
        ruleId: "math.naked-subscript-outside-math",
        severity: "error",
        line: i + 1,
        excerpt: match[0],
        message: `公式外出现裸下划线变量“${match[0]}”。`,
        fixHint: `将其放入 LaTeX 行内公式中，例如 $${match[1]}_{${match[2].replace(/^\{|\}$/g, "")}}$（中文下标用 \\text{}）。`
      });
    }
  }

  return findings;
}

export function checkRawCjkInMath(source) {
  const findings = [];
  const spans = extractMathSpans(source);
  const rawCjkOrPunct = /[\u4e00-\u9fff，。；：、！？（）【】]/u;

  for (const span of spans) {
    const stripped = stripLatexTextWrappers(span.tex);
    const hit = stripped.match(rawCjkOrPunct);
    if (hit) {
      findings.push({
        ruleId: "math.raw-cjk-in-math",
        severity: "error",
        line: span.line,
        excerpt: span.tex.trim().slice(0, 60),
        message: `公式内存在未用 \\text{} 包裹的中文或全角标点“${hit[0]}”。`,
        fixHint: "中文下标请用 \\text{...} 包裹；句末标点（，。；）请移到 $...$ 外。"
      });
    }
  }

  return findings;
}

export function checkSymbolAndTypographyStandards(source) {
  const findings = [];
  const normalized = source.replace(/\r\n/g, "\n");
  const maskedLines = maskLatexCodeSegments(normalized).text.split("\n");
  const rawLines = normalized.split("\n");

  let fracCount = 0;
  let dfracCount = 0;
  let firstDfracLine = null;
  let firstFracLine = null;

  const spans = extractMathSpans(source);
  for (const span of spans) {
    // Check bare ^\circ\mathrm{C} without empty base {} (e.g. 25\,^\circ\mathrm{C})
    if (/(?<!\{\})\^\s*\\circ\s*\\mathrm\{C\}/u.test(span.tex)) {
      findings.push({
        ruleId: "typography.celsius-base",
        severity: "warning",
        line: span.line,
        excerpt: span.tex.trim().slice(0, 60),
        message: "摄氏度写法缺少空基座 {}（^\\circ\\mathrm{C}），在部分渲染器中易偏移。",
        fixHint: "统一改写为 \\,{}^\\circ\\mathrm{C}。"
      });
    }
    if (/\\frac\b/u.test(span.tex)) {
      fracCount += 1;
      if (firstFracLine === null) firstFracLine = span.line;
    }
    if (/\\dfrac\b/u.test(span.tex)) {
      dfracCount += 1;
      if (firstDfracLine === null) firstDfracLine = span.line;
    }
  }

  if (fracCount > 0 && dfracCount > 0) {
    findings.push({
      ruleId: "typography.mixed-frac-style",
      severity: "warning",
      line: Math.min(firstFracLine, firstDfracLine),
      excerpt: `\\frac(${fracCount}) vs \\dfrac(${dfracCount})`,
      message: `同一文档内混用了 \\frac（${fracCount} 处）与 \\dfrac（${dfracCount} 处）。`,
      fixHint: "全卷统一使用 \\frac 或统一使用 \\dfrac。"
    });
  }

  const unicodeSubSup = /[₀₁₂₃₄₅₆₇₈₉⁰¹²³⁴⁵⁶⁷⁸⁹]/u;
  const fullwidthCompare = /[A-Za-z][A-Za-z0-9\u4e00-\u9fff]{0,3}\s*[＞＜＝]\s*[A-Za-z0-9]/u;
  const proseLines = maskAllMathForProse(source);

  for (let i = 0; i < proseLines.length; i += 1) {
    const prose = proseLines[i];
    if (!prose.trim()) {
      continue;
    }
    const line = rawLines[i];

    // ASCII double quotes inside CJK prose
    if (/[\u4e00-\u9fff]/u.test(prose) && /"[^"\n]+"/u.test(prose)) {
      const m = prose.match(/"[^"\n]+"/u);
      findings.push({
        ruleId: "typography.ascii-quotes-in-cjk",
        severity: "warning",
        line: i + 1,
        excerpt: m[0],
        message: `中文语境正文使用了英文半角双引号 ${m[0]}。`,
        fixHint: "请改用全角中文引号“”。"
      });
    }

    // Unicode subscript/superscript in prose (e.g. A₃, m²)
    const uMatch = prose.match(unicodeSubSup);
    if (uMatch) {
      findings.push({
        ruleId: "typography.unicode-sub-sup",
        severity: "warning",
        line: i + 1,
        excerpt: line.trim().slice(0, 50),
        message: `正文包含 Unicode 上下标字符“${uMatch[0]}”，易造成字体风格割裂。`,
        fixHint: "物理量/单位上下标请使用 LaTeX（如 $A_3$ 或 $\\mathrm{m^2}$）。"
      });
    }

    // Fullwidth comparison operator between symbols (e.g. Ra＞Rb)
    const cmpMatch = prose.match(fullwidthCompare);
    if (cmpMatch) {
      findings.push({
        ruleId: "typography.fullwidth-math-compare",
        severity: "warning",
        line: i + 1,
        excerpt: cmpMatch[0],
        message: `正文使用全角数学比较符“${cmpMatch[0]}”且物理量未斜体化。`,
        fixHint: "物理量比较关系请放入 LaTeX 行内公式（如 $R_{\\mathrm{a}} > R_{\\mathrm{b}}$）。"
      });
    }
  }

  return findings;
}

export function runAnswerLintRules(source) {
  return [
    ...checkForbiddenDerivedFormulas(source),
    ...checkSplitFracSpans(source),
    ...checkQuestionOrder(source),
    ...checkNakedSubscriptOutsideMath(source),
    ...checkRawCjkInMath(source),
    ...checkSymbolAndTypographyStandards(source)
  ].sort((a, b) => a.line - b.line || a.ruleId.localeCompare(b.ruleId));
}
