import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAnswerLintRules } from "./lib/answer-lint-rules.mjs";
import { findStrictKatexErrors } from "./validate-answer-markdown.mjs";
import { isDirectInvocation } from "../shared.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

function walkMarkdownFiles(dir, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdownFiles(full, results);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      results.push(full);
    }
  }
  return results;
}

function classifyAnswerFile(relPath) {
  const name = path.basename(relPath);
  if (/^README\.md$/i.test(name)) return null;
  if (/比对报告|差异|diff|audit|findings|report|验收/i.test(name)) return null;
  if (/盲答|候选/i.test(name)) return "blind";
  if (/参考答案|答案/i.test(name)) {
    return relPath.startsWith("正式交付") ? "delivered" : "archive-answer";
  }
  return null;
}

export function scanArchiveLint(rootDir = repoRoot) {
  const dirs = [
    path.join(rootDir, "正式交付"),
    path.join(rootDir, "交付过程归档")
  ];
  const files = dirs.flatMap((d) => walkMarkdownFiles(d));

  const buckets = {
    delivered: { files: 0, filesWithHits: 0, totalFindings: 0, byRule: {}, details: [] },
    blind: { files: 0, filesWithHits: 0, totalFindings: 0, byRule: {}, details: [] },
    "archive-answer": { files: 0, filesWithHits: 0, totalFindings: 0, byRule: {}, details: [] }
  };

  for (const fullPath of files) {
    const relPath = path.relative(rootDir, fullPath).replace(/\\/g, "/");
    const bucketKey = classifyAnswerFile(relPath);
    if (!bucketKey) continue;

    const source = fs.readFileSync(fullPath, "utf8");
    const lintFindings = runAnswerLintRules(source);
    const katexErrors = findStrictKatexErrors(source).map((e) => ({
      ruleId: "katex.strict-error",
      severity: "error",
      line: e.lineNumber,
      excerpt: e.message.slice(0, 60),
      message: e.message,
      fixHint: "修复 LaTeX 语法或用 \\text{} 包裹中文。"
    }));
    const combined = [...lintFindings, ...katexErrors];

    const bucket = buckets[bucketKey];
    bucket.files += 1;
    if (combined.length > 0) {
      bucket.filesWithHits += 1;
      bucket.totalFindings += combined.length;
      for (const f of combined) {
        bucket.byRule[f.ruleId] = (bucket.byRule[f.ruleId] || 0) + 1;
      }
      bucket.details.push({ file: relPath, count: combined.length, findings: combined });
    }
  }

  return buckets;
}

function main() {
  const asJson = process.argv.includes("--json");
  const report = scanArchiveLint(repoRoot);

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  for (const [key, label] of [
    ["delivered", "正式交付（成品答案）"],
    ["blind", "交付过程归档（盲答候选）"],
    ["archive-answer", "交付过程归档（过程答案）"]
  ]) {
    const b = report[key];
    console.log(`\n=== ${label} ===`);
    console.log(`扫描文件: ${b.files} | 命中文件: ${b.filesWithHits} | 总命中条数: ${b.totalFindings}`);
    const rules = Object.entries(b.byRule).sort((a, c) => c[1] - a[1]);
    if (rules.length > 0) {
      console.log("按规则统计:");
      for (const [ruleId, count] of rules) {
        console.log(`  - ${ruleId}: ${count}`);
      }
    }
  }
}

if (isDirectInvocation(import.meta.url)) {
  main();
}
