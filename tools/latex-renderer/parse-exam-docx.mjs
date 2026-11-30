import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDirectInvocation, parseArgvFlags } from "../shared.mjs";
import { writeTextFileAtomic } from "../atomic-write.mjs";

const PANDOC_MIN_MAJOR = 3;

function resolvePandoc() {
  const probe = spawnSync("pandoc", ["--version"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  if (probe.error || probe.status !== 0) {
    throw new Error("pandoc 3+ is required to parse DOCX exam files.");
  }
  const versionLine = probe.stdout.split("\n", 1)[0] ?? "";
  const major = Number.parseInt(versionLine.replace(/^pandoc(?:\.exe)?\s+v?/, ""), 10);
  if (!Number.isFinite(major) || major < PANDOC_MIN_MAJOR) {
    throw new Error(`pandoc ${versionLine.trim()} is too old; pandoc ${PANDOC_MIN_MAJOR}+ is required.`);
  }
  return versionLine.trim();
}

function readPngDimensions(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    const header = Buffer.alloc(24);
    fs.readSync(fd, header, 0, 24, 0);
    fs.closeSync(fd);
    if (header.toString("ascii", 1, 4) === "PNG") {
      return { widthPx: header.readUInt32BE(16), heightPx: header.readUInt32BE(20) };
    }
  } catch {
    // Non-PNG or unreadable; fall back to null.
  }
  return null;
}

function cleanPandocText(text) {
  return text
    .replace(/\\([.\[\]()_*`#+\-!~])/g, "$1")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractImagesFromMarkdownBlock(block, baseDir) {
  const images = [];
  const pattern = /!\[([^\]]*)\]\(([^)\s]+)(?:[^)]*)\)(?:\{([^}]*)\})?/g;
  const textWithoutImages = block.replace(pattern, (_match, alt, rawPath, attrs = "") => {
    const cleanedPath = rawPath.replace(/^<|>$/g, "");
    const resolvedPath = path.isAbsolute(cleanedPath)
      ? cleanedPath
      : path.resolve(baseDir, cleanedPath);
    const widthMatch = /width="([\d.]+)in"/i.exec(attrs);
    const heightMatch = /height="([\d.]+)in"/i.exec(attrs);
    const dims = fs.existsSync(resolvedPath) ? readPngDimensions(resolvedPath) : null;
    const ext = path.extname(resolvedPath).toLowerCase();
    // Skip tiny decorative icons (e.g., watermark logos <= 0.45 in) or inline WMF equations when collecting figures
    const widthIn = widthMatch ? Number(widthMatch[1]) : null;
    const heightIn = heightMatch ? Number(heightMatch[1]) : null;
    if (ext === ".png" || ext === ".jpg" || ext === ".jpeg") {
      images.push({
        path: resolvedPath,
        alt: /zxxk|学科网/i.test(alt) ? "" : alt.trim(),
        widthIn,
        heightIn,
        ...(dims ?? {})
      });
    }
    return "";
  });
  return { text: cleanPandocText(textWithoutImages), images };
}

function runPandocDocxToMarkdown(docxPath, mediaOutDir) {
  resolvePandoc();
  fs.mkdirSync(mediaOutDir, { recursive: true });
  const run = spawnSync(
    "pandoc",
    [
      docxPath,
      "--from", "docx",
      "--to", "markdown+tex_math_dollars",
      "--wrap=none",
      "--extract-media", mediaOutDir
    ],
    { encoding: "utf8", windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 }
  );
  if (run.error) {
    throw new Error(`Failed to invoke pandoc on ${docxPath}: ${run.error.message}`);
  }
  if (run.status !== 0) {
    throw new Error(`pandoc failed on ${docxPath}: ${run.stderr.trim()}`);
  }
  return run.stdout.replace(/\r\n/g, "\n");
}

function classifyQuestionType(sectionTitle, text, options, hasAnswerGraphic) {
  if (options.length >= 2 || (/选择/.test(sectionTitle) && !/非选择/.test(sectionTitle))) {
    return "choice";
  }
  if (hasAnswerGraphic || /画出|作图|作出|光路图|受力示意图|力臂/.test(text)) {
    return "drawing";
  }
  if (/实验|探究|测出|测量|器材|步骤/.test(text)) {
    return "experiment";
  }
  if (/求[：:]|计算|多大|多少\s*[A-Za-zΩ℃]|效率|功率|压强|浮力|热量/.test(text)) {
    return "calculation";
  }
  return "fill";
}

function extractOptionsFromLines(lines) {
  const options = [];
  const remaining = [];
  const optionLinePattern = /(?:^|\s+)([A-D])[.．、]\s*/g;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^[A-D][.．、]\s*/.test(trimmed)) {
      const matches = [...trimmed.matchAll(optionLinePattern)];
      for (let i = 0; i < matches.length; i += 1) {
        const label = matches[i][1];
        const start = matches[i].index + matches[i][0].length;
        const end = i + 1 < matches.length ? matches[i + 1].index : trimmed.length;
        options.push({ label, text: trimmed.slice(start, end).trim() });
      }
    } else {
      remaining.push(line);
    }
  }
  return { options, stemLines: remaining };
}

function splitSubQuestions(text) {
  const lines = text.split("\n");
  const leadLines = [];
  const subQuestions = [];
  let current = null;
  const subPattern = /^[（(](\d+)[）)]\s*(.*)$/;

  for (const line of lines) {
    const trimmed = line.trim();
    const match = subPattern.exec(trimmed);
    if (match) {
      if (current) {
        subQuestions.push({ label: current.label, text: current.lines.join("\n").trim() });
      }
      current = { label: `（${match[1]}）`, lines: match[2] ? [match[2]] : [] };
    } else if (current) {
      current.lines.push(trimmed);
    } else {
      leadLines.push(trimmed);
    }
  }
  if (current) {
    subQuestions.push({ label: current.label, text: current.lines.join("\n").trim() });
  }
  return {
    leadText: leadLines.join("\n").trim(),
    subQuestions
  };
}

export function parseAnswerMarkdown(answerMarkdown, answerMdPath) {
  const answerDir = answerMdPath ? path.dirname(path.resolve(answerMdPath)) : process.cwd();
  const lines = answerMarkdown.replace(/\r\n/g, "\n").split("\n");
  const answersByNumber = new Map();
  let currentNumber = null;
  let currentLines = [];
  let inReviewNotes = false;

  const flushCurrent = () => {
    if (currentNumber === null) {
      return;
    }
    const raw = currentLines.join("\n").trim();
    const graphics = [];
    const cleaned = raw.replace(/<!--\s*answer-graphic:\s*(.+?)\s*-->/g, (_m, rel) => {
      const placementPath = path.resolve(answerDir, rel.trim());
      if (fs.existsSync(placementPath)) {
        const placement = JSON.parse(fs.readFileSync(placementPath, "utf8"));
        const previewPath = placement.previewPath
          ? path.resolve(path.dirname(placementPath), placement.previewPath)
          : null;
        if (previewPath && fs.existsSync(previewPath)) {
          graphics.push({
            placementPath,
            previewPath,
            questionRef: placement.questionRef ?? String(currentNumber),
            figureWidthMm: placement.figureWidthMm ?? 110,
            ...(readPngDimensions(previewPath) ?? {})
          });
        }
      }
      return "";
    }).trim();

    const subSplit = splitSubQuestions(cleaned);
    answersByNumber.set(currentNumber, {
      rawText: cleaned,
      leadText: subSplit.leadText,
      subAnswers: subSplit.subQuestions,
      graphics
    });
    currentNumber = null;
    currentLines = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s*待复核注记/.test(trimmed)) {
      flushCurrent();
      inReviewNotes = true;
      continue;
    }
    if (inReviewNotes) {
      continue;
    }

    // Compact choice row: e.g. "1—5：B、C、A、D、C" or "1-5: B C A D C"
    const choiceRow = /^(\d{1,3})\s*[—\-～~]\s*(\d{1,3})\s*[：:]\s*(.+)$/.exec(trimmed);
    if (choiceRow) {
      flushCurrent();
      const startNum = Number(choiceRow[1]);
      const letters = choiceRow[3].split(/[、,，\s]+/).map((s) => s.trim()).filter(Boolean);
      letters.forEach((letter, idx) => {
        answersByNumber.set(startNum + idx, {
          rawText: letter,
          leadText: letter,
          subAnswers: [],
          graphics: []
        });
      });
      continue;
    }

    const qStart = /^(\d{1,3})[.．、]\s*(.*)$/.exec(trimmed);
    if (qStart && !/^##/.test(trimmed)) {
      flushCurrent();
      currentNumber = Number(qStart[1]);
      currentLines = [qStart[2]];
      continue;
    }

    if (currentNumber !== null) {
      if (/^##\s+/.test(trimmed)) {
        flushCurrent();
      } else {
        currentLines.push(line);
      }
    }
  }
  flushCurrent();
  return answersByNumber;
}

export function extractReferenceAnswerGraphics(referenceDocxPath, assetsDir) {
  const refMediaDir = path.join(assetsDir, "reference-media");
  const md = runPandocDocxToMarkdown(referenceDocxPath, refMediaDir);
  const lines = md.split("\n");
  const graphicsByQuestion = new Map();
  let currentQ = null;
  let inAnswerSection = false;
  let seenFirstSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\*{0,2}[一二三四五六七八九十]+[、.．]/.test(trimmed)) {
      seenFirstSection = true;
      continue;
    }
    if (!seenFirstSection) {
      continue;
    }
    const qMatch = /^(\d{1,3})\\?[.．、]\s*/.exec(trimmed);
    if (qMatch) {
      const qNum = Number(qMatch[1]);
      if (qNum >= 1 && qNum <= 40) {
        currentQ = qNum;
        inAnswerSection = false;
      }
    }
    if (/【答案】/.test(trimmed)) {
      inAnswerSection = true;
    } else if (/【解析】|【详解】|【分析】/.test(trimmed)) {
      inAnswerSection = false;
    }

    if (currentQ !== null && inAnswerSection) {
      const { images } = extractImagesFromMarkdownBlock(trimmed, refMediaDir);
      for (const img of images) {
        // Real drawing-answer diagrams are substantially taller than inline equation PNGs (typically 20-55px tall)
        const isDiagram = (img.widthPx && img.widthPx >= 150 && img.heightPx && img.heightPx >= 85)
          || (img.widthIn && img.widthIn >= 1.2 && img.heightIn && img.heightIn >= 0.7);
        if (isDiagram) {
          if (!graphicsByQuestion.has(currentQ)) {
            graphicsByQuestion.set(currentQ, []);
          }
          graphicsByQuestion.get(currentQ).push(img);
        }
      }
    }
  }
  return graphicsByQuestion;
}

export function parseExamDocxToIr({ examDocxPath, answerMdPath, referenceDocxPath = null, assetsDir, outputPath = null }) {
  if (!fs.existsSync(examDocxPath)) {
    throw new Error(`Source exam DOCX not found: ${examDocxPath}`);
  }
  const resolvedAssetsDir = path.resolve(assetsDir);
  fs.mkdirSync(resolvedAssetsDir, { recursive: true });

  const examMediaDir = path.join(resolvedAssetsDir, "exam-media");
  const examMarkdown = runPandocDocxToMarkdown(examDocxPath, examMediaDir);
  const lines = examMarkdown.split("\n");

  let examTitle = path.basename(examDocxPath, path.extname(examDocxPath));
  let currentSection = "";
  let seenFirstSection = false;
  const rawQuestions = [];
  let currentQ = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!seenFirstSection && /20\d{2}.*考试|物理/.test(trimmed) && !/注意事项|秘密/.test(trimmed)) {
      const cleanTitle = cleanPandocText(trimmed.replace(/\*\*/g, ""));
      if (cleanTitle.length >= 4 && cleanTitle.length <= 40) {
        examTitle = cleanTitle;
      }
    }
    const sectionMatch = /^\*{0,2}([一二三四五六七八九十]+[、.．][^：:。\n]{2,20})/.exec(trimmed);
    if (sectionMatch && /选择|填空|非选择|实验|计算|作图/.test(sectionMatch[1])) {
      if (currentQ) {
        rawQuestions.push(currentQ);
        currentQ = null;
      }
      currentSection = cleanPandocText(sectionMatch[1].replace(/\*\*/g, ""));
      seenFirstSection = true;
      continue;
    }
    if (!seenFirstSection) {
      continue;
    }

    const qMatch = /^(\d{1,3})\\?[.．、]\s*(.*)$/.exec(trimmed);
    if (qMatch) {
      const num = Number(qMatch[1]);
      const expectedNext = rawQuestions.length === 0 && !currentQ ? 1 : ((currentQ?.number ?? rawQuestions[rawQuestions.length - 1]?.number ?? 0) + 1);
      if (num === expectedNext || (num > (currentQ?.number ?? 0) && num <= expectedNext + 2)) {
        if (currentQ) {
          rawQuestions.push(currentQ);
        }
        currentQ = {
          number: num,
          sectionTitle: currentSection,
          lines: [qMatch[2]]
        };
        continue;
      }
    }

    if (currentQ) {
      currentQ.lines.push(line);
    }
  }
  if (currentQ) {
    rawQuestions.push(currentQ);
  }

  const answersByNumber = answerMdPath && fs.existsSync(answerMdPath)
    ? parseAnswerMarkdown(fs.readFileSync(answerMdPath, "utf8"), answerMdPath)
    : new Map();

  const refGraphicsByQuestion = referenceDocxPath && fs.existsSync(referenceDocxPath)
    ? extractReferenceAnswerGraphics(referenceDocxPath, resolvedAssetsDir)
    : new Map();

  const questions = rawQuestions.map((raw) => {
    const joined = raw.lines.join("\n");
    const { text, images } = extractImagesFromMarkdownBlock(joined, examMediaDir);
    const figures = images.filter((img) => (img.widthPx && img.widthPx >= 100) || (img.widthIn && img.widthIn >= 0.7));
    const { options, stemLines } = extractOptionsFromLines(text.split("\n"));
    const stemText = stemLines.join("\n").trim();
    const subSplit = splitSubQuestions(stemText);
    const answerEntry = answersByNumber.get(raw.number) ?? null;
    const refAnswerGraphics = refGraphicsByQuestion.get(raw.number) ?? [];
    const answerGraphics = [
      ...(answerEntry?.graphics ?? []).map((g) => ({
        path: g.previewPath,
        questionRef: g.questionRef,
        figureWidthMm: g.figureWidthMm,
        widthPx: g.widthPx,
        heightPx: g.heightPx
      })),
      ...refAnswerGraphics.map((g, idx) => ({
        path: g.path,
        questionRef: `${raw.number}-${idx + 1}`,
        figureWidthMm: 110,
        widthPx: g.widthPx,
        heightPx: g.heightPx
      }))
    ];

    // Deduplicate answer graphics by file path
    const uniqueAnswerGraphics = [];
    const seenPaths = new Set();
    for (const g of answerGraphics) {
      const key = path.resolve(g.path).toLowerCase();
      if (!seenPaths.has(key)) {
        seenPaths.add(key);
        uniqueAnswerGraphics.push(g);
      }
    }

    const questionType = classifyQuestionType(
      raw.sectionTitle,
      stemText,
      options,
      uniqueAnswerGraphics.length > 0
    );

    const subQuestions = subSplit.subQuestions.map((sq) => {
      const matchedAnswer = answerEntry?.subAnswers.find((sa) => sa.label === sq.label) ?? null;
      return {
        label: sq.label,
        prompt: sq.text,
        answer: matchedAnswer?.text ?? ""
      };
    });

    return {
      number: raw.number,
      sectionTitle: raw.sectionTitle,
      questionType,
      stem: subQuestions.length > 0 ? subSplit.leadText : stemText,
      options,
      figures,
      subQuestions,
      answer: {
        rawText: answerEntry?.rawText ?? "",
        leadText: answerEntry?.leadText ?? "",
        subAnswers: answerEntry?.subAnswers ?? [],
        graphics: uniqueAnswerGraphics
      }
    };
  });

  const ir = {
    schemaVersion: "1.0",
    kind: "exam-answer-ir",
    generatedAt: new Date().toISOString(),
    examTitle,
    sourceExamPath: path.resolve(examDocxPath),
    answerMarkdownPath: answerMdPath ? path.resolve(answerMdPath) : null,
    referenceDocxPath: referenceDocxPath ? path.resolve(referenceDocxPath) : null,
    questionCount: questions.length,
    questions
  };

  if (outputPath) {
    writeTextFileAtomic(path.resolve(outputPath), `${JSON.stringify(ir, null, 2)}\n`);
  }

  return ir;
}

function main() {
  const options = parseArgvFlags(process.argv.slice(2), {
    stringFlags: {
      exam: true,
      "answer-md": "answerMd",
      "reference-docx": "referenceDocx",
      "assets-dir": "assetsDir",
      out: true
    },
    help: true,
    unknownFlag: "error"
  });
  if (options.help || !options.exam || !options.out) {
    console.log("Usage: node parse-exam-docx.mjs --exam <原卷.docx> --out <exam-answer-ir.json> [--answer-md <答案.md>] [--reference-docx <解析版.docx>] [--assets-dir <dir>]");
    process.exitCode = options.help ? 0 : 2;
    return;
  }
  const callerCwd = process.env.INIT_CWD || process.cwd();
  const outPath = path.resolve(callerCwd, options.out);
  const assetsDir = options.assetsDir
    ? path.resolve(callerCwd, options.assetsDir)
    : path.join(path.dirname(outPath), "ir-assets");

  const ir = parseExamDocxToIr({
    examDocxPath: path.resolve(callerCwd, options.exam),
    answerMdPath: options.answerMd ? path.resolve(callerCwd, options.answerMd) : null,
    referenceDocxPath: options.referenceDocx ? path.resolve(callerCwd, options.referenceDocx) : null,
    assetsDir,
    outputPath: outPath
  });
  const totalAnswerGraphics = ir.questions.reduce((acc, q) => acc + q.answer.graphics.length, 0);
  console.log(`Parsed ${ir.questionCount} questions (${totalAnswerGraphics} reference/controlled answer graphic(s)) -> ${outPath}`);
}

if (isDirectInvocation(import.meta.url)) {
  main();
}
