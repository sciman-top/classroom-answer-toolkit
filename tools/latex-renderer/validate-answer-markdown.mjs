import fs from "node:fs";
import path from "node:path";
import katex from "katex";
import {
  createInlineMathScanner,
  findUnbalancedLatexDelimiterPositions,
  maskLatexCodeSegments,
  normalizeLatexParenDelimiters,
  repairSplitMathSpans
} from "./lib/inline-math.mjs";
import { runAnswerLintRules } from "./lib/answer-lint-rules.mjs";
import { fail, isDirectInvocation, parseArgvFlags } from "../shared.mjs";
import { getDefaultSubjectPackName, getSnapshotActiveProfile, loadRequiredResolvedSnapshot, resolveSnapshotPath } from "./lib/runtime-config.mjs";

const usage = `Usage:
  npm --prefix tools/latex-renderer run validate:answer -- <answer.md> [--profile classroom|compact] [--snapshot <snapshot.json>]

Checks:
  - choice-answer line format
  - orphan question-number first lines
  - backtick-wrapped math or units
  - unbalanced LaTeX dollar signs
  - unbalanced \\(...\\) / \\[...\\] LaTeX delimiters
  - dollar signs the renderer would leave as literal text (e.g. '$a$$b$')
  - LaTeX math that fails the renderer's strict KaTeX contract (\\(...\\) is
    normalized to $...$ first; math inside code fences or inline code is exempt)
  - executable raw HTML
  - overly long plain-text lines (warning)
`;

function parseArgs(argv) {
  return parseArgvFlags(argv, {
    booleanFlags: { "strict-lint": true },
    stringFlags: { profile: true, snapshot: true, "subject-pack": true },
    defaults: { profile: null, snapshot: null, subjectPack: getDefaultSubjectPackName(), strictLint: false },
    help: true,
    unknownFlag: "positional",
    positional: true
  });
}

function countCjkCharacters(text) {
  return (text.match(/[\u3400-\u9fff]/g) || []).length;
}

function isPlainTextLine(line) {
  const trimmed = line.trim();
  if (!trimmed) {
    return false;
  }

  if (
    trimmed.startsWith("#") ||
    trimmed.startsWith("```") ||
    trimmed.startsWith("$$") ||
    trimmed.startsWith(">") ||
    trimmed.startsWith("- ") ||
    trimmed.startsWith("* ") ||
    trimmed.startsWith("|") ||
    trimmed.startsWith("![](") ||
    trimmed.startsWith("![")
  ) {
    return false;
  }

  if (trimmed.includes("$$")) {
    return false;
  }

  return !/[=\\]/.test(trimmed);
}

function nextNonEmptyLine(lines, startIndex) {
  for (let index = startIndex; index < lines.length; index += 1) {
    if (lines[index].trim()) {
      return { index, line: lines[index] };
    }
  }
  return null;
}

function findEnabledRule(snapshot, ruleIds) {
  const rules = Array.isArray(snapshot?.rules) ? snapshot.rules : [];
  for (const ruleId of ruleIds) {
    const rule = rules.find((candidate) => candidate?.id === ruleId);
    if (rule && rule.enabled !== false) {
      return rule;
    }
  }

  return null;
}

export function resolveValidationRules(snapshot) {
  const subjectPackId = snapshot?.subjectPack?.assetId;
  const questionRuleIds = typeof subjectPackId === "string" && subjectPackId.trim().length > 0
    ? [`${subjectPackId}.question-lead.same-line`]
    : [];
  const mathRuleIds = typeof subjectPackId === "string" && subjectPackId.trim().length > 0
    ? ["rendering.true-latex", `${subjectPackId}.math.true-latex`]
    : ["rendering.true-latex"];

  return {
    choiceAnswer: findEnabledRule(snapshot, ["rendering.choice-answer.compact-line"]),
    questionLead: findEnabledRule(snapshot, questionRuleIds),
    trueLatex: findEnabledRule(snapshot, mathRuleIds)
  };
}

export const CHOICE_ANSWER_RULE = Object.freeze({
  id: "rendering.choice-answer.compact-line",
  severity: "hard"
});

function addRuleFinding(rule, message, errors, warnings) {
  if (rule?.severity === "hard") {
    errors.push(message);
    return;
  }

  warnings.push(message);
}

export function validateChoiceLine(line, lineNumber, rule, errors, warnings) {
  const trimmed = line.trim();
  const range = trimmed.match(/^(\d+)\s*([-\u2013\u2014])\s*(\d+)\s*[:\uff1a]\s*(.*)$/u);
  if (!range) {
    return;
  }

  if (range[2] === "-") {
    addRuleFinding(
      rule,
      `Line ${lineNumber}: choice answer ranges must use a Chinese dash, not an ASCII hyphen.`,
      errors,
      warnings
    );
  }

  const start = Number(range[1]);
  const end = Number(range[3]);
  // Validation stays structural: which exact ranges a concrete exam uses is
  // subject-pack data, not a renderer constant.
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end <= start) {
    addRuleFinding(rule, `Line ${lineNumber}: invalid grouped choice range ${start}–${end}.`, errors, warnings);
    return;
  }
  const answers = [...range[4].matchAll(/[A-D](?![A-Z])/gu)].map((match) => match[0]);
  if (answers.length !== end - start + 1
      || range[4].replace(/[A-D、，,\s]/gu, "").length > 0) {
    addRuleFinding(
      rule,
      `Line ${lineNumber}: grouped choice ${start}–${end} must contain exactly ${end - start + 1} A-D answers separated by 、.`,
      errors,
      warnings
    );
  }
  const answerPart = range[4];
  if (/[A-Z]\s+[A-Z]/.test(answerPart)) {
    addRuleFinding(rule, `Line ${lineNumber}: choice answers should use separators, not spaces between options.`, errors, warnings);
  }
}

function validateOrphanQuestionLead(lines, line, lineNumber, rule, errors, warnings) {
  if (!/^\s*\d{1,3}[.\uff0e\u3001]?\s*$/u.test(line)) {
    return;
  }

  const next = nextNonEmptyLine(lines, lineNumber);
  if (next && /^\s*[\uff08(][\u4e00-\u9fff\d]+[\uff09)]/u.test(next.line)) {
    addRuleFinding(rule, `Line ${lineNumber}: question number must stay on the same first line as the first sub-question.`, errors, warnings);
  }
}

function validateBacktickWrappedMath(line, lineNumber, rule, errors, warnings) {
  if (/`[^`\n]*(\$|\\|Ω|\u03a9|\u2103|°|V|A|W|N|Pa|J|kg|cm|mm|kW|h)[^`\n]*`/u.test(line)) {
    addRuleFinding(rule, `Line ${lineNumber}: do not wrap formulas or physical units in backticks.`, errors, warnings);
  }
}

function validateUnbalancedDollarSigns(source, rule, errors, warnings) {
  // Count on the code-masked text: a `$` inside a fence or code span prints
  // literally and must not flip the document's parity.
  const masked = maskLatexCodeSegments(source).text;
  let count = 0;
  for (let index = 0; index < masked.length; index += 1) {
    if (masked[index] === "$" && masked[index - 1] !== "\\") {
      count += 1;
    }
  }

  if (count % 2 !== 0) {
    addRuleFinding(rule, "Document has unbalanced LaTeX dollar signs.", errors, warnings);
  }
}

// Contract check against the renderer: a `$` the renderer's scanner does not
// consume reaches the PDF as literal text (e.g. `$a$$b$`, `costs $5 and $10`).
// One scan pass mirrors render-md-latex exactly: whatever that single pass does
// not replace prints verbatim, so a later rescannable pair is still a leak.
// Display tokens keep the matched newlines so reported lines stay accurate.
export function findLeakingDollarLines(source) {
  const displayFree = normalizeLatexParenDelimiters(repairSplitMathSpans(maskLatexCodeSegments(source).text))
    .replace(/\$\$([\s\S]+?)\$\$/g, (match) => displayMathToken(match))
    .replace(/\\\[([\s\S]+?)\\\]/g, (match) => displayMathToken(match));

  const consumedRanges = [];
  const scanner = createInlineMathScanner(displayFree);
  let match;
  while ((match = scanner.next()) !== null) {
    consumedRanges.push([
      match.index + match[1].length,
      match.index + match[0].length
    ]);
  }

  const leakingOffsets = [];
  for (let index = 0; index < displayFree.length; index += 1) {
    if (displayFree[index] !== "$" || displayFree[index - 1] === "\\") {
      continue;
    }
    if (consumedRanges.some(([start, end]) => index >= start && index < end)) {
      continue;
    }
    leakingOffsets.push(index);
  }

  return [...new Set(leakingOffsets.map((offset) => lineNumberAt(displayFree, offset)))];
}

function displayMathToken(matchedText) {
  const newlineCount = (matchedText.match(/\n/g) || []).length;
  return "@@CLASSROOM_DISPLAY_MATH@@" + "\n".repeat(newlineCount);
}

function validateLeakingDollarLines(source, rule, errors, warnings) {
  for (const lineNumber of findLeakingDollarLines(source)) {
    addRuleFinding(rule, `Line ${lineNumber}: dollar sign would be rendered as literal text by the renderer; escape it with \\$ or balance it.`, errors, warnings);
  }
}

export function findUnbalancedLatexDelimiterLines(source) {
  // Delimiter balance runs on the code-masked text: a `\(` or `\[` inside a
  // fence or code span is literal content, not an open math region. The mask
  // preserves line counts, so the reported lines are the document's real ones.
  const masked = maskLatexCodeSegments(source).text;
  return [...new Set(
    findUnbalancedLatexDelimiterPositions(masked)
      .map((offset) => lineNumberAt(masked, offset))
  )];
}

function validateUnbalancedLatexDelimiters(source, rule, errors, warnings) {
  for (const lineNumber of findUnbalancedLatexDelimiterLines(source)) {
    addRuleFinding(
      rule,
      `Line ${lineNumber}: \\(...\\) and \\[...\\] LaTeX delimiters must be balanced; otherwise literal source would reach the PDF.`,
      errors,
      warnings
    );
  }
}

function lineNumberAt(source, offset) {
  return source.slice(0, offset).split("\n").length;
}

export function findStrictKatexErrors(source) {
  const findings = [];
  const normalizedSource = normalizeLatexParenDelimiters(repairSplitMathSpans(maskLatexCodeSegments(source).text));
  const renderStrictly = (tex, displayMode, offset, text) => {
    try {
      katex.renderToString(tex.trim(), {
        displayMode,
        throwOnError: true,
        strict: "error",
        fleqn: true,
        trust: false,
        output: "htmlAndMathml"
      });
    } catch (error) {
      findings.push({
        lineNumber: lineNumberAt(text, offset),
        message: error instanceof Error ? error.message : String(error)
      });
    }
  };

  // Must mirror replaceMath in render-md-latex.mjs exactly: display math
  // first, then the shared inline scanner on the substituted text. Any other
  // inline extraction validates documents the renderer crashes on — the
  // scanner closes a span at the first `$`, so `$a \$ b$` leaves a dangling
  // `\` that strict KaTeX rejects.
  const displayFree = normalizedSource
    .replace(/\$\$([\s\S]+?)\$\$/g, (matched, tex, offset) => {
      renderStrictly(tex, true, offset, normalizedSource);
      return displayMathToken(matched);
    })
    .replace(/\\\[([\s\S]+?)\\\]/g, (matched, tex, offset) => {
      renderStrictly(tex, true, offset, normalizedSource);
      return displayMathToken(matched);
    });
  const scanner = createInlineMathScanner(displayFree);
  let match;
  while ((match = scanner.next()) !== null) {
    renderStrictly(match[2], false, match.index + match[1].length, displayFree);
  }
  return findings;
}

function validateStrictKatex(source, rule, errors, warnings) {
  for (const finding of findStrictKatexErrors(source)) {
    addRuleFinding(
      rule,
      `Line ${finding.lineNumber}: LaTeX math does not satisfy the strict renderer contract: ${finding.message}`,
      errors,
      warnings
    );
  }
}

export function findExecutableRawHtml(source) {
  // MarkdownIt renders raw HTML disabled, and fenced/inline code is literal
  // text. Scan the code-masked source so a safe example does not become a
  // false executable-HTML finding.
  return maskLatexCodeSegments(source).text.match(/<\s*\/?\s*(?:script|iframe|object|embed|svg|style|link|meta)\b/iu)?.[0] ?? null;
}

function validateExecutableRawHtml(source, errors) {
  const dangerousTag = findExecutableRawHtml(source);
  if (dangerousTag) {
    errors.push(`Document contains executable raw HTML: ${dangerousTag}.`);
  }
}

function validateLineLengths(lines, maxCjkPerLine, warnings) {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!isPlainTextLine(line)) {
      continue;
    }

    const cjkCount = countCjkCharacters(line);
    if (cjkCount > maxCjkPerLine) {
      warnings.push(`Line ${index + 1}: plain-text line has ${cjkCount} CJK characters, exceeding current profile limit ${maxCjkPerLine}.`);
    }
  }
}

function main() {
  const { positional, options } = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage);
    process.exit(0);
  }

  if (!positional[0]) {
    fail(usage);
  }

  const callerCwd = process.env.INIT_CWD || process.cwd();
  const inputPath = path.resolve(callerCwd, positional[0]);
  if (!fs.existsSync(inputPath)) {
    fail(`Answer Markdown not found: ${inputPath}`);
  }

  const snapshotPath = resolveSnapshotPath(options.snapshot, {
    subjectPack: options.subjectPack,
    profile: options.profile,
    callerCwd
  });
  const snapshot = loadRequiredResolvedSnapshot(snapshotPath);
  const profile = getSnapshotActiveProfile(snapshot, options.profile);
  const source = fs.readFileSync(inputPath, "utf8");
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  // Code-masked text has the same line count; a line whose masked version is
  // blank while the raw line is not sits inside a fenced code block and is a
  // literal code sample, so the per-line content rules must skip it.
  const maskedLines = maskLatexCodeSegments(source.replace(/\r\n/g, "\n")).text.split("\n");

  const errors = [];
  const warnings = [];
  const rules = resolveValidationRules(snapshot);

  validateExecutableRawHtml(source, errors);

  if (rules.trueLatex) {
    validateUnbalancedDollarSigns(source, rules.trueLatex, errors, warnings);
    validateUnbalancedLatexDelimiters(source, rules.trueLatex, errors, warnings);
    validateLeakingDollarLines(source, rules.trueLatex, errors, warnings);
    validateStrictKatex(source, rules.trueLatex, errors, warnings);
  }

  const choiceRule = rules.choiceAnswer ?? CHOICE_ANSWER_RULE;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (maskedLines[index] === "" && line.trim() !== "") {
      continue;
    }
    const lineNumber = index + 1;

    validateChoiceLine(line, lineNumber, choiceRule, errors, warnings);
    if (rules.questionLead) {
      validateOrphanQuestionLead(lines, line, lineNumber, rules.questionLead, errors, warnings);
    }
    if (maskedLines[index] !== "" && /^\s*\d{1,3}[.．、]?\s*$/u.test(line)) {
      addRuleFinding(
        choiceRule,
        `Line ${lineNumber}: question number must stay on the first line with its answer.`,
        errors,
        warnings
      );
    }
    if (rules.trueLatex) {
      validateBacktickWrappedMath(line, lineNumber, rules.trueLatex, errors, warnings);
    }
  }

  const lintFindings = runAnswerLintRules(source);
  for (const finding of lintFindings) {
    const formatted = `[${finding.ruleId}] Line ${finding.line}: ${finding.message} (Hint: ${finding.fixHint})`;
    if (options.strictLint && finding.severity === "error") {
      errors.push(formatted);
    } else {
      warnings.push(formatted);
    }
  }

  // profile IS snapshot.activeProfile (compile backfills answerRules from
  // layout), so the snapshot.profiles lookup below only re-reads the same
  // object; a mismatch there is a compile bug, not a case to paper over.
  validateLineLengths(
    lines,
    profile.answerRules?.maxPlainTextCjkPerLine
      ?? profile.layout?.plainTextCjkMax
      ?? 24,
    warnings
  );

  if (warnings.length > 0) {
    console.warn(`Warnings (${warnings.length}):`);
    for (const warning of warnings) {
      console.warn(`- ${warning}`);
    }
  }

  if (errors.length > 0) {
    console.error(`Errors (${errors.length}):`);
    for (const error of errors) {
      console.error(`- ${error}`);
    }
    process.exit(1);
  }

  console.log(`Validation passed for ${path.basename(inputPath)} with profile "${profile.name}".`);
}

if (isDirectInvocation(import.meta.url)) {
  main();
}
