import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { unzipSync } from "fflate";
import { countMathRegions, expandAnswerGraphicMarkersForDocx, exportAnswerDocx } from "./export-answer-docx.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const tempRoot = path.join(os.tmpdir(), "export-answer-docx-test");

function hasPandoc() {
  const probe = spawnSync("pandoc", ["--version"], { encoding: "utf8", windowsHide: true });
  return !probe.error && probe.status === 0;
}

const fixtureMarkdown = [
  "# 测试参考答案",
  "",
  "13. 速度为 $v=\\frac{s}{t}=\\frac{1\\,\\mathrm{m}}{2\\,\\mathrm{s}}=0.5\\,\\mathrm{m/s}$。",
  "",
  "14. 重量为 \\(G=mg=100\\,\\mathrm{N}\\)，两行内联公式均需保留。",
  "",
  "$$Q_{\\text{吸}}=cm\\Delta t=2.1\\times10^5\\,\\mathrm{J}$$",
  "",
  "\\[p=\\frac{F}{S}=500\\,\\mathrm{Pa}\\]",
  ""
].join("\n");

test("countMathRegions covers all four delimiter styles", () => {
  assert.equal(countMathRegions(fixtureMarkdown), 4);
  assert.equal(countMathRegions("无公式段落。"), 0);
});

test("countMathRegions ignores dollar signs inside code fences and inline code", () => {
  // The validator exempts code spans and pandoc renders them verbatim, so the
  // expected region count must come from the code-masked text; counting the
  // raw Markdown made every document with code-span dollars fail the export.
  const markdown = [
    "```",
    "$x$",
    "```",
    "",
    "行内代码 `$y$` 与正文 $v=2\\,\\mathrm{m/s}$。"
  ].join("\n");
  assert.equal(countMathRegions(markdown), 1);
});

test("exportAnswerDocx produces OMML equations matching the Markdown math regions", { skip: hasPandoc() ? false : "pandoc not on PATH" }, () => {
  fs.mkdirSync(tempRoot, { recursive: true });
  const markdownPath = path.join(tempRoot, "测试参考答案.md");
  const outputPath = path.join(tempRoot, "测试参考答案.docx");
  fs.writeFileSync(markdownPath, fixtureMarkdown, "utf8");

  const result = exportAnswerDocx({ markdownPath, outputPath });
  assert.equal(result.outputPath, outputPath);
  assert.ok(fs.existsSync(outputPath), "pandoc must write the DOCX file");
  assert.ok(result.mathReport, "verification runs by default");
  assert.equal(result.mathReport.expected, 4);
  assert.equal(result.mathReport.actual, 4);
});

test("exportAnswerDocx rejects output whose math count diverges", { skip: hasPandoc() ? false : "pandoc not on PATH" }, () => {
  fs.mkdirSync(tempRoot, { recursive: true });
  const markdownPath = path.join(tempRoot, "货币误判.md");
  // The renderer scanner reads `$100和$` as one math region; pandoc refuses the
  // closing `$` because a digit follows it, so the DOCX would silently lose the
  // region unless verification compares both sides.
  fs.writeFileSync(markdownPath, "# 货币误判\n\n13. 价格为 $100和$200 元。\n", "utf8");
  const outputPath = path.join(tempRoot, "货币误判.docx");
  fs.writeFileSync(outputPath, "previous verified delivery");

  assert.throws(
    () => exportAnswerDocx({ markdownPath }),
    (error) => error.message.includes("DOCX math verification failed"),
    "a math region pandoc could not reproduce must fail the export"
  );
  assert.equal(fs.readFileSync(outputPath, "utf8"), "previous verified delivery");
  assert.equal(fs.readdirSync(tempRoot).some((name) => name.startsWith(".classroom-docx-")), false);
});

test("DOCX export refuses to overwrite source and reference files", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "docx-collision-"));
  const markdownPath = path.join(directory, "answer.md");
  const reference = path.join(directory, "template.docx");
  try {
    fs.writeFileSync(markdownPath, "# source");
    fs.writeFileSync(reference, "template");
    assert.throws(() => exportAnswerDocx({ markdownPath, outputPath: markdownPath }), /must not overwrite/);
    assert.throws(() => exportAnswerDocx({ markdownPath, outputPath: reference, reference }), /must not overwrite/);
    assert.equal(fs.readFileSync(markdownPath, "utf8"), "# source");
    assert.equal(fs.readFileSync(reference, "utf8"), "template");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("exportAnswerDocx embeds controlled answer graphics and sets keepNext on lead-in paragraph", { skip: hasPandoc() ? false : "pandoc not on PATH" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docx-graphic-"));
  try {
    // 1x1 valid PNG
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const imagePath = path.join(dir, "q13-answer.png");
    fs.writeFileSync(imagePath, Buffer.from(pngBase64, "base64"));
    const placementPath = path.join(dir, "q13-placement.json");
    fs.writeFileSync(placementPath, JSON.stringify({
      schemaVersion: "1.0",
      kind: "placed-answer-graphic",
      placedGraphicId: "q13-1-placed",
      graphicId: "Q13(2)答图",
      artifactId: "q13-1",
      questionRef: "13(2)",
      placementMode: "inline-medium",
      targetBlock: "13(2)",
      figureWidthMm: 110,
      captionMode: "none",
      pageBreakPolicy: "avoid",
      previewPath: "q13-answer.png"
    }), "utf8");
    const markdownPath = path.join(dir, "带图答案.md");
    const outputPath = path.join(dir, "带图答案.docx");
    const md = [
      "# 物理试卷参考答案",
      "",
      "13. （2）如答图所示，$s=2\\,\\mathrm{m}$。",
      "",
      "<!-- answer-graphic: q13-placement.json -->",
      ""
    ].join("\n");
    fs.writeFileSync(markdownPath, md, "utf8");

    const expanded = expandAnswerGraphicMarkersForDocx(md, markdownPath);
    assert.equal(expanded.graphicCount, 1);
    assert.match(expanded.expanded, /\{width=110mm\}/);

    const result = exportAnswerDocx({ markdownPath, outputPath });
    assert.equal(result.mathReport.actual, 1);
    assert.equal(result.imageReport.actual, 1);
    assert.equal(result.imageReport.controlledGraphics, 1);

    const files = unzipSync(fs.readFileSync(outputPath));
    const docXml = Buffer.from(files["word/document.xml"]).toString("utf8");
    assert.match(docXml, /<w:keepNext\s*\/>/, "lead-in paragraph before graphic must have keepNext");
    assert.ok(Object.keys(files).some((k) => k.startsWith("word/media/")), "DOCX must embed lossless media");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("module is importable without side effects", () => {
  assert.ok(pathToFileURL(scriptPath).href.length > 0);
});
