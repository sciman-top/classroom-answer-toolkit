import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanArchiveLint } from "../latex-renderer/lint-archive-report.mjs";
import { isDirectInvocation } from "../shared.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

export function buildArchiveScorecard(rootDir = repoRoot) {
  const raw = scanArchiveLint(rootDir);
  const summarize = (bucket) => {
    let errorFiles = 0;
    let totalErrors = 0;
    let totalWarnings = 0;
    for (const d of bucket.details) {
      const errs = d.findings.filter((f) => f.severity === "error");
      const warns = d.findings.filter((f) => f.severity !== "error");
      if (errs.length > 0) errorFiles += 1;
      totalErrors += errs.length;
      totalWarnings += warns.length;
    }
    const errorCleanRate = bucket.files > 0
      ? Number((((bucket.files - errorFiles) / bucket.files) * 100).toFixed(1))
      : 100;
    return {
      files: bucket.files,
      errorCleanFiles: bucket.files - errorFiles,
      errorCleanRatePct: errorCleanRate,
      totalErrors,
      totalWarnings,
      byRule: bucket.byRule
    };
  };

  return {
    generatedAt: new Date().toISOString(),
    delivered: summarize(raw.delivered),
    blind: summarize(raw.blind),
    archiveAnswer: summarize(raw["archive-answer"])
  };
}

function main() {
  const scorecard = buildArchiveScorecard(repoRoot);
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(scorecard, null, 2));
    return;
  }
  console.log("# Offline Answer Regression Scorecard");
  console.log(`Generated: ${scorecard.generatedAt}\n`);
  for (const [label, s] of [
    ["正式交付 (delivered)", scorecard.delivered],
    ["盲答候选 (blind)", scorecard.blind],
    ["过程答案 (archiveAnswer)", scorecard.archiveAnswer]
  ]) {
    console.log(`## ${label}`);
    console.log(`- Files: ${s.files} | Error-free: ${s.errorCleanFiles}/${s.files} (${s.errorCleanRatePct}%)`);
    console.log(`- Hard errors: ${s.totalErrors} | Typography warnings: ${s.totalWarnings}`);
    const topRules = Object.entries(s.byRule).sort((a, b) => b[1] - a[1]);
    if (topRules.length > 0) {
      console.log(`- Rules: ${topRules.map(([k, v]) => `${k}=${v}`).join(", ")}`);
    }
    console.log("");
  }
}

if (isDirectInvocation(import.meta.url)) {
  main();
}
