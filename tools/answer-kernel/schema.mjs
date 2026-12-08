/**
 * Minimal Canonical AnswerIR (v2.0) schema validation.
 *
 * Design principles:
 * - Content-only source of truth for deterministic rendering (MD -> PDF/DOCX/PPTX).
 * - Physically separates `scratchpad` (reasoning/visual audit notes, never rendered)
 *   from deliverable answer fields.
 * - Intentionally minimal: no heavy evidence bundles, trust chains, or lease objects.
 */

const VALID_PART_KINDS = new Set(["text", "formula", "calculation", "table", "graphic"]);
const VALID_CALC_OPS = new Set(["mul", "div", "add", "sub", "ratio_percent", "direct"]);

export function validateAnswerIR(ir) {
  const errors = [];
  if (!ir || typeof ir !== "object") {
    return ["AnswerIR must be an object."];
  }
  if (ir.schemaVersion !== "2.0") {
    errors.push(`Unsupported AnswerIR schemaVersion: ${String(ir.schemaVersion)} (expected "2.0").`);
  }
  if (typeof ir.title !== "string" || ir.title.trim().length === 0) {
    errors.push("AnswerIR.title must be a non-empty string.");
  }
  if (!Array.isArray(ir.sections) || ir.sections.length === 0) {
    errors.push("AnswerIR.sections must be a non-empty array.");
    return errors;
  }

  for (let sIdx = 0; sIdx < ir.sections.length; sIdx += 1) {
    const section = ir.sections[sIdx];
    const sPath = `sections[${sIdx}]`;
    if (!section || typeof section !== "object") {
      errors.push(`${sPath} must be an object.`);
      continue;
    }
    if (typeof section.title !== "string" || !section.title.trim()) {
      errors.push(`${sPath}.title must be a non-empty string.`);
    }
    if (section.kind !== "choice" && section.kind !== "non-choice") {
      errors.push(`${sPath}.kind must be "choice" or "non-choice".`);
      continue;
    }
    if (!Array.isArray(section.items) || section.items.length === 0) {
      errors.push(`${sPath}.items must be a non-empty array.`);
      continue;
    }

    for (let iIdx = 0; iIdx < section.items.length; iIdx += 1) {
      const item = section.items[iIdx];
      const iPath = `${sPath}.items[${iIdx}]`;
      if (!Number.isInteger(item?.number) || item.number < 1) {
        errors.push(`${iPath}.number must be a positive integer.`);
      }
      if (section.kind === "choice") {
        if (typeof item?.answer !== "string" || !/^[A-F]{1,6}$/u.test(item.answer.trim())) {
          errors.push(`${iPath}.answer must be a valid option string (e.g. "A" or "BD").`);
        }
      } else {
        validateNonChoiceItem(item, iPath, errors);
      }
    }
  }

  return errors;
}

export function validateNonChoiceItem(item, itemPath = "item", errors = []) {
  if (!Array.isArray(item?.subQuestions) || item.subQuestions.length === 0) {
    errors.push(`${itemPath}.subQuestions must be a non-empty array.`);
    return errors;
  }

  for (let sqIdx = 0; sqIdx < item.subQuestions.length; sqIdx += 1) {
    const sq = item.subQuestions[sqIdx];
    const sqPath = `${itemPath}.subQuestions[${sqIdx}]`;
    if (!Array.isArray(sq?.parts) || sq.parts.length === 0) {
      errors.push(`${sqPath}.parts must be a non-empty array.`);
      continue;
    }
    for (let pIdx = 0; pIdx < sq.parts.length; pIdx += 1) {
      const part = sq.parts[pIdx];
      const pPath = `${sqPath}.parts[${pIdx}]`;
      if (!VALID_PART_KINDS.has(part?.kind)) {
        errors.push(`${pPath}.kind must be one of ${[...VALID_PART_KINDS].join(", ")}.`);
        continue;
      }
      if (part.kind === "text" && (typeof part.text !== "string" || !part.text.trim())) {
        errors.push(`${pPath}.text must be a non-empty string.`);
      }
      if (part.kind === "formula" && (typeof part.latex !== "string" || !part.latex.trim())) {
        errors.push(`${pPath}.latex must be a non-empty string.`);
      }
      if (part.kind === "calculation") {
        if (!Array.isArray(part.steps) || part.steps.length === 0) {
          errors.push(`${pPath}.steps must be a non-empty array.`);
        } else {
          for (let stIdx = 0; stIdx < part.steps.length; stIdx += 1) {
            const step = part.steps[stIdx];
            const stPath = `${pPath}.steps[${stIdx}]`;
            if (typeof step?.latexFormula !== "string" || !step.latexFormula.trim()) {
              errors.push(`${stPath}.latexFormula must be a non-empty string.`);
            }
            if (!VALID_CALC_OPS.has(step?.operation)) {
              errors.push(`${stPath}.operation must be one of ${[...VALID_CALC_OPS].join(", ")}.`);
            }
            if (!Array.isArray(step?.givens) || step.givens.length === 0) {
              errors.push(`${stPath}.givens must be a non-empty array.`);
            }
            if (typeof step?.result?.value !== "number" || !Number.isFinite(step.result.value)) {
              errors.push(`${stPath}.result.value must be a finite number.`);
            }
            if (typeof step?.result?.unit !== "string") {
              errors.push(`${stPath}.result.unit must be a string (use "" or "1" for dimensionless).`);
            }
          }
        }
      }
      if (part.kind === "table") {
        if (!Array.isArray(part.headers) || part.headers.length === 0 || !Array.isArray(part.rows)) {
          errors.push(`${pPath} table requires non-empty headers[] and rows[][].`);
        }
      }
      if (part.kind === "graphic") {
        if (typeof part.alt !== "string" || typeof part.path !== "string" || !part.path.trim()) {
          errors.push(`${pPath} graphic requires alt and non-empty path.`);
        }
      }
    }
  }

  return errors;
}

/**
 * Checks 1:1 subquestion slot coverage against an expected ExamQuestion spec.
 */
export function checkSlotCoverage(questionItem, expectedSlots) {
  if (!Array.isArray(expectedSlots) || expectedSlots.length === 0) {
    return [];
  }
  const findings = [];
  const actualLabels = new Set(
    (questionItem.subQuestions || []).map((sq) => (sq.label || "").trim())
  );
  for (const slot of expectedSlots) {
    const expected = String(slot).trim();
    if (!actualLabels.has(expected)) {
      findings.push({
        ruleId: "structure.missing-subquestion-slot",
        severity: "error",
        line: 1,
        excerpt: `Q${questionItem.number} ${expected}`,
        message: `第 ${questionItem.number} 题遗漏原卷小问槽位“${expected}”。`,
        fixHint: `补全第 ${questionItem.number} 题的小问“${expected}”。`
      });
    }
  }
  return findings;
}
