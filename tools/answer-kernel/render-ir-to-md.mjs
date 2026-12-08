import { lookupUnit } from "./physics-calc-verifier.mjs";

/**
 * Deterministic AnswerIR -> Classroom Markdown compiler & AST symbol normalizer.
 *
 * Guarantees by construction (zero reliance on LLM formatting memory):
 * 1. Choice answers grouped 5 per line with Chinese em-dash and顿号: `1—5：B、A、A、D、A`.
 * 2. Non-choice question number always stays on the same first line as its first subquestion.
 * 3. `scratchpad` is never emitted into deliverable Markdown.
 * 4. Calculation steps always render as single-line valid LaTeX with `\mathrm{}` units,
 *    `\,` thin space, consistent `\frac` / `\dfrac`, and `\,{}^\circ\mathrm{C}`.
 * 5. CJK prose quotes normalized to fullwidth `“”`; bare `^\circ\mathrm{C}` normalized to `{}^\circ\mathrm{C}`.
 */

export function normalizeProseQuotes(text) {
  if (!/[\u4e00-\u9fff]/u.test(text)) {
    return text;
  }
  let open = true;
  return text.replace(/"/g, () => {
    const replacement = open ? "“" : "”";
    open = !open;
    return replacement;
  });
}

export function normalizeLatexExpression(tex, { fracStyle = "frac" } = {}) {
  let out = String(tex ?? "").trim();
  // Normalize bare ^\circ\mathrm{C} -> {}^\circ\mathrm{C}
  out = out.replace(/(?<!\{\})\^\s*\\circ\s*\\mathrm\{C\}/gu, "{}^\\circ\\mathrm{C}");
  // Unify \frac vs \dfrac across the whole paper
  if (fracStyle === "dfrac") {
    out = out.replace(/\\frac\b/gu, "\\dfrac");
  } else {
    out = out.replace(/\\dfrac\b/gu, "\\frac");
  }
  // Wrap bare single-level CJK subscripts/superscripts like _{总} -> _{\text{总}}
  out = out.replace(/([_^])\{([^{}]*[\u4e00-\u9fff][^{}]*)\}/gu, (match, op, inner) => {
    if (/\\text\{/u.test(inner)) return match;
    return `${op}{\\text{${inner}}}`;
  });
  return out;
}

function formatNumberLatex(value, display) {
  if (typeof display === "string" && display.trim().length > 0) {
    return display.trim();
  }
  if (typeof value === "number" && (Math.abs(value) >= 1e5 || (value !== 0 && Math.abs(value) < 1e-3))) {
    const exp = Math.floor(Math.log10(Math.abs(value)));
    const mantissa = Number((value / Math.pow(10, exp)).toPrecision(4));
    return `${mantissa}\\times10^{${exp}}`;
  }
  return String(value);
}

function formatQuantityLatex(item) {
  const num = formatNumberLatex(item.value, item.display);
  const u = lookupUnit(item.unit);
  if (!u || !u.latex) {
    return num;
  }
  if (item.unit === "%") {
    return `${num}\\%`;
  }
  const base = `${num}\\,${u.latex}`;
  if (typeof item.power === "number" && item.power !== 1) {
    return `(${base})^{${item.power}}`;
  }
  return base;
}

export function renderCalculationStepToLatex(step, options = {}) {
  const fracCmd = options.fracStyle === "dfrac" ? "\\dfrac" : "\\frac";
  const formula = normalizeLatexExpression(step.latexFormula, options);
  const eqSign = step.result.approx ? "\\approx" : "=";
  const resultLatex = formatQuantityLatex(step.result);

  let substitution = "";
  if (typeof step.latexSubstitution === "string" && step.latexSubstitution.trim().length > 0) {
    substitution = normalizeLatexExpression(step.latexSubstitution, options);
  } else if (step.operation === "mul") {
    substitution = step.givens.map(formatQuantityLatex).join("\\times");
  } else if (step.operation === "div") {
    const num = formatQuantityLatex(step.givens[0]);
    const den = step.givens.slice(1).map(formatQuantityLatex).join("\\times");
    substitution = `${fracCmd}{${num}}{${den}}`;
  } else if (step.operation === "ratio_percent") {
    const num = formatQuantityLatex(step.givens[0]);
    const den = step.givens.slice(1).map(formatQuantityLatex).join("\\times");
    substitution = `${fracCmd}{${num}}{${den}}`;
  } else if (step.operation === "add") {
    substitution = step.givens.map(formatQuantityLatex).join("+");
  } else if (step.operation === "sub") {
    substitution = step.givens.map(formatQuantityLatex).join("-");
  } else if (step.operation === "direct") {
    substitution = formatQuantityLatex(step.givens[0]);
  }

  return `$${formula}=${substitution}${eqSign}${resultLatex}$。`;
}

function renderPartLines(part, options) {
  const prefix = part.subLabel ? `${part.subLabel} ` : "";
  if (part.kind === "text") {
    const withNormMath = part.text.trim().replace(/(?<!\\)\$([^$\n]+)\$/gu, (_m, tex) => `$${normalizeLatexExpression(tex, options)}$`);
    return [`${prefix}${normalizeProseQuotes(withNormMath)}`];
  }
  if (part.kind === "formula") {
    const expr = normalizeLatexExpression(part.latex, options);
    const suffix = part.punctuation ?? "。";
    return [`${prefix}$${expr}$${suffix}`];
  }
  if (part.kind === "calculation") {
    const lines = [];
    if (typeof part.premise === "string" && part.premise.trim().length > 0) {
      lines.push(`${prefix}${normalizeProseQuotes(part.premise.trim())}`);
    }
    for (let i = 0; i < part.steps.length; i += 1) {
      const stepPrefix = lines.length === 0 && i === 0 ? prefix : "";
      lines.push(`${stepPrefix}${renderCalculationStepToLatex(part.steps[i], options)}`);
    }
    return lines;
  }
  if (part.kind === "table") {
    const headerRow = `| ${part.headers.join(" | ")} |`;
    const alignRow = `|${part.headers.map(() => "---:").join("|")}|`;
    const bodyRows = part.rows.map((row) => `| ${row.join(" | ")} |`);
    const lines = [];
    if (prefix) lines.push(prefix.trim());
    lines.push(headerRow, alignRow, ...bodyRows);
    return lines;
  }
  if (part.kind === "graphic") {
    const alt = normalizeProseQuotes(part.alt.trim());
    return [`${prefix}![${alt}](${part.path})`];
  }
  return [];
}

export function renderNonChoiceItemToMarkdown(item, options = {}) {
  const blocks = [];
  const subQuestions = item.subQuestions || [];

  for (let sqIdx = 0; sqIdx < subQuestions.length; sqIdx += 1) {
    const sq = subQuestions[sqIdx];
    const sqLabel = sq.label ? `${sq.label.trim()}` : "";
    const leadPrefix = sqIdx === 0
      ? `${item.number}. ${sqLabel}`
      : sqLabel;

    const partBlocks = [];
    for (const part of sq.parts || []) {
      partBlocks.push(renderPartLines(part, options));
    }

    // Flatten parts of this subquestion; ensure first line carries question number + first subquestion label
    for (let pIdx = 0; pIdx < partBlocks.length; pIdx += 1) {
      const lines = partBlocks[pIdx];
      if (lines.length === 0) continue;
      if (pIdx === 0) {
        const firstLine = lines[0];
        const joiner = leadPrefix && !leadPrefix.endsWith(" ") && !firstLine.startsWith("（") && !firstLine.startsWith("①") && !firstLine.startsWith("$")
          ? ""
          : "";
        blocks.push([`${leadPrefix}${joiner}${firstLine}`, ...lines.slice(1)].join("\n"));
      } else {
        blocks.push(lines.join("\n"));
      }
    }
  }

  return blocks.join("\n\n");
}

function renderChoiceSection(items, groupSize = 5) {
  const sorted = [...items].sort((a, b) => a.number - b.number);
  const lines = [];
  for (let i = 0; i < sorted.length; i += groupSize) {
    const chunk = sorted.slice(i, i + groupSize);
    const start = chunk[0].number;
    const end = chunk[chunk.length - 1].number;
    const answers = chunk.map((x) => x.answer.trim()).join("、");
    if (start === end) {
      lines.push(`${start}：${answers}`);
    } else {
      lines.push(`${start}—${end}：${answers}`);
    }
  }
  return lines.join("\n\n");
}

export function renderAnswerIRToMarkdown(ir, options = {}) {
  const out = [`# ${ir.title.trim()}`];
  const reviewQueue = [];

  for (const section of ir.sections || []) {
    out.push(`## ${section.title.trim()}`);
    if (section.kind === "choice") {
      out.push(renderChoiceSection(section.items, options.choiceGroupSize ?? 5));
      for (const item of section.items) {
        if (item.needsHumanReview) {
          reviewQueue.push({
            number: item.number,
            reason: item.reviewReason || "低置信度视觉/语义项，需教师确认。"
          });
        }
      }
    } else {
      const sorted = [...section.items].sort((a, b) => a.number - b.number);
      for (const item of sorted) {
        out.push(renderNonChoiceItemToMarkdown(item, options));
        if (item.needsHumanReview) {
          reviewQueue.push({
            number: item.number,
            reason: item.reviewReason || "低置信度视觉/语义项，需教师确认。"
          });
        }
      }
    }
  }

  return {
    markdown: out.join("\n\n") + "\n",
    reviewQueue
  };
}
