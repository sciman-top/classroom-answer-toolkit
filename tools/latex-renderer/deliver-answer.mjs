import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { writeTextFileAtomic } from "../atomic-write.mjs";
import { removePathRecursive } from "../safe-remove.mjs";
import { fail, parseArgvFlags, readJsonFile, readJsonFileIfExists, repositoryRoot as repoRoot, sha256File } from "../shared.mjs";
import { resolveLocalBrowserPath } from "./lib/browser-candidates.mjs";
import { makeRenderTempHtmlPath, makeReviewOutputDir } from "./lib/pdf-output-path.mjs";
import { getDefaultSubjectPackName, getSnapshotActiveProfile, loadRequiredResolvedSnapshot, resolveSnapshotPath } from "./lib/runtime-config.mjs";
import { runCleanup } from "./cleanup-answer-artifacts.mjs";
import { validateDeliveryManifest } from "./validate-delivery-manifest.mjs";
import { compileResolvedSnapshot } from "../rule-compiler/merge-rules.mjs";

const toolDir = path.dirname(fileURLToPath(import.meta.url));
const packageJsonPath = path.join(toolDir, "package.json");
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
const packageName = packageJson.name ?? "classroom-toolkit-latex-renderer";

const usage = `Usage:
  npm --prefix tools/latex-renderer run deliver -- <answer.md> [output.pdf] [--profile classroom|compact] [--snapshot-path <snapshot.json>] [--keep-review] [--review-scale 2] [--strict-lint] [--skip-validate] [--force]

Examples:
  npm --prefix tools/latex-renderer run deliver -- "<答案.md>"
  npm --prefix tools/latex-renderer run deliver -- "<答案.md>" --keep-review

Behavior:
  1. Render the answer Markdown to PDF.
  2. Render the answer PDF into review page images for visual QA.
  3. Copy the review set beside the PDF as <pdf-base>.review for archival.
  4. If both steps succeed, automatically clean transient artifacts unless you keep them.
  5. If any step fails, keep all temporary artifacts for debugging.
  An existing delivery at the target PDF is only replaced silently when the
  input Markdown bytes are unchanged; a different input requires --force.
`;

function resolveToolScript(scriptFileName) {
  return path.isAbsolute(scriptFileName)
    ? scriptFileName
    : path.resolve(toolDir, scriptFileName);
}

function parseArgs(argv) {
  return parseArgvFlags(argv, {
    stringFlags: {
      profile: true,
      "snapshot-path": "snapshotPath",
      "review-scale": "reviewScale",
      "subject-pack": true
    },
    booleanFlags: {
      "keep-review": "keepReview",
      "strict-lint": "strictLint",
      "skip-validate": "skipValidate",
      force: "force"
    },
    defaults: {
      profile: null,
      snapshotPath: null,
      keepReview: false,
      strictLint: false,
      reviewScale: "2",
      skipValidate: false,
      force: false,
      subjectPack: getDefaultSubjectPackName()
    },
    help: true,
    unknownFlag: "positional",
    positional: true
  });
}

const childStepTimeoutMs = 10 * 60 * 1000;

// Thrown when a child step exits non-zero so the shared browser (if any) can
// be closed by main's finally before the process exits with the same code the
// direct process.exit used to produce.
class DeliveryStepError extends Error {
  constructor(scriptFileName, status, signal) {
    const timedOut = signal === "SIGTERM" && status === null;
    super(
      `${scriptFileName} terminated by signal ${signal}`
      + `${timedOut ? ` (step exceeded ${childStepTimeoutMs / 60000} minutes)` : ""}.`
      + (status !== null ? ` (exit ${status})` : ""));
    this.name = "DeliveryStepError";
    this.stepExitCode = typeof status === "number" ? status : 2;
  }
}

// Asynchronous on purpose: the shared browser server lives in this process,
// and a synchronous spawn would freeze this event loop so connected steps
// could never finish their WebSocket handshake. The promise resolves with the
// same {status, signal} shape spawnSync produced so error reporting is
// unchanged; each caller awaits.
function runNodeScript(scriptFileName, scriptArgs, extraEnv = null) {
  const filteredArgs = scriptArgs.filter((value) => value !== undefined && value !== null && value !== "");
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [resolveToolScript(scriptFileName), ...filteredArgs],
      {
        cwd: toolDir,
        stdio: "inherit",
        env: {
          ...process.env,
          INIT_CWD: repoRoot,
          ...extraEnv
        }
      }
    );

    let settled = false;
    const timeout = setTimeout(() => {
      settled = true;
      child.kill("SIGTERM");
      reject(new DeliveryStepError(scriptFileName, null, "SIGTERM"));
    }, childStepTimeoutMs);

    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      reject(error);
    });
    child.on("exit", (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      resolve({ status: code, signal });
    });
  }).then((result) => {
    if (result.status !== 0 || result.signal) {
      throw new DeliveryStepError(scriptFileName, result.status, result.signal);
    }
  });
}

function makeDeliveryManifestPath(pdfPath) {
  return path.resolve(
    path.dirname(pdfPath),
    `${path.basename(pdfPath, path.extname(pdfPath))}.delivery-manifest.json`
  );
}

function makeDeliverySnapshotPath(pdfPath) {
  return path.resolve(
    path.dirname(pdfPath),
    `${path.basename(pdfPath, path.extname(pdfPath))}.snapshot.json`
  );
}

function makeDeliveryReviewPath(pdfPath) {
  return path.resolve(
    path.dirname(pdfPath),
    `${path.basename(pdfPath, path.extname(pdfPath))}.review`
  );
}

async function main() {
  const { positional, options } = parseArgs(process.argv.slice(2));
  const callerCwd = process.env.INIT_CWD || process.cwd();

  if (options.help) {
    console.log(usage);
    process.exit(0);
  }

  if (positional.length < 1 || positional.length > 2) {
    fail(usage);
  }

  // Positionals follow the render/validate CLIs: resolved against the caller's
  // CWD (INIT_CWD under npm), not the tool's repo. Internal callers pass
  // absolute paths and are unaffected.
  const inputPath = path.resolve(callerCwd, positional[0]);
  const outputPath = positional[1]
    ? path.resolve(callerCwd, positional[1])
    : path.resolve(
        path.dirname(inputPath),
        path.basename(inputPath).replace(/\.md$/i, ".pdf")
      );

  if (!fs.existsSync(inputPath)) {
    fail(`Answer Markdown not found: ${inputPath}`);
  }

  if (!/\.md$/i.test(inputPath)) {
    fail(`Expected a Markdown answer file: ${inputPath}`);
  }

  if (!/\.pdf$/i.test(outputPath)) {
    fail(`Expected a PDF output file: ${outputPath}`);
  }

  // Fail closed before any destructive step: a delivery manifest beside the
  // target PDF means a real delivery lives there. Re-rendering the same input
  // bytes is an idempotent refresh and stays allowed; anything else (wrong
  // output argument, another Markdown copied onto the same name) would
  // silently replace the bound PDF, review set, snapshot, and manifest, so it
  // must be confirmed with --force.
  const existingDeliveryManifestPath = makeDeliveryManifestPath(outputPath);
  if (!options.force && fs.existsSync(existingDeliveryManifestPath) && fs.existsSync(outputPath)) {
    const existingManifest = readJsonFileIfExists(existingDeliveryManifestPath);
    const existingInputSha256 = existingManifest?.integrity?.input?.sha256;
    if (typeof existingInputSha256 !== "string"
        || existingInputSha256 !== sha256File(inputPath)) {
      fail(
        `Refusing to replace the existing delivery at ${outputPath}: `
        + (typeof existingInputSha256 === "string"
          ? "its manifest was built from different input bytes"
          : `its manifest at ${existingDeliveryManifestPath} has no readable input integrity`)
        + `. Re-run with --force to replace it intentionally.`,
        1
      );
    }
  }

  const reviewOutputDir = makeReviewOutputDir(repoRoot, outputPath);
  const snapshotPath = resolveSnapshotPath(options.snapshotPath, {
    subjectPack: options.subjectPack,
    profile: options.profile,
    callerCwd
  });
  const compileProfile = options.profile ?? "classroom";

  if (!options.snapshotPath) {
    console.log(`[${packageName}] compile-snapshot`);
    await runNodeScript(path.join("..", "rule-compiler", "compile-snapshot.mjs"), [
      "--subject-pack",
      options.subjectPack,
      "--profile",
      compileProfile,
      "--out",
      path.relative(repoRoot, snapshotPath)
    ]);
  } else {
    console.log(`[${packageName}] reuse snapshot`);
  }

  if (!fs.existsSync(snapshotPath)) {
    fail(`Resolved snapshot not found: ${snapshotPath}`);
  }

  const snapshot = loadRequiredResolvedSnapshot(snapshotPath);
  const finalExtensions = snapshot.delivery?.rules?.finalDeliverables;
  if (!Array.isArray(finalExtensions) || !finalExtensions.includes(".pdf")) {
    fail(`Snapshot delivery rules do not permit .pdf: ${snapshotPath}`);
  }
  if (Array.isArray(snapshot.delivery?.rules?.forbiddenFinalArtifacts)
      && snapshot.delivery.rules.forbiddenFinalArtifacts.includes(".pdf")) {
    fail(`Snapshot delivery rules forbid .pdf: ${snapshotPath}`);
  }
  const activeProfile = getSnapshotActiveProfile(snapshot, options.profile);
  const profileName = activeProfile.name;
  if (options.snapshotPath
      && (options.subjectPack !== snapshot.subjectPack?.assetId
        || (options.profile !== null && options.profile !== profileName))) {
    fail(`Snapshot pack/profile does not match the requested delivery: ${options.subjectPack}/${options.profile ?? profileName}`);
  }
  const snapshotSubjectPack = snapshot.subjectPack?.assetId;
  if (typeof snapshotSubjectPack !== "string" || snapshotSubjectPack.trim().length === 0) {
    fail(`Resolved snapshot is missing subjectPack.assetId: ${snapshotPath}`);
  }

  const deliverySnapshotPath = makeDeliverySnapshotPath(outputPath);
  const deliveryManifestPath = makeDeliveryManifestPath(outputPath);

  if (!options.skipValidate) {
    console.log(`[${packageName}] validate: ${path.relative(repoRoot, inputPath)}`);
    await runNodeScript("validate-answer-markdown.mjs", [
      path.relative(repoRoot, inputPath),
      "--subject-pack",
      snapshotSubjectPack,
      "--profile",
      profileName,
      "--snapshot",
      path.relative(repoRoot, snapshotPath),
      options.strictLint ? "--strict-lint" : ""
    ]);
  }

  // One browser cold start serves both render and review: the endpoint is
  // passed through the env hook both steps already consume, and the host owns
  // the browser lifetime (connected steps close only their own pages). An
  // externally provided endpoint is honored instead of launching a second one.
  const externalBrowserEndpoint = process.env.CLASSROOM_TOOLKIT_BROWSER_WS_ENDPOINT?.trim() || null;
  let sharedBrowserServer = null;
  let browserEnv;
  if (externalBrowserEndpoint) {
    browserEnv = {};
  } else {
    const browserPath = resolveLocalBrowserPath();
    if (!browserPath) {
      fail("No local Chromium, Chrome, or Edge executable found for PDF rendering.", 3);
    }
    // launchServer (not launch): connectable steps need a ws endpoint, and the
    // eval pipeline already shares its browser this way.
    sharedBrowserServer = await chromium.launchServer({
      executablePath: browserPath,
      headless: true
    });
    browserEnv = { CLASSROOM_TOOLKIT_BROWSER_WS_ENDPOINT: sharedBrowserServer.wsEndpoint() };
  }

  try {
    console.log(`[${packageName}] render: ${path.relative(repoRoot, inputPath)}`);
    await runNodeScript("render-md-latex.mjs", [
      path.relative(repoRoot, inputPath),
      path.relative(repoRoot, outputPath),
      "--subject-pack",
      snapshotSubjectPack,
      "--profile",
      profileName,
      "--snapshot",
      path.relative(repoRoot, snapshotPath)
    ], browserEnv);

    console.log(`[${packageName}] review: ${path.relative(repoRoot, outputPath)}`);
    removePathRecursive(reviewOutputDir);
    await runNodeScript("review-source-pdf.mjs", [
      path.relative(repoRoot, outputPath),
      "--out",
      path.relative(repoRoot, reviewOutputDir),
      "--scale",
      options.reviewScale
    ], browserEnv);
  } finally {
    if (sharedBrowserServer) {
      await sharedBrowserServer.close().catch(() => {});
    }
  }

  // The repository-local review directory is a transient debugging surface.
  // Keep a delivery-owned copy beside the PDF so archives remain self-contained.
  const deliveryReviewDir = makeDeliveryReviewPath(outputPath);
  removePathRecursive(deliveryReviewDir);
  // On Windows, Node's synchronous recursive copy can terminate the process
  // with STATUS_STACK_BUFFER_OVERRUN for real delivery paths containing CJK
  // names. The asynchronous implementation copies the same tree safely.
    await fsp.cp(reviewOutputDir, deliveryReviewDir, { recursive: true });

  console.log(`[${packageName}] cleanup`);
  if (snapshot.delivery?.rules?.cleanupAfterSuccessfulDeliver !== false) {
    // In-process: the CLI wrapper only adds argv parsing around runCleanup,
    // and each avoided child spawn saves a Node cold start per delivery.
    runCleanup({
      dryRun: false,
      keepReview: true,
      // This delivery did not create the repository-wide OCR workspace; it
      // may belong to another run and must not be removed here.
      keepOcr: true,
      extraPaths: options.keepReview ? [] : [path.relative(repoRoot, reviewOutputDir)]
    });
    if (!options.keepReview) {
      const reviewRoot = path.join(repoRoot, ".pdf-review");
      if (fs.existsSync(reviewRoot) && fs.readdirSync(reviewRoot).length === 0) {
        removePathRecursive(reviewRoot);
      }
    }
  } else {
    console.log(`[${packageName}] cleanup skipped by runtime config`);
  }

  const reviewManifestPath = path.join(deliveryReviewDir, "manifest.json");
  // Written only after validate/render/review/cleanup all succeeded: an earlier
  // write would leave an orphan delivery snapshot when a later step fails.
  // Snapshot SHA-256 identifies bytes, not just semantic content. Compile a
  // fresh delivery-only snapshot after `generatedAt` was allocated; otherwise
  // reusing a caller's snapshot-path can leave the manifest hash stale.
  // A caller-provided snapshot is the exact version to validate and deliver;
  // recompiling without its custom input paths can silently substitute the
  // default subject pack. The copied bytes are what get hashed in the manifest.
  const deliverySnapshot = options.snapshotPath
    ? loadRequiredResolvedSnapshot(snapshotPath)
    : compileResolvedSnapshot({
        subjectPack: options.subjectPack,
        profileName: profileName
      });
  writeTextFileAtomic(deliverySnapshotPath, `${JSON.stringify(deliverySnapshot, null, 2)}\n`);
  console.log(`[${packageName}] write-delivery-manifest`);
  const manifestArguments = [
    "--input",
    path.relative(repoRoot, inputPath),
    "--output",
    path.relative(repoRoot, outputPath),
    "--snapshot-path",
    path.relative(repoRoot, deliverySnapshotPath),
    "--review-dir",
    path.relative(repoRoot, deliveryReviewDir),
    "--review-manifest",
    path.relative(repoRoot, reviewManifestPath),
    "--review-scale",
    options.reviewScale
  ];
  // A forced replacement must also refresh the packaged input copy and any
  // answer-graphic assets staged by the previous delivery.
  if (options.force) {
    manifestArguments.push("--force");
  }
  await runNodeScript("write-delivery-manifest.mjs", manifestArguments);
  console.log(`[${packageName}] validate-delivery-manifest`);
  // In-process validation avoids one extra Node cold start while using the
  // exact manifest and validator emitted by the renderer above.
  const validationErrors = validateDeliveryManifest(
    readJsonFile(deliveryManifestPath),
    deliveryManifestPath
  );
  if (validationErrors.length > 0) {
    fail(`Delivery manifest validation failed for ${deliveryManifestPath}:\n${validationErrors.map((error) => `- ${error}`).join("\n")}`, 1);
  }
  console.log(`Validated delivery manifest: ${deliveryManifestPath}`);

  console.log(`[${packageName}] deliver complete: ${path.relative(repoRoot, outputPath)}`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  // A failed child step keeps its original exit code; anything else is a
  // generic deliver failure.
  process.exit(typeof error?.stepExitCode === "number" ? error.stepExitCode : 2);
}
