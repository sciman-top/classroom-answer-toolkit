import assert from "node:assert/strict";
import test from "node:test";
import { parseAnswerMarkdown } from "./parse-exam-docx.mjs";

test("parseAnswerMarkdown parses compact choice rows and numbered subquestions", () => {
  const md = [
    "# 物理试卷参考答案",
    "",
    "## 一、选择题",
    "",
    "1—5：B、C、A、D、C",
    "",
    "## 二、非选择题",
    "",
    "11. （1）不是。",
    "（2）$s=vt=12\\,\\mathrm{m}$。",
    "",
    "## 待复核注记",
    "忽略此段。"
  ].join("\n");

  const map = parseAnswerMarkdown(md);
  assert.equal(map.get(1).leadText, "B");
  assert.equal(map.get(5).leadText, "C");
  assert.equal(map.get(11).subAnswers.length, 2);
  assert.equal(map.get(11).subAnswers[0].label, "（1）");
  assert.equal(map.get(11).subAnswers[1].label, "（2）");
  assert.match(map.get(11).subAnswers[1].text, /12\\,\\mathrm\{m\}/);
});
