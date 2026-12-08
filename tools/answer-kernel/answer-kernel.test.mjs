import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { validateAnswerIR } from "./schema.mjs";
import { verifyCalculationStep, verifyAnswerIRCalculations } from "./physics-calc-verifier.mjs";
import { renderAnswerIRToMarkdown } from "./render-ir-to-md.mjs";
import { solveAndRepairQuestion } from "./solve-and-repair.mjs";
import { buildArchiveScorecard } from "./scorecard.mjs";
import { compileAnswerIR } from "./compile-ir.mjs";
import { buildStructuredProbePayload } from "./probe-structured-output.mjs";

test("physics-calc-verifier verifies unit conversions (kW·h, cm^3, °C, %) and catches arithmetic/dimension errors", () => {
  // Valid: t = W/P = 4.8 kW·h / 0.080 kW = 60 h
  assert.deepEqual(
    verifyCalculationStep({
      latexFormula: "t=\\frac{W}{P}",
      operation: "div",
      givens: [
        { symbol: "W", value: 4.8, unit: "kW·h" },
        { symbol: "P", value: 0.08, unit: "kW" }
      ],
      result: { symbol: "t", value: 60, unit: "h" }
    }),
    []
  );

  // Valid efficiency ratio: 1.008e4 J / 1.2e4 J = 84%
  assert.deepEqual(
    verifyCalculationStep({
      latexFormula: "\\eta=\\frac{Q_{\\text{吸}}}{W_{\\text{电}}}",
      operation: "ratio_percent",
      givens: [
        { symbol: "Q", value: 1.008e4, unit: "J" },
        { symbol: "W", value: 1.2e4, unit: "J" }
      ],
      result: { symbol: "\\eta", value: 84, unit: "%" }
    }),
    []
  );

  // Arithmetic error: 4.8 kW·h / 0.08 kW wrongly claimed as 6 h
  const arithErrors = verifyCalculationStep({
    latexFormula: "t=\\frac{W}{P}",
    operation: "div",
    givens: [
      { symbol: "W", value: 4.8, unit: "kW·h" },
      { symbol: "P", value: 0.08, unit: "kW" }
    ],
    result: { symbol: "t", value: 6, unit: "h" }
  });
  assert.equal(arithErrors.length, 1);
  assert.equal(arithErrors[0].ruleId, "physics.arithmetic-mismatch");

  // Dimension mismatch: W / P claimed in J instead of h/s
  const dimErrors = verifyCalculationStep({
    latexFormula: "t=\\frac{W}{P}",
    operation: "div",
    givens: [
      { symbol: "W", value: 4.8, unit: "kW·h" },
      { symbol: "P", value: 0.08, unit: "kW" }
    ],
    result: { symbol: "t", value: 60, unit: "J" }
  });
  assert.equal(dimErrors.length, 1);
  assert.equal(dimErrors[0].ruleId, "physics.dimension-mismatch");
});

test("solveAndRepairQuestion catches forbidden R=U^2/P and repairs only that question into stepwise I=P/U, R=U/I", async () => {
  const brokenQ16 = {
    number: 16,
    scratchpad: "内部草稿：高温挡 550W，220V，不应出现在终稿中。",
    subQuestions: [
      {
        label: "（1）",
        parts: [
          {
            kind: "calculation",
            steps: [
              {
                latexFormula: "R=\\frac{U^2}{P}",
                operation: "div",
                givens: [
                  { symbol: "U", value: 220, unit: "V", power: 2 },
                  { symbol: "P", value: 550, unit: "W" }
                ],
                result: { symbol: "R", value: 88, unit: "Ω" }
              }
            ]
          }
        ]
      }
    ]
  };

  const result = await solveAndRepairQuestion(brokenQ16, {
    expectedSlots: ["（1）"],
    maxRetries: 2,
    repairFn: (item, errors) => {
      assert.ok(errors.some((e) => e.ruleId === "physics.forbidden-derived-formula"));
      const patched = structuredClone(item);
      patched.subQuestions[0].parts[0].steps = [
        {
          latexFormula: "I=\\frac{P}{U}",
          operation: "div",
          givens: [
            { symbol: "P", value: 550, unit: "W" },
            { symbol: "U", value: 220, unit: "V" }
          ],
          result: { symbol: "I", value: 2.5, unit: "A" }
        },
        {
          latexFormula: "R=\\frac{U}{I}",
          operation: "div",
          givens: [
            { symbol: "U", value: 220, unit: "V" },
            { symbol: "I", value: 2.5, unit: "A" }
          ],
          result: { symbol: "R", value: 88, unit: "Ω" }
        }
      ];
      return patched;
    }
  });

  assert.equal(result.status, "passed");
  assert.equal(result.attempts, 2);
  assert.ok(!result.renderedMarkdown.includes("内部草稿"));
  assert.ok(result.renderedMarkdown.includes("I=\\frac{P}{U}"));
  assert.ok(result.renderedMarkdown.includes("R=\\frac{U}{I}"));
});

test("solveAndRepairQuestion flags unresolved missing-slot or arithmetic errors as needs_human_review", async () => {
  const broken = {
    number: 17,
    subQuestions: [
      {
        label: "（1）",
        parts: [{ kind: "text", text: "0.6 A" }]
      }
    ]
  };

  const result = await solveAndRepairQuestion(broken, {
    expectedSlots: ["（1）", "（2）"],
    maxRetries: 1,
    repairFn: (item) => item // Simulate failed repair
  });

  assert.equal(result.status, "needs_human_review");
  assert.equal(result.item.needsHumanReview, true);
  assert.match(result.item.reviewReason, /structure\.missing-subquestion-slot/);
});

test("end-to-end AnswerIR compiles deterministically and passes validate-answer-markdown --strict-lint with zero warnings", () => {
  const ir = {
    schemaVersion: "2.0",
    title: "物理试卷参考答案",
    subjectPack: "junior-physics-answer",
    sections: [
      {
        title: "一、选择题",
        kind: "choice",
        items: [
          { number: 1, answer: "B", scratchpad: "响度与振幅有关" },
          { number: 2, answer: "A" },
          { number: 3, answer: "A" },
          { number: 4, answer: "D" },
          { number: 5, answer: "A" }
        ]
      },
      {
        title: "二、非选择题",
        kind: "non-choice",
        items: [
          {
            number: 6,
            scratchpad: "隐藏思考过程，绝不输出",
            subQuestions: [
              {
                label: "（1）",
                parts: [
                  { kind: "text", text: "滑动变阻器\"一上一下\"接入，温度升高 $25\\,^\\circ\\mathrm{C}$。" }
                ]
              },
              {
                label: "（2）",
                parts: [
                  {
                    kind: "calculation",
                    steps: [
                      {
                        latexFormula: "I=\\frac{P}{U}",
                        operation: "div",
                        givens: [
                          { symbol: "P", value: 550, unit: "W" },
                          { symbol: "U", value: 220, unit: "V" }
                        ],
                        result: { symbol: "I", value: 2.5, unit: "A" }
                      },
                      {
                        latexFormula: "R=\\frac{U}{I}",
                        operation: "div",
                        givens: [
                          { symbol: "U", value: 220, unit: "V" },
                          { symbol: "I", value: 2.5, unit: "A" }
                        ],
                        result: { symbol: "R", value: 88, unit: "Ω" }
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  };

  assert.deepEqual(validateAnswerIR(ir), []);
  assert.deepEqual(verifyAnswerIRCalculations(ir), []);

  const { markdown, reviewQueue } = renderAnswerIRToMarkdown(ir);
  assert.deepEqual(reviewQueue, []);
  assert.ok(!markdown.includes("隐藏思考过程"));
  assert.ok(markdown.includes("1—5：B、A、A、D、A"));
  assert.ok(markdown.includes("“一上一下”"));
  assert.ok(markdown.includes("25\\,{}^\\circ\\mathrm{C}"));

  // Feed compiled Markdown straight into the existing mandatory delivery gate with --strict-lint
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "answer-kernel-e2e-"));
  const mdPath = path.join(tmpDir, "e2e-answer.md");
  fs.writeFileSync(mdPath, markdown, "utf8");
  try {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const validatorPath = path.resolve(thisDir, "../latex-renderer/validate-answer-markdown.mjs");
    const run = spawnSync(process.execPath, [validatorPath, mdPath, "--strict-lint"], {
      encoding: "utf8"
    });
    assert.equal(run.status, 0, `Validator failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
    assert.equal(run.stderr.trim(), "", `Expected zero warnings, got:\n${run.stderr}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildArchiveScorecard runs offline across repo archives", () => {
  const scorecard = buildArchiveScorecard();
  assert.ok(scorecard.delivered.files >= 12);
  assert.ok(scorecard.blind.files >= 20);
});

test("all golden-cases/*.json regression fixtures satisfy their expectations", () => {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const casesDir = path.join(thisDir, "golden-cases");
  const files = fs.readdirSync(casesDir).filter((f) => f.endsWith(".json")).sort();
  assert.ok(files.length >= 3, "Expected at least 3 golden regression cases");

  for (const file of files) {
    const fixture = JSON.parse(fs.readFileSync(path.join(casesDir, file), "utf8"));
    const res = compileAnswerIR(fixture.ir);
    assert.equal(res.ok, fixture.expect.ok, `Fixture ${file} ok mismatch: ${JSON.stringify(res.errors)}`);

    if (fixture.expect.ok) {
      if (typeof fixture.expect.maxWarnings === "number") {
        assert.ok(res.warnings.length <= fixture.expect.maxWarnings, `Fixture ${file} warnings: ${JSON.stringify(res.warnings)}`);
      }
      if (typeof fixture.expect.reviewQueueLength === "number") {
        assert.equal(res.reviewQueue.length, fixture.expect.reviewQueueLength, `Fixture ${file} reviewQueue length`);
      }
      for (const needle of fixture.expect.mustInclude || []) {
        assert.ok(res.markdown.includes(needle), `Fixture ${file} missing "${needle}" in:\n${res.markdown}`);
      }
      for (const forbidden of fixture.expect.mustNotInclude || []) {
        assert.ok(!res.markdown.includes(forbidden), `Fixture ${file} unexpectedly contains "${forbidden}"`);
      }
    } else if (Array.isArray(fixture.expect.expectedErrorRuleIds)) {
      const actualIds = new Set(res.errors.map((e) => e.ruleId));
      for (const expectedId of fixture.expect.expectedErrorRuleIds) {
        assert.ok(actualIds.has(expectedId), `Fixture ${file} missing expected error ruleId ${expectedId}`);
      }
    }
  }
});

test("buildStructuredProbePayload builds strict json_schema payloads for responses and chat-completions styles", () => {
  const resp = buildStructuredProbePayload({
    apiStyle: "responses",
    baseUrl: "https://example.invalid/v1/",
    model: "test-model"
  });
  assert.equal(resp.url, "https://example.invalid/v1/responses");
  assert.equal(resp.body.text.format.type, "json_schema");
  assert.equal(resp.body.text.format.strict, true);

  const chat = buildStructuredProbePayload({
    apiStyle: "chat-completions",
    baseUrl: "https://example.invalid/v1",
    model: "test-model"
  });
  assert.equal(chat.url, "https://example.invalid/v1/chat/completions");
  assert.equal(chat.body.response_format.type, "json_schema");
  assert.equal(chat.body.response_format.json_schema.strict, true);
});
