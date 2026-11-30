import { spawnSync } from "node:child_process";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync, zipSync } from "fflate";
import { mapInlineMath, maskLatexCodeSegments } from "./lib/inline-math.mjs";
import { isDirectInvocation, parseArgvFlags } from "../shared.mjs";
import { renameWithRetry } from "../atomic-write.mjs";

// Exports an answer Markdown file to DOCX with native Word (OMML) equations via
// pandoc. The PDF renderer keeps LaTeX math through KaTeX; pandoc converts the
// same LaTeX math regions into OMML, so the DOCX shows real Word equations with
// the same content as the delivered Markdown and PDF. Controlled answer graphics
// (`<!-- answer-graphic: path/to/placement.json -->`) are expanded into native
// pandoc width-constrained images and kept together with their lead-in question
// paragraph via `<w:keepNext/>`.

const PANDOC_MIN_MAJOR = 3;
const DEFAULT_REFERENCE = path.join(path.dirname(fileURLToPath(import.meta.url)), "assets", "docx-reference-classroom.docx");
const PLACEMENT_MODE_WIDTH_MM = {
  "inline-small": 72,
  "inline-medium": 115,
  "inline-large": 145,
  "full-width": 148
};
// Mirrors replaceMath in render-md-latex.mjs: code fences and inline code are
// masked first (pandoc renders them verbatim, never as math), display math is
// masked next, the `\(...\)` inline form is masked the same way its
// normalization would consume it, then the shared inline scanner counts the
// remaining `$...$` regions.
export function countMathRegions(markdown) {
  let regions = 0;
  const mask = () => {
    regions += 1;
    return " ";
  };
  let text = maskLatexCodeSegments(markdown).text;
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, mask);
  text = text.replace(/\\\[([\s\S]+?)\\\]/g, mask);
  text = text.replace(/\\\([\s\S]+?\\\)/g, mask);
  mapInlineMath(text, () => {
    regions += 1;
    return " ";
  });
  return regions;
}

function readDocumentXml(docxPath) {
  const files = unzipSync(fs.readFileSync(docxPath));
  const documentXml = files["word/document.xml"];
  if (!documentXml) {
    throw new Error(`word/document.xml missing from ${docxPath}; not a valid DOCX.`);
  }
  return Buffer.from(documentXml).toString("utf8");
}

function countOmathElements(documentXml) {
  return (documentXml.match(/<m:oMath(?:\s|>)/g) ?? []).length;
}

function countDrawingElements(documentXml) {
  return (documentXml.match(/<w:drawing(?:\s|>)/g) ?? []).length;
}

export function expandAnswerGraphicMarkersForDocx(markdown, markdownPath) {
  const sourceDir = path.dirname(path.resolve(markdownPath));
  let graphicCount = 0;
  const expanded = markdown.replace(/<!--\s*answer-graphic:\s*(.+?)\s*-->/g, (_match, placementRel) => {
    const placementPath = path.resolve(sourceDir, placementRel.trim());
    if (!fs.existsSync(placementPath)) {
      throw new Error(`Answer graphic placement file not found: ${placementPath}`);
    }
    const placement = JSON.parse(fs.readFileSync(placementPath, "utf8"));
    if (placement?.kind !== "placed-answer-graphic") {
      throw new Error(`Unsupported answer graphic placement kind in ${placementPath}`);
    }
    const previewPath = placement.previewPath
      ? path.resolve(path.dirname(placementPath), placement.previewPath)
      : null;
    if (!previewPath || !fs.existsSync(previewPath)) {
      throw new Error(`Answer graphic preview not found: ${previewPath ?? "<missing previewPath>"}`);
    }
    const mode = String(placement.placementMode ?? "inline-medium").trim().toLowerCase();
    const numericWidth = Number(placement.figureWidthMm);
    const widthMm = Number.isFinite(numericWidth) && numericWidth > 0
      ? Math.min(numericWidth, 148)
      : (PLACEMENT_MODE_WIDTH_MM[mode] ?? 115);
    const altText = String(placement.graphicId || placement.questionRef || "answer graphic").replace(/[\[\]]/g, "");
    const normalizedPath = previewPath.replace(/\\/g, "/");
    graphicCount += 1;
    return `\n\n![${altText}](<${normalizedPath}>){width=${widthMm}mm}\n\n`;
  });
  return { expanded, graphicCount };
}

function countMarkdownImages(markdown) {
  const masked = maskLatexCodeSegments(markdown).text;
  return (masked.match(/!\[[^\]]*\]\([^)]+\)/g) ?? []).length;
}

function applyKeepNextBeforeGraphicParagraphs(docxPath) {
  const files = unzipSync(fs.readFileSync(docxPath));
  const rawDoc = files["word/document.xml"];
  if (!rawDoc) {
    return;
  }
  const xml = Buffer.from(rawDoc).toString("utf8");
  const paragraphPattern = /<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
  const paragraphs = [];
  let match;
  while ((match = paragraphPattern.exec(xml)) !== null) {
    paragraphs.push({ start: match.index, end: match.index + match[0].length, text: match[0] });
  }
  if (paragraphs.length < 2) {
    return;
  }

  const patches = new Map();
  for (let i = 1; i < paragraphs.length; i += 1) {
    if (!/<w:drawing(?:\s|>)/.test(paragraphs[i].text)) {
      continue;
    }
    const prev = paragraphs[i - 1];
    if (/<w:keepNext\b/.test(prev.text) || /<w:drawing(?:\s|>)/.test(prev.text)) {
      continue;
    }
    let updatedPrev;
    if (/<w:pPr(?:\s[^>]*)?>/.test(prev.text)) {
      updatedPrev = prev.text.replace(/<w:pPr(?:\s[^>]*)?>/, (open) => `${open}<w:keepNext/>`);
    } else {
      updatedPrev = prev.text.replace(/^(<w:p(?:\s[^>]*)?>)/, "$1<w:pPr><w:keepNext/></w:pPr>");
    }
    patches.set(i - 1, updatedPrev);
  }

  if (patches.size === 0) {
    return;
  }

  let rebuilt = "";
  let cursor = 0;
  for (let i = 0; i < paragraphs.length; i += 1) {
    const item = paragraphs[i];
    rebuilt += xml.slice(cursor, item.start);
    rebuilt += patches.get(i) ?? item.text;
    cursor = item.end;
  }
  rebuilt += xml.slice(cursor);

  files["word/document.xml"] = new TextEncoder().encode(rebuilt);
  fs.writeFileSync(docxPath, zipSync(files, { level: 9 }));
}

function resolvePandoc() {
  const probe = spawnSync("pandoc", ["--version"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  if (probe.error || probe.status !== 0) {
    throw new Error(
      "pandoc was not found on PATH. Install pandoc 3+ (winget install --id JohnMacFarlane.Pandoc) "
      + "or set PATH to its location; it converts LaTeX math into native OMML equations."
    );
  }
  const versionLine = probe.stdout.split("\n", 1)[0] ?? "";
  const major = Number.parseInt(versionLine.replace(/^pandoc(?:\.exe)?\s+v?/, ""), 10);
  if (!Number.isFinite(major) || major < PANDOC_MIN_MAJOR) {
    throw new Error(`pandoc ${versionLine.trim()} is too old; pandoc ${PANDOC_MIN_MAJOR}+ is required.`);
  }
  return versionLine.trim();
}

export function exportAnswerDocx({ markdownPath, outputPath, verify = true, reference = DEFAULT_REFERENCE }) {
  if (!fs.existsSync(markdownPath)) {
    throw new Error(`Answer Markdown not found: ${markdownPath}`);
  }
  const resolvedOutput = outputPath ?? path.join(
    path.dirname(markdownPath),
    `${path.basename(markdownPath, path.extname(markdownPath))}.docx`
  );
  if (path.resolve(resolvedOutput).toLowerCase() === path.resolve(markdownPath).toLowerCase()
      || (reference && path.resolve(resolvedOutput).toLowerCase() === path.resolve(reference).toLowerCase())) {
    throw new Error("DOCX output must not overwrite the Markdown input or reference template.");
  }
  const pandocVersion = resolvePandoc();
  fs.mkdirSync(path.dirname(path.resolve(resolvedOutput)), { recursive: true });
  const temporaryOutput = path.join(path.dirname(path.resolve(resolvedOutput)), `.classroom-docx-${crypto.randomUUID()}.docx`);
  const sourceMarkdown = fs.readFileSync(markdownPath, "utf8");
  const { expanded: expandedMarkdown, graphicCount } = expandAnswerGraphicMarkersForDocx(sourceMarkdown, markdownPath);
  const temporaryMarkdown = graphicCount > 0
    ? path.join(path.dirname(path.resolve(resolvedOutput)), `.classroom-docx-${crypto.randomUUID()}.md`)
    : null;
  if (temporaryMarkdown) {
    fs.writeFileSync(temporaryMarkdown, expandedMarkdown, "utf8");
  }

  const args = [
    "--from", "markdown+tex_math_dollars+tex_math_single_backslash+link_attributes",
    "--to", "docx",
    "--resource-path", path.dirname(markdownPath),
    "--output", temporaryOutput
  ];
  if (reference) {
    if (!fs.existsSync(reference)) {
      throw new Error(`DOCX reference template not found: ${reference}. Run: npm --prefix tools/latex-renderer run build:docx-reference`);
    }
    args.push("--reference-doc", reference);
  }
  args.push(temporaryMarkdown ?? markdownPath);
  let mathReport;
  let imageReport;
  try {
    const run = spawnSync("pandoc", args, { encoding: "utf8", windowsHide: true, timeout: 120_000 });
    if (run.error) {
      throw new Error(`Failed to launch pandoc: ${run.error.message}`);
    }
    if (run.status !== 0) {
      throw new Error(`pandoc exited with status ${run.status}: ${run.stderr.trim()}`);
    }

    applyKeepNextBeforeGraphicParagraphs(temporaryOutput);

    if (verify) {
      const documentXml = readDocumentXml(temporaryOutput);
      const expected = countMathRegions(expandedMarkdown);
      const actual = countOmathElements(documentXml);
      if (actual !== expected) {
        throw new Error(
          `DOCX math verification failed for ${path.basename(resolvedOutput)}: `
          + `Markdown has ${expected} math region(s) but DOCX contains ${actual} m:oMath element(s). `
          + "A delimiter pandoc could not parse would leak literal LaTeX into the DOCX."
        );
      }
      mathReport = { expected, actual };

      const expectedImages = countMarkdownImages(expandedMarkdown);
      const actualImages = countDrawingElements(documentXml);
      if (actualImages < expectedImages) {
        throw new Error(
          `DOCX image verification failed for ${path.basename(resolvedOutput)}: `
          + `Markdown has ${expectedImages} image(s) but DOCX contains ${actualImages} w:drawing element(s).`
        );
      }
      imageReport = { expected: expectedImages, actual: actualImages, controlledGraphics: graphicCount };
    }
    renameWithRetry(temporaryOutput, path.resolve(resolvedOutput));
  } finally {
    fs.rmSync(temporaryOutput, { force: true });
    if (temporaryMarkdown) {
      fs.rmSync(temporaryMarkdown, { force: true });
    }
  }

  return { outputPath: resolvedOutput, pandocVersion, mathReport, imageReport };
}

function printUsage() {
  console.log("Usage: node export-answer-docx.mjs --markdown <答案.md> [--output <答案.docx>] [--reference <模板.docx>] [--no-reference] [--no-verify]");
}

function main() {
  const options = parseArgvFlags(process.argv.slice(2), {
    stringFlags: { markdown: true, output: true, reference: true },
    booleanFlags: { "no-verify": true, "no-reference": true },
    unknownFlag: "error",
    help: true
  });
  if (options.help) {
    printUsage();
    return;
  }
  if (!options.markdown) {
    printUsage();
    process.exitCode = 2;
    return;
  }

  // Relative paths resolve against the caller's CWD (INIT_CWD under npm
  // --prefix), matching every other renderer CLI; without this an npm-style
  // relative call resolves against the tool directory instead.
  const callerCwd = process.env.INIT_CWD || process.cwd();
  const result = exportAnswerDocx({
    markdownPath: path.resolve(callerCwd, options.markdown),
    outputPath: options.output ? path.resolve(callerCwd, options.output) : undefined,
    verify: !options["no-verify"],
    reference: options["no-reference"]
      ? null
      : (options.reference ? path.resolve(callerCwd, options.reference) : DEFAULT_REFERENCE)
  });
  const mathSummary = result.mathReport
    ? ` ${result.mathReport.actual}/${result.mathReport.expected} math region(s) verified as OMML.`
    : "";
  console.log(`Exported ${result.outputPath} with ${result.pandocVersion}.${mathSummary}`);
}

if (isDirectInvocation(import.meta.url)) {
  main();
}
