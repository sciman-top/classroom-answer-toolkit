import fs from "node:fs";
import path from "node:path";
import { validateAnswerIR } from "./schema.mjs";
import { verifyAnswerIRCalculations } from "./physics-calc-verifier.mjs";
import { renderAnswerIRToMarkdown } from "./render-ir-to-md.mjs";
import { runAnswerLintRules } from "../latex-renderer/lib/answer-lint-rules.mjs";
import { findStrictKatexErrors } from "../latex-renderer/validate-answer-markdown.mjs";
import { fail, isDirectInvocation, parseArgvFlags } from "../shared.mjs";

const usage = `Usage:
  node tools/answer-kernel/compile-ir.mjs <answer-ir.json> --out-md <answer.md> [--frac-style frac|dfrac] [--review-out <queue.json>] [--allow-warnings]

Compiles a canonical AnswerIR v2.0 file deterministically into Markdown, runs
arithmetic/dimensional checks, strict Lint rules, and KaTeX verification.
`;

function parseArgs(argv) {
  return parseArgvFlags(argv, {
    stringFlags: {
      "out-md": "outMd",
      "frac-style": "fracStyle",
      "review-out": "reviewOut"
    },
    booleanFlags: {
      "allow-warnings": "allowWarnings"
    },
    defaults: {
      outMd: null,
      fracStyle: "frac",
      reviewOut: null,
      allowWarnings: false
    },
    help: true,
    unknownFlag: "positional",
    positional: true
  });
}

export function compileAnswerIR(ir, { fracStyle = "frac" } = {}) {
  const schemaErrors = validateAnswerIR(ir);
  if (schemaErrors.length > 0) {
    return {
      ok: false,
      errors: schemaErrors.map((m) => ({ ruleId: "schema.invalid", severity: "error", message: m })),
      warnings: [],
      markdown: "",
      reviewQueue: []
    };
  }

  const calcFindings = verifyAnswerIRCalculations(ir);
  const { markdown, reviewQueue } = renderAnswerIRToMarkdown(ir, { fracStyle });
  const lintFindings = runAnswerLintRules(markdown);
  const katexErrors = findStrictKatexErrors(markdown).map((e) => ({
    ruleId: "katex.strict-error",
    severity: "error",
    line: e.lineNumber,
    message: e.message
  }));

  const all = [...calcFindings, ...lintFindings, ...katexErrors];
  const errors = all.filter((f) => f.severity === "error");
  const warnings = all.filter((f) => f.severity !== "error");

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    markdown,
    reviewQueue
  };
}

function main() {
  const { positional, options } = parseArgs(process.argv.slice(2));
  if (options.help || !positional[0]) {
    console.log(usage);
    process.exit(options.help ? 0 : 1);
  }

  const callerCwd = process.env.INIT_CWD || process.cwd();
  const inputPath = path.resolve(callerCwd, positional[0]);
  if (!fs.existsSync(inputPath)) {
    fail(`AnswerIR file not found: ${inputPath}`);
  }

  const ir = JSON.parse(fs.readFileSync(inputPath, "utf8"));
  const result = compileAnswerIR(ir, { fracStyle: options.fracStyle });

  if (result.warnings.length > 0) {
    console.warn(`Warnings (${result.warnings.length}):`);
    for (const w of result.warnings) {
      console.warn(`- [${w.ruleId}] ${w.message}`);
    }
  }

  if (!result.ok) {
    console.error(`Errors (${result.errors.length}):`);
    for (const e of result.errors) {
      console.error(`- [${e.ruleId}] ${e.message}`);
    }
    process.exit(1);
  }

  if (options.outMd) {
    const outPath = path.resolve(callerCwd, options.outMd);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, result.markdown, "utf8");
    console.log(`Compiled Markdown written to ${outPath}`);
  } else {
    process.stdout.write(result.markdown);
  }

  if (options.reviewOut) {
    const reviewPath = path.resolve(callerCwd, options.reviewOut);
    fs.mkdirSync(path.dirname(reviewPath), { recursive: true });
    fs.writeFileSync(reviewPath, JSON.stringify({
      generatedAt: new Date().toISOString(),
      sourceIr: inputPath,
      reviewCount: result.reviewQueue.length,
      items: result.reviewQueue
    }, null, 2) + "\n", "utf8");
  }
}

if (isDirectInvocation(import.meta.url)) {
  main();
}
