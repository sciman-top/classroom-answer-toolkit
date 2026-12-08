import { checkSlotCoverage, validateNonChoiceItem } from "./schema.mjs";
import { verifyCalculationStep } from "./physics-calc-verifier.mjs";
import { renderNonChoiceItemToMarkdown } from "./render-ir-to-md.mjs";
import { runAnswerLintRules } from "../latex-renderer/lib/answer-lint-rules.mjs";
import { findStrictKatexErrors } from "../latex-renderer/validate-answer-markdown.mjs";

/**
 * Single-question deterministic verification + bounded local repair loop.
 *
 * Never rewrites already-passing questions: each question is verified and
 * patched in isolation up to `maxRetries` rounds. Unresolved questions are
 * flagged `needsHumanReview: true` with exact diagnostic findings.
 */

export function verifySingleQuestionItem(item, { expectedSlots = [], renderOptions = {} } = {}) {
  const findings = [];

  // 1. Structural schema check
  const schemaErrors = validateNonChoiceItem(item, `Q${item?.number ?? "?"}`);
  for (const msg of schemaErrors) {
    findings.push({
      ruleId: "schema.invalid-item",
      severity: "error",
      line: 1,
      excerpt: `Q${item?.number ?? "?"}`,
      message: msg,
      fixHint: "按 AnswerIR v2.0 字段结构补全该题对象。"
    });
  }
  if (schemaErrors.length > 0) {
    return { ok: false, findings, renderedMarkdown: "" };
  }

  // 2. 1:1 subquestion slot coverage against source ExamIR
  findings.push(...checkSlotCoverage(item, expectedSlots));

  // 3. Deterministic physics arithmetic & dimensional verification
  for (const sq of item.subQuestions || []) {
    for (const part of sq.parts || []) {
      if (part.kind !== "calculation") continue;
      for (const step of part.steps || []) {
        findings.push(...verifyCalculationStep(step, `Q${item.number}${sq.label || ""}`));
      }
    }
  }

  // 4. Deterministic Markdown render + full Lint + strict KaTeX contract
  const renderedMarkdown = renderNonChoiceItemToMarkdown(item, renderOptions);
  const lintFindings = runAnswerLintRules(renderedMarkdown);
  findings.push(...lintFindings);

  const katexErrors = findStrictKatexErrors(renderedMarkdown);
  for (const err of katexErrors) {
    findings.push({
      ruleId: "katex.strict-error",
      severity: "error",
      line: err.lineNumber,
      excerpt: err.message.slice(0, 60),
      message: err.message,
      fixHint: "修复该题公式的 LaTeX 语法或中文 \\text{} 包裹。"
    });
  }

  const blockingErrors = findings.filter((f) => f.severity === "error");
  return {
    ok: blockingErrors.length === 0,
    findings,
    blockingErrors,
    renderedMarkdown
  };
}

/**
 * Runs bounded local repair on a single question item.
 * `repairFn(currentItem, blockingErrors, attempt)` returns a patched question item.
 */
export async function solveAndRepairQuestion(
  initialItem,
  {
    expectedSlots = [],
    renderOptions = {},
    maxRetries = 3,
    repairFn = null
  } = {}
) {
  let current = structuredClone(initialItem);
  const history = [];

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const check = verifySingleQuestionItem(current, { expectedSlots, renderOptions });
    history.push({
      attempt,
      ok: check.ok,
      errorCount: check.blockingErrors.length,
      ruleIds: check.blockingErrors.map((e) => e.ruleId)
    });

    if (check.ok) {
      return {
        status: "passed",
        attempts: attempt + 1,
        item: current,
        findings: check.findings,
        renderedMarkdown: check.renderedMarkdown,
        history
      };
    }

    if (attempt === maxRetries || typeof repairFn !== "function") {
      current.needsHumanReview = true;
      current.reviewReason = check.blockingErrors
        .map((e) => `[${e.ruleId}] ${e.message}`)
        .join("；");
      return {
        status: "needs_human_review",
        attempts: attempt + 1,
        item: current,
        findings: check.findings,
        renderedMarkdown: check.renderedMarkdown,
        history
      };
    }

    current = structuredClone(await repairFn(current, check.blockingErrors, attempt + 1));
  }

  return { status: "needs_human_review", attempts: maxRetries + 1, item: current, findings: [], history };
}
