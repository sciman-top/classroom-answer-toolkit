import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { unzipSync } from "fflate";
import { exportLessonPptx } from "./export-lesson-pptx.mjs";

function hasPandoc() {
  const probe = spawnSync("pandoc", ["--version"], { encoding: "utf8", windowsHide: true });
  return !probe.error && probe.status === 0;
}

test("exportLessonPptx generates 16:9 PPTX with native OMML, zero overlap, board margin, and click animation", { skip: hasPandoc() ? false : "pandoc not on PATH" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lesson-pptx-test-"));
  try {
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAADklEQVR4nGP4z8DAwMAAAB4AAf+q22sAAAAASUVORK5CYII=";
    const figPath = path.join(dir, "q13-fig.png");
    const ansFigPath = path.join(dir, "q13-ans.png");
    fs.writeFileSync(figPath, Buffer.from(pngBase64, "base64"));
    fs.writeFileSync(ansFigPath, Buffer.from(pngBase64, "base64"));

    const irPath = path.join(dir, "ir.json");
    const outPath = path.join(dir, "lesson.pptx");
    const ir = {
      schemaVersion: "1.0",
      kind: "exam-answer-ir",
      examTitle: "2026年测试物理试卷",
      questionCount: 2,
      questions: [
        {
          number: 1,
          sectionTitle: "一、选择题",
          questionType: "choice",
          stem: "物体质量为 $m=2\\,\\mathrm{kg}$，重力为",
          options: [
            { label: "A", text: "$10\\,\\mathrm{N}$" },
            { label: "B", text: "$20\\,\\mathrm{N}$" },
            { label: "C", text: "$30\\,\\mathrm{N}$" },
            { label: "D", text: "$40\\,\\mathrm{N}$" }
          ],
          figures: [],
          subQuestions: [],
          answer: { rawText: "B", leadText: "B", subAnswers: [], graphics: [] }
        },
        {
          number: 13,
          sectionTitle: "二、非选择题",
          questionType: "drawing",
          stem: "如图作出反射光路图。",
          options: [],
          figures: [{ path: figPath, widthPx: 200, heightPx: 140 }],
          subQuestions: [],
          answer: {
            rawText: "如答图所示，$\\alpha=30^\\circ$。",
            leadText: "如答图所示，$\\alpha=30^\\circ$。",
            subAnswers: [],
            graphics: [{ path: ansFigPath, questionRef: "13-1", widthPx: 200, heightPx: 140 }]
          }
        }
      ]
    };
    fs.writeFileSync(irPath, JSON.stringify(ir, null, 2), "utf8");

    const result = exportLessonPptx({ irPath, outputPath: outPath });
    assert.ok(fs.existsSync(outPath));
    assert.equal(result.verification.slideCount, 3); // cover + Q1 + Q13
    assert.equal(result.verification.omml.expected, 6);
    assert.equal(result.verification.omml.actual, 6);
    assert.equal(result.verification.images, 2);
    assert.equal(result.verification.layoutViolations, 0);

    const files = unzipSync(fs.readFileSync(outPath));
    const presXml = Buffer.from(files["ppt/presentation.xml"]).toString("utf8");
    assert.match(presXml, /cx="12192000" cy="6858000"/, "PPTX must be 16:9 widescreen");
    const slide2 = Buffer.from(files["ppt/slides/slide2.xml"]).toString("utf8");
    assert.match(slide2, /<mc:AlternateContent>/, "OMML must be wrapped in mc:AlternateContent");
    assert.match(slide2, /<a14:m><m:oMath/, "must embed native a14:m OMML");
    assert.match(slide2, /presetClass="entr"/, "same-slide answer must carry click-appear animation");
    assert.doesNotMatch(slide2, /2026年测试物理试卷/, "exam title must not repeat on question slides");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
