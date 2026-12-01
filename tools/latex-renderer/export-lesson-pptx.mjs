import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unzipSync, zipSync } from "fflate";
import { mapInlineMath, maskLatexCodeSegments, normalizeLatexParenDelimiters } from "./lib/inline-math.mjs";
import { isDirectInvocation, parseArgvFlags } from "../shared.mjs";
import { renameWithRetry } from "../atomic-write.mjs";

// Generates a 16:9 classroom lesson PPTX (338.67mm x 190.5mm) from an
// exam-answer-ir.json file:
// - Native Office OMML (<a14:m><m:oMath>) wrapped in <mc:AlternateContent> for
//   Microsoft PowerPoint and WPS Office compatibility;
// - High-contrast Microsoft YaHei body (22pt default, 24pt short, 20pt floor);
// - Minimal header (no repeated exam title per slide) + fixed 28.5mm bottom
//   board-writing margin;
// - Non-overlapping grid boxes for text and lossless figures;
// - Click-to-appear animation on answers when placed on the same slide.

const MM_TO_EMU = 36000;
const SLIDE_W_EMU = 12192000; // Exact 13.333... in (16:9 widescreen)
const SLIDE_H_EMU = 6858000;  // Exact 7.5 in
const SLIDE_W_MM = SLIDE_W_EMU / MM_TO_EMU;
const SLIDE_H_MM = SLIDE_H_EMU / MM_TO_EMU;

const MARGIN_X_MM = 12;
const HEADER_TOP_MM = 5;
const HEADER_H_MM = 10;
const CONTENT_TOP_MM = 17;
const BOARD_MARGIN_MM = 26; // Reserved bottom blank area for teacher board writing
const CONTENT_BOTTOM_MM = SLIDE_H_MM - BOARD_MARGIN_MM; // 164.5 mm
const CONTENT_H_MM = CONTENT_BOTTOM_MM - CONTENT_TOP_MM; // 147.5 mm
const CONTENT_W_MM = SLIDE_W_MM - MARGIN_X_MM * 2; // 314.667 mm

const BODY_FONT = "Microsoft YaHei";
const MATH_FONT = "Cambria Math";
const COLOR_INK = "111111";
const COLOR_BLUE = "0F3D6E";
const COLOR_ACCENT_BG = "EEF4FA";
const COLOR_MUTED = "666666";
const COLOR_ANSWER_LABEL = "B00020";

function mmToEmu(mm) {
  return Math.round(mm * MM_TO_EMU);
}

function escapeXml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function splitLongFormulaByEquals(tex) {
  const trimmed = tex.trim();
  if (trimmed.length <= 48) {
    return [trimmed];
  }
  const parts = [];
  let depth = 0;
  let lastCut = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "{") depth += 1;
    else if (ch === "}" && depth > 0) depth -= 1;
    else if (ch === "=" && depth === 0 && i - lastCut >= 22 && trimmed.length - i >= 12) {
      parts.push(trimmed.slice(lastCut, i).trim());
      lastCut = i;
    }
  }
  if (lastCut < trimmed.length) {
    parts.push(trimmed.slice(lastCut).trim());
  }
  return parts.length > 1 ? parts : [trimmed];
}

function tokenizeLineToRuns(line) {
  const runs = [];
  const normalized = normalizeLatexParenDelimiters(line);
  const masked = maskLatexCodeSegments(normalized);
  let cursor = 0;
  const displayRegex = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g;
  const pushTextWithInlineMath = (segment) => {
    const tokens = [];
    const replaced = mapInlineMath(segment, (tex) => {
      const idx = tokens.length;
      tokens.push(tex.trim());
      return `@@PPTX_MATH_${idx}@@`;
    });
    const pieces = replaced.split(/(@@PPTX_MATH_\d+@@)/g);
    for (const piece of pieces) {
      if (!piece) continue;
      const m = /^@@PPTX_MATH_(\d+)@@$/.exec(piece);
      if (m) {
        runs.push({ type: "math", tex: tokens[Number(m[1])] });
      } else {
        runs.push({ type: "text", text: piece });
      }
    }
  };

  let match;
  while ((match = displayRegex.exec(masked.text)) !== null) {
    if (match.index > cursor) {
      pushTextWithInlineMath(masked.text.slice(cursor, match.index));
    }
    const tex = (match[1] ?? match[2] ?? "").trim();
    if (tex) {
      runs.push({ type: "math", tex });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < masked.text.length) {
    pushTextWithInlineMath(masked.text.slice(cursor));
  }
  return runs;
}

function expandTextToParagraphs(text) {
  const rawLines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const paragraphs = [];
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;
    const runs = tokenizeLineToRuns(line);
    // Split overly long standalone formula paragraphs at '=' so PPTX OMML never overflows horizontally
    if (runs.length === 1 && runs[0].type === "math") {
      const pieces = splitLongFormulaByEquals(runs[0].tex);
      for (const piece of pieces) {
        paragraphs.push([{ type: "math", tex: piece }]);
      }
    } else {
      paragraphs.push(runs);
    }
  }
  return paragraphs;
}

export function batchConvertLatexToOmml(texList) {
  const unique = [...new Set(texList.filter((t) => typeof t === "string" && t.trim().length > 0))];
  const map = new Map();
  if (unique.length === 0) {
    return map;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "classroom-omml-"));
  const mdPath = path.join(tmpDir, "batch.md");
  const docxPath = path.join(tmpDir, "batch.docx");
  try {
    const mdContent = unique.map((tex, idx) => `OMML_ITEM_${idx}\n\n$$${tex}$$\n`).join("\n");
    fs.writeFileSync(mdPath, mdContent, "utf8");
    const run = spawnSync(
      "pandoc",
      ["--from", "markdown+tex_math_dollars", "--to", "docx", "--output", docxPath, mdPath],
      { encoding: "utf8", windowsHide: true, timeout: 60_000 }
    );
    if (run.error || run.status !== 0) {
      throw new Error(`Pandoc OMML batch conversion failed: ${run.error?.message ?? run.stderr}`);
    }
    const files = unzipSync(fs.readFileSync(docxPath));
    const docXml = Buffer.from(files["word/document.xml"]).toString("utf8");
    const omathMatches = [...docXml.matchAll(/<m:oMath(?:\s[^>]*)?>[\s\S]*?<\/m:oMath>/g)].map((m) => m[0]);
    if (omathMatches.length !== unique.length) {
      throw new Error(`OMML batch mismatch: expected ${unique.length} equations, pandoc emitted ${omathMatches.length}.`);
    }
    for (let i = 0; i < unique.length; i += 1) {
      map.set(unique[i], omathMatches[i]);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return map;
}

function styleOmmlForDrawingMl(ommlXml, fontSizePt, colorHex) {
  const sz = Math.round(fontSizePt * 100);
  const aRpr = `<a:rPr lang="en-US" sz="${sz}" dirty="0"><a:solidFill><a:srgbClr val="${colorHex}"/></a:solidFill><a:latin typeface="${MATH_FONT}"/><a:ea typeface="${BODY_FONT}"/></a:rPr>`;
  // Strip Word-only <w:rPr>...</w:rPr> inside <m:r> and inject DrawingML <a:rPr>
  let styled = ommlXml.replace(/<w:rPr>[\s\S]*?<\/w:rPr>/g, "");
  styled = styled.replace(/<m:r(\s[^>]*)?>([\s\S]*?)<\/m:r>/g, (_match, attrs = "", inner) => {
    const rPrMatch = /^(\s*<m:rPr>[\s\S]*?<\/m:rPr>)/.exec(inner);
    if (rPrMatch) {
      return `<m:r${attrs}>${rPrMatch[1]}${aRpr}${inner.slice(rPrMatch[0].length)}</m:r>`;
    }
    return `<m:r${attrs}>${aRpr}${inner}</m:r>`;
  });
  return styled;
}

function buildParagraphXml(runs, { fontSizePt, colorHex, bold = false, ommlMap, spaceAfterPt = 4 }) {
  const sz = Math.round(fontSizePt * 100);
  const bAttr = bold ? ' b="1"' : "";
  const spcAfter = Math.round(spaceAfterPt * 100);
  const runXmls = [];

  for (const run of runs) {
    if (run.type === "text") {
      if (!run.text) continue;
      runXmls.push(
        `<a:r>`
        + `<a:rPr lang="zh-CN" sz="${sz}"${bAttr} dirty="0">`
        + `<a:solidFill><a:srgbClr val="${colorHex}"/></a:solidFill>`
        + `<a:latin typeface="${BODY_FONT}"/><a:ea typeface="${BODY_FONT}"/>`
        + `</a:rPr>`
        + `<a:t>${escapeXml(run.text)}</a:t>`
        + `</a:r>`
      );
    } else if (run.type === "math") {
      const rawOmml = ommlMap.get(run.tex);
      if (!rawOmml) {
        throw new Error(`Missing pre-converted OMML for formula: ${run.tex}`);
      }
      const styledOmml = styleOmmlForDrawingMl(rawOmml, fontSizePt, colorHex);
      runXmls.push(
        `<mc:AlternateContent>`
        + `<mc:Choice Requires="a14"><a14:m>${styledOmml}</a14:m></mc:Choice>`
        + `<mc:Fallback><a:r><a:rPr lang="en-US" sz="${sz}" dirty="0"><a:solidFill><a:srgbClr val="${colorHex}"/></a:solidFill><a:latin typeface="${MATH_FONT}"/></a:rPr><a:t>${escapeXml(run.tex)}</a:t></a:r></mc:Fallback>`
        + `</mc:AlternateContent>`
      );
    }
  }

  return (
    `<a:p>`
    + `<a:pPr algn="l">`
    + `<a:lnSpc><a:spcPct val="135000"/></a:lnSpc>`
    + `<a:spcAft><a:spcPts val="${spcAfter}"/></a:spcAft>`
    + `</a:pPr>`
    + runXmls.join("")
    + `<a:endParaRPr lang="zh-CN" sz="${sz}" dirty="0"/>`
    + `</a:p>`
  );
}

function estimateBlockHeightMm(paragraphs, boxWidthMm, fontSizePt) {
  if (!paragraphs || paragraphs.length === 0) return 0;
  // Approximate CJK character width ~ 0.36 * pt mm; line height ~ 1.42 * 0.3528 * pt mm
  const charWidthMm = fontSizePt * 0.365;
  const charsPerLine = Math.max(8, Math.floor((boxWidthMm - 6) / charWidthMm));
  const lineHeightMm = fontSizePt * 0.3528 * 1.48;
  let totalMm = 4; // top+bottom padding
  for (const runs of paragraphs) {
    let charCount = 0;
    let hasFraction = false;
    for (const r of runs) {
      if (r.type === "text") {
        charCount += r.text.length;
      } else {
        charCount += Math.max(4, Math.round(r.tex.length * 0.55));
        if (/\\d?frac/.test(r.tex)) hasFraction = true;
      }
    }
    const lines = Math.max(1, Math.ceil(charCount / charsPerLine));
    totalMm += lines * lineHeightMm + (hasFraction ? 4.5 : 0) + 1.8;
  }
  return totalMm;
}

function formatOptionsLines(options) {
  if (!options || options.length === 0) return [];
  const maxLen = Math.max(...options.map((o) => o.text.length));
  if (options.length === 4 && maxLen <= 9) {
    return [`A. ${options[0].text}    B. ${options[1].text}    C. ${options[2].text}    D. ${options[3].text}`];
  }
  if (options.length === 4 && maxLen <= 18) {
    return [
      `A. ${options[0].text}    B. ${options[1].text}`,
      `C. ${options[2].text}    D. ${options[3].text}`
    ];
  }
  return options.map((o) => `${o.label}. ${o.text}`);
}

function fitImageInBox(box, img) {
  const pad = 2;
  const availW = Math.max(10, box.w - pad * 2);
  const availH = Math.max(10, box.h - pad * 2);
  const aspect = (img.widthPx && img.heightPx)
    ? img.widthPx / img.heightPx
    : ((img.widthIn && img.heightIn) ? img.widthIn / img.heightIn : 1.4);
  let drawW = availW;
  let drawH = drawW / aspect;
  if (drawH > availH) {
    drawH = availH;
    drawW = drawH * aspect;
  }
  const x = box.x + (box.w - drawW) / 2;
  const y = box.y + (box.h - drawH) / 2;
  return { x, y, w: drawW, h: drawH };
}

function questionTypeLabel(type) {
  const labels = {
    choice: "选择题",
    fill: "填空题",
    drawing: "作图题",
    experiment: "实验题",
    calculation: "计算题"
  };
  return labels[type] ?? "非选择题";
}

function planSlidesForIr(ir) {
  const slides = [];
  // Slide 1: Clean title cover (exam title appears ONLY here, never repeated on question slides)
  slides.push({
    kind: "cover",
    title: ir.examTitle,
    subtitle: `共 ${ir.questionCount} 题 · 课堂讲评课件（16:9 原生公式版）`
  });

  for (const q of ir.questions) {
    const typeTag = questionTypeLabel(q.questionType);
    const hasFigures = q.figures.length > 0;
    const hasAnswerGraphics = q.answer.graphics.length > 0;

    // Special layout for drawing questions with lossless answer graphics: side-by-side comparison
    if (q.questionType === "drawing" && hasAnswerGraphics) {
      const promptText = [
        q.stem,
        ...q.subQuestions.map((sq) => `${sq.label} ${sq.prompt}`)
      ].filter(Boolean).join("\n");
      const answerText = q.answer.rawText || "如答图所示。";
      const promptParas = expandTextToParagraphs(promptText);
      const answerParas = expandTextToParagraphs(`【参考答案】${answerText}`);
      const fontSizePt = estimateBlockHeightMm(promptParas, 152, 22) > 65 ? 20 : 22;

      const leftTextBox = { x: MARGIN_X_MM, y: CONTENT_TOP_MM, w: 152, h: 66 };
      const leftImgBox = { x: MARGIN_X_MM, y: CONTENT_TOP_MM + 69, w: 152, h: CONTENT_H_MM - 69 };
      const rightTextBox = { x: MARGIN_X_MM + 160, y: CONTENT_TOP_MM, w: 154, h: 52 };
      const rightImgBox = { x: MARGIN_X_MM + 160, y: CONTENT_TOP_MM + 55, w: 154, h: CONTENT_H_MM - 55 };

      const shapes = [
        { kind: "text", box: leftTextBox, paragraphs: promptParas, fontSizePt, colorHex: COLOR_INK, role: "question" }
      ];
      if (hasFigures) {
        shapes.push({ kind: "image", box: fitImageInBox(leftImgBox, q.figures[0]), imagePath: q.figures[0].path, role: "question-figure" });
      }
      shapes.push({
        kind: "answer-card",
        box: rightTextBox,
        paragraphs: answerParas,
        fontSizePt: Math.max(20, fontSizePt - 2),
        colorHex: COLOR_INK,
        animateClick: true,
        role: "answer"
      });
      shapes.push({
        kind: "image",
        box: fitImageInBox(rightImgBox, q.answer.graphics[0]),
        imagePath: q.answer.graphics[0].path,
        animateClick: true,
        role: "answer-figure"
      });

      slides.push({
        kind: "question",
        header: `第 ${q.number} 题 · ${typeTag}`,
        shapes
      });
      continue;
    }

    // Choice questions or single-part questions (no subQuestions)
    if (q.subQuestions.length === 0) {
      const promptLines = [q.stem, ...formatOptionsLines(q.options)].filter(Boolean).join("\n");
      const promptParas = expandTextToParagraphs(promptLines);
      const ansPrefix = q.questionType === "choice" ? `【参考答案】${q.answer.rawText}` : `【参考答案】\n${q.answer.rawText}`;
      const answerParas = expandTextToParagraphs(ansPrefix);

      const textColW = hasFigures ? 186 : CONTENT_W_MM;
      let fontSizePt = 24;
      let qH = estimateBlockHeightMm(promptParas, textColW, fontSizePt);
      let aH = estimateBlockHeightMm(answerParas, textColW, fontSizePt);
      if (qH + aH + 6 > CONTENT_H_MM) {
        fontSizePt = 22;
        qH = estimateBlockHeightMm(promptParas, textColW, fontSizePt);
        aH = estimateBlockHeightMm(answerParas, textColW, fontSizePt);
      }
      if (qH + aH + 6 > CONTENT_H_MM) {
        fontSizePt = 20;
        qH = estimateBlockHeightMm(promptParas, textColW, fontSizePt);
        aH = estimateBlockHeightMm(answerParas, textColW, fontSizePt);
      }

      if (qH + aH + 6 <= CONTENT_H_MM) {
        // Fits comfortably on one slide: question + click-to-appear answer
        const shapes = [
          {
            kind: "text",
            box: { x: MARGIN_X_MM, y: CONTENT_TOP_MM, w: textColW, h: Math.min(qH, CONTENT_H_MM - aH - 6) },
            paragraphs: promptParas,
            fontSizePt,
            colorHex: COLOR_INK,
            role: "question"
          },
          {
            kind: "answer-card",
            box: { x: MARGIN_X_MM, y: CONTENT_TOP_MM + Math.min(qH, CONTENT_H_MM - aH - 6) + 4, w: textColW, h: Math.min(aH + 2, CONTENT_H_MM - Math.min(qH, CONTENT_H_MM - aH - 6) - 4) },
            paragraphs: answerParas,
            fontSizePt,
            colorHex: COLOR_INK,
            animateClick: true,
            role: "answer"
          }
        ];
        if (hasFigures) {
          const figBox = { x: MARGIN_X_MM + textColW + 6, y: CONTENT_TOP_MM, w: CONTENT_W_MM - textColW - 6, h: CONTENT_H_MM };
          shapes.push({ kind: "image", box: fitImageInBox(figBox, q.figures[0]), imagePath: q.figures[0].path, role: "question-figure" });
        }
        slides.push({ kind: "question", header: `第 ${q.number} 题 · ${typeTag}`, shapes });
      } else {
        // Split cleanly: Slide A = question + figure; Slide B = figure echo + answer
        const shapesQ = [
          { kind: "text", box: { x: MARGIN_X_MM, y: CONTENT_TOP_MM, w: textColW, h: CONTENT_H_MM }, paragraphs: promptParas, fontSizePt: 20, colorHex: COLOR_INK, role: "question" }
        ];
        const shapesA = [
          { kind: "answer-card", box: { x: MARGIN_X_MM, y: CONTENT_TOP_MM, w: textColW, h: CONTENT_H_MM }, paragraphs: answerParas, fontSizePt: 20, colorHex: COLOR_INK, animateClick: false, role: "answer" }
        ];
        if (hasFigures) {
          const figBox = { x: MARGIN_X_MM + textColW + 6, y: CONTENT_TOP_MM, w: CONTENT_W_MM - textColW - 6, h: CONTENT_H_MM };
          const fitted = fitImageInBox(figBox, q.figures[0]);
          shapesQ.push({ kind: "image", box: fitted, imagePath: q.figures[0].path, role: "question-figure" });
          shapesA.push({ kind: "image", box: fitted, imagePath: q.figures[0].path, role: "question-figure" });
        }
        slides.push({ kind: "question", header: `第 ${q.number} 题 · ${typeTag}（题干）`, shapes: shapesQ });
        slides.push({ kind: "question", header: `第 ${q.number} 题 · ${typeTag}（参考答案）`, shapes: shapesA });
      }
      continue;
    }

    // Multi-subquestion items: keep each subquestion + its answer together on the same slide (never truncate a subquestion)
    const textColW = hasFigures ? 190 : CONTENT_W_MM;
    const stemParas = expandTextToParagraphs(q.stem);
    const stemH22 = estimateBlockHeightMm(stemParas, textColW, 22);

    // Try putting all subquestions + answers on one slide if compact
    const allSubBlocks = q.subQuestions.map((sq) => ({
      label: sq.label,
      promptParas: expandTextToParagraphs(`${sq.label} ${sq.prompt}`),
      answerParas: expandTextToParagraphs(`【答 ${sq.label}】${sq.answer || "（见解答）"}`)
    }));

    const combinedAllHeight22 = stemH22 + allSubBlocks.reduce(
      (sum, b) => sum + estimateBlockHeightMm(b.promptParas, textColW, 22) + estimateBlockHeightMm(b.answerParas, textColW, 22) + 4,
      0
    );

    if (combinedAllHeight22 <= CONTENT_H_MM) {
      const shapes = [];
      let cursorY = CONTENT_TOP_MM;
      if (stemParas.length > 0) {
        const h = Math.min(stemH22, CONTENT_H_MM);
        shapes.push({ kind: "text", box: { x: MARGIN_X_MM, y: cursorY, w: textColW, h }, paragraphs: stemParas, fontSizePt: 22, colorHex: COLOR_INK, role: "question" });
        cursorY += h + 2;
      }
      for (const b of allSubBlocks) {
        const pH = estimateBlockHeightMm(b.promptParas, textColW, 22);
        const aH = estimateBlockHeightMm(b.answerParas, textColW, 22);
        shapes.push({ kind: "text", box: { x: MARGIN_X_MM, y: cursorY, w: textColW, h: pH }, paragraphs: b.promptParas, fontSizePt: 22, colorHex: COLOR_INK, role: "question" });
        cursorY += pH + 1.5;
        shapes.push({ kind: "answer-card", box: { x: MARGIN_X_MM, y: cursorY, w: textColW, h: aH }, paragraphs: b.answerParas, fontSizePt: 22, colorHex: COLOR_INK, animateClick: true, role: "answer" });
        cursorY += aH + 2.5;
      }
      if (hasFigures) {
        const figBox = { x: MARGIN_X_MM + textColW + 6, y: CONTENT_TOP_MM, w: CONTENT_W_MM - textColW - 6, h: CONTENT_H_MM };
        shapes.push({ kind: "image", box: fitImageInBox(figBox, q.figures[0]), imagePath: q.figures[0].path, role: "question-figure" });
      }
      slides.push({ kind: "question", header: `第 ${q.number} 题 · ${typeTag}`, shapes });
      continue;
    }

    // Otherwise: Slide 1 carries shared stem + figure (and subquestion 1 if it fits), subsequent slides carry each subquestion + its answer with figure echo
    let startIdx = 0;
    const firstSub = allSubBlocks[0];
    const firstSubTotal20 = stemH22
      + estimateBlockHeightMm(firstSub.promptParas, textColW, 20)
      + estimateBlockHeightMm(firstSub.answerParas, textColW, 20) + 8;

    if (firstSubTotal20 <= CONTENT_H_MM) {
      const sH = estimateBlockHeightMm(stemParas, textColW, 20);
      const pH = estimateBlockHeightMm(firstSub.promptParas, textColW, 20);
      const aH = estimateBlockHeightMm(firstSub.answerParas, textColW, 20);
      const shapes = [];
      let y = CONTENT_TOP_MM;
      if (stemParas.length > 0) {
        shapes.push({ kind: "text", box: { x: MARGIN_X_MM, y, w: textColW, h: sH }, paragraphs: stemParas, fontSizePt: 20, colorHex: COLOR_INK, role: "question" });
        y += sH + 2;
      }
      shapes.push({ kind: "text", box: { x: MARGIN_X_MM, y, w: textColW, h: pH }, paragraphs: firstSub.promptParas, fontSizePt: 20, colorHex: COLOR_INK, role: "question" });
      y += pH + 2;
      shapes.push({ kind: "answer-card", box: { x: MARGIN_X_MM, y, w: textColW, h: Math.min(aH, CONTENT_BOTTOM_MM - y) }, paragraphs: firstSub.answerParas, fontSizePt: 20, colorHex: COLOR_INK, animateClick: true, role: "answer" });
      if (hasFigures) {
        const figBox = { x: MARGIN_X_MM + textColW + 6, y: CONTENT_TOP_MM, w: CONTENT_W_MM - textColW - 6, h: CONTENT_H_MM };
        shapes.push({ kind: "image", box: fitImageInBox(figBox, q.figures[0]), imagePath: q.figures[0].path, role: "question-figure" });
      }
      slides.push({ kind: "question", header: `第 ${q.number} 题 ${firstSub.label} · ${typeTag}`, shapes });
      startIdx = 1;
    } else if (stemParas.length > 0) {
      const shapes = [
        { kind: "text", box: { x: MARGIN_X_MM, y: CONTENT_TOP_MM, w: textColW, h: CONTENT_H_MM }, paragraphs: stemParas, fontSizePt: 22, colorHex: COLOR_INK, role: "question" }
      ];
      if (hasFigures) {
        const figBox = { x: MARGIN_X_MM + textColW + 6, y: CONTENT_TOP_MM, w: CONTENT_W_MM - textColW - 6, h: CONTENT_H_MM };
        shapes.push({ kind: "image", box: fitImageInBox(figBox, q.figures[0]), imagePath: q.figures[0].path, role: "question-figure" });
      }
      slides.push({ kind: "question", header: `第 ${q.number} 题 · ${typeTag}（题干）`, shapes });
    }

    for (let i = startIdx; i < allSubBlocks.length; i += 1) {
      const sub = allSubBlocks[i];
      let fontSizePt = 22;
      let pH = estimateBlockHeightMm(sub.promptParas, textColW, fontSizePt);
      let aH = estimateBlockHeightMm(sub.answerParas, textColW, fontSizePt);
      if (pH + aH + 6 > CONTENT_H_MM) {
        fontSizePt = 20;
        pH = estimateBlockHeightMm(sub.promptParas, textColW, fontSizePt);
        aH = estimateBlockHeightMm(sub.answerParas, textColW, fontSizePt);
      }

      if (pH + aH + 6 <= CONTENT_H_MM) {
        const shapes = [
          { kind: "text", box: { x: MARGIN_X_MM, y: CONTENT_TOP_MM, w: textColW, h: pH }, paragraphs: sub.promptParas, fontSizePt, colorHex: COLOR_INK, role: "question" },
          { kind: "answer-card", box: { x: MARGIN_X_MM, y: CONTENT_TOP_MM + pH + 4, w: textColW, h: Math.min(aH + 2, CONTENT_H_MM - pH - 4) }, paragraphs: sub.answerParas, fontSizePt, colorHex: COLOR_INK, animateClick: true, role: "answer" }
        ];
        if (hasFigures) {
          const figBox = { x: MARGIN_X_MM + textColW + 6, y: CONTENT_TOP_MM, w: CONTENT_W_MM - textColW - 6, h: CONTENT_H_MM };
          shapes.push({ kind: "image", box: fitImageInBox(figBox, q.figures[0]), imagePath: q.figures[0].path, role: "question-figure" });
        }
        slides.push({ kind: "question", header: `第 ${q.number} 题 ${sub.label} · ${typeTag}`, shapes });
      } else {
        // Rare oversized subquestion: separate prompt slide and answer slide
        const shapesP = [
          { kind: "text", box: { x: MARGIN_X_MM, y: CONTENT_TOP_MM, w: textColW, h: CONTENT_H_MM }, paragraphs: sub.promptParas, fontSizePt: 20, colorHex: COLOR_INK, role: "question" }
        ];
        const shapesA = [
          { kind: "answer-card", box: { x: MARGIN_X_MM, y: CONTENT_TOP_MM, w: textColW, h: CONTENT_H_MM }, paragraphs: sub.answerParas, fontSizePt: 20, colorHex: COLOR_INK, animateClick: false, role: "answer" }
        ];
        if (hasFigures) {
          const figBox = { x: MARGIN_X_MM + textColW + 6, y: CONTENT_TOP_MM, w: CONTENT_W_MM - textColW - 6, h: CONTENT_H_MM };
          const fitted = fitImageInBox(figBox, q.figures[0]);
          shapesP.push({ kind: "image", box: fitted, imagePath: q.figures[0].path, role: "question-figure" });
          shapesA.push({ kind: "image", box: fitted, imagePath: q.figures[0].path, role: "question-figure" });
        }
        slides.push({ kind: "question", header: `第 ${q.number} 题 ${sub.label} · ${typeTag}（题目）`, shapes: shapesP });
        slides.push({ kind: "question", header: `第 ${q.number} 题 ${sub.label} · ${typeTag}（参考答案）`, shapes: shapesA });
      }
    }
  }

  return slides;
}

function buildTextShapeXml({ id, name, box, paragraphsXml, fillHex = null, leftBarHex = null }) {
  const x = mmToEmu(box.x);
  const y = mmToEmu(box.y);
  const cx = mmToEmu(box.w);
  const cy = mmToEmu(box.h);
  const fillXml = fillHex ? `<a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>` : "<a:noFill/>";
  const lineXml = leftBarHex
    ? `<a:ln w="12700"><a:solidFill><a:srgbClr val="C8D9EA"/></a:solidFill></a:ln>`
    : "<a:ln><a:noFill/></a:ln>";

  return (
    `<p:sp>`
    + `<p:nvSpPr>`
    + `<p:cNvPr id="${id}" name="${escapeXml(name)}"/>`
    + `<p:cNvSpPr txBox="1"/>`
    + `<p:nvPr/>`
    + `</p:nvSpPr>`
    + `<p:spPr>`
    + `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>`
    + `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
    + fillXml
    + lineXml
    + `</p:spPr>`
    + `<p:txBody>`
    + `<a:bodyPr wrap="square" lIns="72000" tIns="45000" rIns="72000" bIns="45000" anchor="t"><a:noAutofit/></a:bodyPr>`
    + `<a:lstStyle/>`
    + paragraphsXml
    + `</p:txBody>`
    + `</p:sp>`
  );
}

function buildPictureXml({ id, name, box, rId }) {
  const x = mmToEmu(box.x);
  const y = mmToEmu(box.y);
  const cx = mmToEmu(box.w);
  const cy = mmToEmu(box.h);
  return (
    `<p:pic>`
    + `<p:nvPicPr>`
    + `<p:cNvPr id="${id}" name="${escapeXml(name)}"/>`
    + `<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr>`
    + `<p:nvPr/>`
    + `</p:nvPicPr>`
    + `<p:blipFill>`
    + `<a:blip r:embed="${rId}"/>`
    + `<a:stretch><a:fillRect/></a:stretch>`
    + `</p:blipFill>`
    + `<p:spPr>`
    + `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>`
    + `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
    + `</p:spPr>`
    + `</p:pic>`
  );
}

function buildClickAppearTimingXml(animatedShapeIds) {
  if (animatedShapeIds.length === 0) {
    return "";
  }
  let nodeId = 2;
  const parItems = animatedShapeIds.map((spId, idx) => {
    const outerParId = nodeId++;
    const innerParId = nodeId++;
    const setId = nodeId++;
    const nodeType = idx === 0 ? "clickEffect" : "withEffect";
    return (
      `<p:par><p:cTn id="${outerParId}" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>`
      + `<p:par><p:cTn id="${innerParId}" presetID="1" presetClass="entr" presetSubtype="0" fill="hold" grpId="0" nodeType="${nodeType}">`
      + `<p:stCondLst><p:cond delay="0"/></p:stCondLst>`
      + `<p:childTnLst><p:set><p:cBhvr><p:cTn id="${setId}" dur="1" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn>`
      + `<p:tgtEl><p:spTgt spid="${spId}"/></p:tgtEl>`
      + `<p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr>`
      + `<p:to><p:strVal val="visible"/></p:to></p:set></p:childTnLst></p:cTn></p:par>`
      + `</p:childTnLst></p:cTn></p:par>`
    );
  }).join("");

  return (
    `<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>`
    + `<p:seq concurrent="1" nextAc="seek"><p:cTn id="${nodeId++}" dur="indefinite" nodeType="mainSeq"><p:childTnLst>`
    + `<p:par><p:cTn id="${nodeId++}" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst>`
    + parItems
    + `</p:childTnLst></p:cTn></p:par>`
    + `</p:childTnLst></p:cTn>`
    + `<p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:prevCondLst>`
    + `<p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst>`
    + `</p:seq></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>`
  );
}

function buildMinimalPptxSkeleton(slideCount, mediaExtensions) {
  const files = {};
  const enc = (s) => new TextEncoder().encode(s);

  const defaultExts = [
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>'
  ];
  if (mediaExtensions.has("png")) defaultExts.push('<Default Extension="png" ContentType="image/png"/>');
  if (mediaExtensions.has("jpg") || mediaExtensions.has("jpeg")) {
    defaultExts.push('<Default Extension="jpg" ContentType="image/jpeg"/>');
    defaultExts.push('<Default Extension="jpeg" ContentType="image/jpeg"/>');
  }

  const slideOverrides = [];
  const presRels = [
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/presProps" Target="presProps.xml"/>',
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/viewProps" Target="viewProps.xml"/>',
    '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles" Target="tableStyles.xml"/>'
  ];
  const sldIdLst = [];
  for (let i = 1; i <= slideCount; i += 1) {
    slideOverrides.push(`<Override PartName="/ppt/slides/slide${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);
    const rId = `rId${i + 4}`;
    presRels.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i}.xml"/>`);
    sldIdLst.push(`<p:sldId id="${255 + i}" r:id="${rId}"/>`);
  }

  files["[Content_Types].xml"] = enc(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + defaultExts.join("")
    + `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>`
    + `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>`
    + `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>`
    + `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>`
    + `<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>`
    + `<Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>`
    + `<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>`
    + slideOverrides.join("")
    + `</Types>`
  );

  files["_rels/.rels"] = enc(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>`
    + `</Relationships>`
  );

  files["ppt/presentation.xml"] = enc(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" saveSubsetFonts="1">`
    + `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>`
    + `<p:sldIdLst>${sldIdLst.join("")}</p:sldIdLst>`
    + `<p:sldSz cx="${SLIDE_W_EMU}" cy="${SLIDE_H_EMU}"/>`
    + `<p:notesSz cx="6858000" cy="9144000"/>`
    + `</p:presentation>`
  );

  files["ppt/_rels/presentation.xml.rels"] = enc(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels.join("")}</Relationships>`
  );

  files["ppt/slideMasters/slideMaster1.xml"] = enc(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">`
    + `<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`
    + `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>`
    + `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>`
    + `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>`
    + `</p:sldMaster>`
  );

  files["ppt/slideMasters/_rels/slideMaster1.xml.rels"] = enc(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`
    + `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>`
    + `</Relationships>`
  );

  files["ppt/slideLayouts/slideLayout1.xml"] = enc(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">`
    + `<p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>`
    + `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>`
    + `</p:sldLayout>`
  );

  files["ppt/slideLayouts/_rels/slideLayout1.xml.rels"] = enc(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>`
    + `</Relationships>`
  );

  files["ppt/theme/theme1.xml"] = enc(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="ClassroomTheme">`
    + `<a:themeElements>`
    + `<a:clrScheme name="Classroom">`
    + `<a:dk1><a:srgbClr val="111111"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>`
    + `<a:dk2><a:srgbClr val="0F3D6E"/></a:dk2><a:lt2><a:srgbClr val="EEF4FA"/></a:lt2>`
    + `<a:accent1><a:srgbClr val="0F3D6E"/></a:accent1><a:accent2><a:srgbClr val="B00020"/></a:accent2>`
    + `<a:accent3><a:srgbClr val="2E7D32"/></a:accent3><a:accent4><a:srgbClr val="E65100"/></a:accent4>`
    + `<a:accent5><a:srgbClr val="455A64"/></a:accent5><a:accent6><a:srgbClr val="5C6BC0"/></a:accent6>`
    + `<a:hlink><a:srgbClr val="0F3D6E"/></a:hlink><a:folHlink><a:srgbClr val="455A64"/></a:folHlink>`
    + `</a:clrScheme>`
    + `<a:fontScheme name="ClassroomFonts">`
    + `<a:majorFont><a:latin typeface="${BODY_FONT}"/><a:ea typeface="${BODY_FONT}"/><a:cs typeface="${BODY_FONT}"/></a:majorFont>`
    + `<a:minorFont><a:latin typeface="${BODY_FONT}"/><a:ea typeface="${BODY_FONT}"/><a:cs typeface="${BODY_FONT}"/></a:minorFont>`
    + `</a:fontScheme>`
    + `<a:fmtScheme name="ClassroomFmt"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>`
    + `<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>`
    + `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>`
    + `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>`
    + `</a:themeElements></a:theme>`
  );

  files["ppt/presProps.xml"] = enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentationPr xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>`);
  files["ppt/viewProps.xml"] = enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:viewPr xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>`);
  files["ppt/tableStyles.xml"] = enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`);

  return files;
}

function boxesOverlap(a, b, toleranceMm = 0.5) {
  return (a.x + a.w - toleranceMm > b.x)
    && (b.x + b.w - toleranceMm > a.x)
    && (a.y + a.h - toleranceMm > b.y)
    && (b.y + b.h - toleranceMm > a.y);
}

export function verifyLessonPptx(pptxPath, { expectedOmmlCount, slidePlans }) {
  const files = unzipSync(fs.readFileSync(pptxPath));
  const slideEntries = Object.keys(files).filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k));
  if (slideEntries.length !== slidePlans.length) {
    throw new Error(`PPTX slide count mismatch: expected ${slidePlans.length}, found ${slideEntries.length}.`);
  }

  let actualOmml = 0;
  let actualImages = 0;
  for (const key of slideEntries) {
    const xml = Buffer.from(files[key]).toString("utf8");
    actualOmml += (xml.match(/<m:oMath(?:\s|>)/g) ?? []).length;
    actualImages += (xml.match(/<p:pic>/g) ?? []).length;
  }

  if (actualOmml !== expectedOmmlCount) {
    throw new Error(`PPTX OMML verification failed: expected ${expectedOmmlCount} <m:oMath>, found ${actualOmml}.`);
  }

  // Verify layout invariants: zero shape overlap & reserved bottom board-writing zone
  let layoutViolations = 0;
  for (let sIdx = 0; sIdx < slidePlans.length; sIdx += 1) {
    const plan = slidePlans[sIdx];
    if (plan.kind !== "question") continue;
    for (let i = 0; i < plan.shapes.length; i += 1) {
      const shape = plan.shapes[i];
      if (shape.box.y + shape.box.h > CONTENT_BOTTOM_MM + 1.0) {
        layoutViolations += 1;
        throw new Error(`Slide ${sIdx + 1} (${plan.header}) invades bottom board-writing margin (${(shape.box.y + shape.box.h).toFixed(1)}mm > ${CONTENT_BOTTOM_MM}mm).`);
      }
      for (let j = i + 1; j < plan.shapes.length; j += 1) {
        if (boxesOverlap(shape.box, plan.shapes[j].box)) {
          layoutViolations += 1;
          throw new Error(`Slide ${sIdx + 1} (${plan.header}) has overlapping boxes (${shape.role} vs ${plan.shapes[j].role}).`);
        }
      }
    }
  }

  return {
    slideCount: slideEntries.length,
    omml: { expected: expectedOmmlCount, actual: actualOmml },
    images: actualImages,
    boardMarginMm: BOARD_MARGIN_MM,
    layoutViolations
  };
}

export function exportLessonPptx({ irPath, outputPath, verify = true }) {
  if (!fs.existsSync(irPath)) {
    throw new Error(`Exam-Answer IR not found: ${irPath}`);
  }
  const ir = JSON.parse(fs.readFileSync(irPath, "utf8"));
  if (ir?.kind !== "exam-answer-ir") {
    throw new Error(`Unsupported IR kind in ${irPath}: ${ir?.kind}`);
  }

  const resolvedOutput = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });

  const slidePlans = planSlidesForIr(ir);

  // Collect all math expressions across all planned slides for a single-pass pandoc batch OMML conversion
  const allTex = [];
  for (const slide of slidePlans) {
    if (slide.kind !== "question") continue;
    for (const shape of slide.shapes) {
      if (!shape.paragraphs) continue;
      for (const runs of shape.paragraphs) {
        for (const r of runs) {
          if (r.type === "math") allTex.push(r.tex);
        }
      }
    }
  }
  const ommlMap = batchConvertLatexToOmml(allTex);

  const mediaMap = new Map(); // resolvedImagePath -> { mediaName, ext }
  const mediaExtensions = new Set();
  const mediaFiles = {};
  let mediaSeq = 0;

  const registerMedia = (imgPath) => {
    const abs = path.resolve(imgPath);
    if (!fs.existsSync(abs)) {
      throw new Error(`PPTX image asset not found: ${abs}`);
    }
    if (mediaMap.has(abs)) {
      return mediaMap.get(abs);
    }
    mediaSeq += 1;
    const ext = path.extname(abs).replace(/^\./, "").toLowerCase() || "png";
    const mediaName = `image${mediaSeq}.${ext}`;
    mediaExtensions.add(ext);
    mediaFiles[`ppt/media/${mediaName}`] = new Uint8Array(fs.readFileSync(abs));
    const entry = { mediaName, ext };
    mediaMap.set(abs, entry);
    return entry;
  };

  // Pre-register all media so Content_Types includes their extensions
  for (const slide of slidePlans) {
    if (slide.kind !== "question") continue;
    for (const shape of slide.shapes) {
      if (shape.kind === "image") {
        registerMedia(shape.imagePath);
      }
    }
  }

  const files = buildMinimalPptxSkeleton(slidePlans.length, mediaExtensions);
  Object.assign(files, mediaFiles);
  const enc = (s) => new TextEncoder().encode(s);

  for (let sIdx = 0; sIdx < slidePlans.length; sIdx += 1) {
    const slideNumber = sIdx + 1;
    const plan = slidePlans[sIdx];
    const rels = [
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`
    ];
    let nextRelId = 2;
    let nextShapeId = 2;
    const shapeXmls = [];
    const animatedShapeIds = [];

    if (plan.kind === "cover") {
      const titleXml = buildParagraphXml([{ type: "text", text: plan.title }], {
        fontSizePt: 38,
        colorHex: COLOR_BLUE,
        bold: true,
        ommlMap,
        spaceAfterPt: 16
      });
      const subXml = buildParagraphXml([{ type: "text", text: plan.subtitle }], {
        fontSizePt: 22,
        colorHex: COLOR_MUTED,
        ommlMap,
        spaceAfterPt: 8
      });
      shapeXmls.push(buildTextShapeXml({
        id: nextShapeId++,
        name: "CoverTitle",
        box: { x: 24, y: 62, w: SLIDE_W_MM - 48, h: 60 },
        paragraphsXml: titleXml + subXml
      }));
    } else {
      // Minimal top header (question number + type badge only, NO repeated exam title)
      const headerXml = buildParagraphXml([{ type: "text", text: plan.header }], {
        fontSizePt: 22,
        colorHex: COLOR_BLUE,
        bold: true,
        ommlMap,
        spaceAfterPt: 0
      });
      shapeXmls.push(buildTextShapeXml({
        id: nextShapeId++,
        name: "SlideHeader",
        box: { x: MARGIN_X_MM, y: HEADER_TOP_MM, w: 240, h: HEADER_H_MM },
        paragraphsXml: headerXml
      }));

      // Compact page counter top-right
      const pageXml = `<a:p><a:pPr algn="r"/><a:r><a:rPr lang="en-US" sz="1400" dirty="0"><a:solidFill><a:srgbClr val="${COLOR_MUTED}"/></a:solidFill><a:latin typeface="${BODY_FONT}"/></a:rPr><a:t>${slideNumber} / ${slidePlans.length}</a:t></a:r></a:p>`;
      shapeXmls.push(buildTextShapeXml({
        id: nextShapeId++,
        name: "PageNumber",
        box: { x: SLIDE_W_MM - MARGIN_X_MM - 50, y: HEADER_TOP_MM + 1, w: 50, h: HEADER_H_MM },
        paragraphsXml: pageXml
      }));

      for (const shape of plan.shapes) {
        if (shape.kind === "text" || shape.kind === "answer-card") {
          const spId = nextShapeId++;
          const isAnswer = shape.kind === "answer-card";
          const paragraphsXml = shape.paragraphs
            .map((runs, idx) => {
              const isLeadLabel = isAnswer && idx === 0 && runs[0]?.type === "text" && /^【/.test(runs[0].text);
              return buildParagraphXml(runs, {
                fontSizePt: shape.fontSizePt,
                colorHex: isLeadLabel ? COLOR_ANSWER_LABEL : shape.colorHex,
                bold: isLeadLabel,
                ommlMap,
                spaceAfterPt: 4
              });
            })
            .join("");

          shapeXmls.push(buildTextShapeXml({
            id: spId,
            name: `${shape.role}-${spId}`,
            box: shape.box,
            paragraphsXml,
            fillHex: isAnswer ? COLOR_ACCENT_BG : null,
            leftBarHex: isAnswer ? COLOR_BLUE : null
          }));
          if (shape.animateClick) {
            animatedShapeIds.push(spId);
          }
        } else if (shape.kind === "image") {
          const spId = nextShapeId++;
          const media = registerMedia(shape.imagePath);
          const rId = `rId${nextRelId++}`;
          rels.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${media.mediaName}"/>`);
          shapeXmls.push(buildPictureXml({
            id: spId,
            name: `${shape.role}-${spId}`,
            box: shape.box,
            rId
          }));
          if (shape.animateClick) {
            animatedShapeIds.push(spId);
          }
        }
      }
    }

    const timingXml = buildClickAppearTimingXml(animatedShapeIds);
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
      + `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" `
      + `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" `
      + `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" `
      + `xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" `
      + `xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" `
      + `xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" `
      + `mc:Ignorable="a14">`
      + `<p:cSld><p:spTree>`
      + `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>`
      + `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>`
      + shapeXmls.join("")
      + `</p:spTree></p:cSld>`
      + `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>`
      + timingXml
      + `</p:sld>`;

    files[`ppt/slides/slide${slideNumber}.xml`] = enc(slideXml);
    files[`ppt/slides/_rels/slide${slideNumber}.xml.rels`] = enc(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
      + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join("")}</Relationships>`
    );
  }

  const tempOut = path.join(path.dirname(resolvedOutput), `.classroom-pptx-${crypto.randomUUID()}.pptx`);
  let verification = null;
  try {
    fs.writeFileSync(tempOut, zipSync(files, { level: 6 }));
    if (verify) {
      verification = verifyLessonPptx(tempOut, { expectedOmmlCount: allTex.length, slidePlans });
    }
    renameWithRetry(tempOut, resolvedOutput);
  } finally {
    fs.rmSync(tempOut, { force: true });
  }

  return { outputPath: resolvedOutput, verification };
}

function main() {
  const options = parseArgvFlags(process.argv.slice(2), {
    stringFlags: { ir: true, output: true },
    booleanFlags: { "no-verify": true },
    help: true,
    unknownFlag: "error"
  });
  if (options.help || !options.ir || !options.output) {
    console.log("Usage: node export-lesson-pptx.mjs --ir <exam-answer-ir.json> --output <讲评课件.pptx> [--no-verify]");
    process.exitCode = options.help ? 0 : 2;
    return;
  }
  const callerCwd = process.env.INIT_CWD || process.cwd();
  const result = exportLessonPptx({
    irPath: path.resolve(callerCwd, options.ir),
    outputPath: path.resolve(callerCwd, options.output),
    verify: !options["no-verify"]
  });
  const v = result.verification;
  console.log(
    `Exported ${result.outputPath} (${v ? `${v.slideCount} slides, ${v.omml.actual}/${v.omml.expected} OMML, ${v.images} images, board margin ${v.boardMarginMm}mm` : "unverified"}).`
  );
}

if (isDirectInvocation(import.meta.url)) {
  main();
}
