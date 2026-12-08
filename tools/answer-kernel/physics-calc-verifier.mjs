/**
 * Deterministic junior-high physics arithmetic & dimensional verifier.
 *
 * Verifies structured calculation steps directly from AnswerIR without
 * executing arbitrary LLM-generated code.
 *
 * Dimension vector: [M (kg), L (m), T (s), I (A), Theta (K/°C)]
 */

const UNIT_DEFS = Object.freeze({
  // Dimensionless / ratio
  "": { factor: 1, dim: [0, 0, 0, 0, 0], latex: "" },
  "1": { factor: 1, dim: [0, 0, 0, 0, 0], latex: "" },
  "%": { factor: 0.01, dim: [0, 0, 0, 0, 0], latex: "\\%" },

  // Mass [1,0,0,0,0]
  "kg": { factor: 1, dim: [1, 0, 0, 0, 0], latex: "\\mathrm{kg}" },
  "g": { factor: 1e-3, dim: [1, 0, 0, 0, 0], latex: "\\mathrm{g}" },
  "mg": { factor: 1e-6, dim: [1, 0, 0, 0, 0], latex: "\\mathrm{mg}" },
  "t": { factor: 1e3, dim: [1, 0, 0, 0, 0], latex: "\\mathrm{t}" },

  // Length [0,1,0,0,0]
  "m": { factor: 1, dim: [0, 1, 0, 0, 0], latex: "\\mathrm{m}" },
  "km": { factor: 1e3, dim: [0, 1, 0, 0, 0], latex: "\\mathrm{km}" },
  "dm": { factor: 0.1, dim: [0, 1, 0, 0, 0], latex: "\\mathrm{dm}" },
  "cm": { factor: 0.01, dim: [0, 1, 0, 0, 0], latex: "\\mathrm{cm}" },
  "mm": { factor: 1e-3, dim: [0, 1, 0, 0, 0], latex: "\\mathrm{mm}" },

  // Time [0,0,1,0,0]
  "s": { factor: 1, dim: [0, 0, 1, 0, 0], latex: "\\mathrm{s}" },
  "min": { factor: 60, dim: [0, 0, 1, 0, 0], latex: "\\mathrm{min}" },
  "h": { factor: 3600, dim: [0, 0, 1, 0, 0], latex: "\\mathrm{h}" },

  // Area [0,2,0,0,0]
  "m^2": { factor: 1, dim: [0, 2, 0, 0, 0], latex: "\\mathrm{m^2}" },
  "dm^2": { factor: 1e-2, dim: [0, 2, 0, 0, 0], latex: "\\mathrm{dm^2}" },
  "cm^2": { factor: 1e-4, dim: [0, 2, 0, 0, 0], latex: "\\mathrm{cm^2}" },

  // Volume [0,3,0,0,0]
  "m^3": { factor: 1, dim: [0, 3, 0, 0, 0], latex: "\\mathrm{m^3}" },
  "dm^3": { factor: 1e-3, dim: [0, 3, 0, 0, 0], latex: "\\mathrm{dm^3}" },
  "L": { factor: 1e-3, dim: [0, 3, 0, 0, 0], latex: "\\mathrm{L}" },
  "cm^3": { factor: 1e-6, dim: [0, 3, 0, 0, 0], latex: "\\mathrm{cm^3}" },
  "mL": { factor: 1e-6, dim: [0, 3, 0, 0, 0], latex: "\\mathrm{mL}" },

  // Speed [0,1,-1,0,0]
  "m/s": { factor: 1, dim: [0, 1, -1, 0, 0], latex: "\\mathrm{m/s}" },
  "km/h": { factor: 1 / 3.6, dim: [0, 1, -1, 0, 0], latex: "\\mathrm{km/h}" },

  // Density [1,-3,0,0,0]
  "kg/m^3": { factor: 1, dim: [1, -3, 0, 0, 0], latex: "\\mathrm{kg/m^3}" },
  "g/cm^3": { factor: 1e3, dim: [1, -3, 0, 0, 0], latex: "\\mathrm{g/cm^3}" },

  // Force [1,1,-2,0,0]
  "N": { factor: 1, dim: [1, 1, -2, 0, 0], latex: "\\mathrm{N}" },
  "kN": { factor: 1e3, dim: [1, 1, -2, 0, 0], latex: "\\mathrm{kN}" },

  // Gravity g [0,1,-2,0,0]
  "N/kg": { factor: 1, dim: [0, 1, -2, 0, 0], latex: "\\mathrm{N/kg}" },

  // Pressure [1,-1,-2,0,0]
  "Pa": { factor: 1, dim: [1, -1, -2, 0, 0], latex: "\\mathrm{Pa}" },
  "kPa": { factor: 1e3, dim: [1, -1, -2, 0, 0], latex: "\\mathrm{kPa}" },
  "MPa": { factor: 1e6, dim: [1, -1, -2, 0, 0], latex: "\\mathrm{MPa}" },

  // Energy / Work / Heat [1,2,-2,0,0]
  "J": { factor: 1, dim: [1, 2, -2, 0, 0], latex: "\\mathrm{J}" },
  "kJ": { factor: 1e3, dim: [1, 2, -2, 0, 0], latex: "\\mathrm{kJ}" },
  "MJ": { factor: 1e6, dim: [1, 2, -2, 0, 0], latex: "\\mathrm{MJ}" },
  "kW·h": { factor: 3.6e6, dim: [1, 2, -2, 0, 0], latex: "\\mathrm{kW\\cdot h}" },
  "kWh": { factor: 3.6e6, dim: [1, 2, -2, 0, 0], latex: "\\mathrm{kW\\cdot h}" },

  // Power [1,2,-3,0,0]
  "W": { factor: 1, dim: [1, 2, -3, 0, 0], latex: "\\mathrm{W}" },
  "kW": { factor: 1e3, dim: [1, 2, -3, 0, 0], latex: "\\mathrm{kW}" },
  "MW": { factor: 1e6, dim: [1, 2, -3, 0, 0], latex: "\\mathrm{MW}" },

  // Current [0,0,0,1,0]
  "A": { factor: 1, dim: [0, 0, 0, 1, 0], latex: "\\mathrm{A}" },
  "mA": { factor: 1e-3, dim: [0, 0, 0, 1, 0], latex: "\\mathrm{mA}" },

  // Voltage [1,2,-3,-1,0]
  "V": { factor: 1, dim: [1, 2, -3, -1, 0], latex: "\\mathrm{V}" },
  "kV": { factor: 1e3, dim: [1, 2, -3, -1, 0], latex: "\\mathrm{kV}" },
  "mV": { factor: 1e-3, dim: [1, 2, -3, -1, 0], latex: "\\mathrm{mV}" },

  // Resistance [1,2,-3,-2,0]
  "Ω": { factor: 1, dim: [1, 2, -3, -2, 0], latex: "\\Omega" },
  "ohm": { factor: 1, dim: [1, 2, -3, -2, 0], latex: "\\Omega" },
  "kΩ": { factor: 1e3, dim: [1, 2, -3, -2, 0], latex: "\\mathrm{k}\\Omega" },
  "MΩ": { factor: 1e6, dim: [1, 2, -3, -2, 0], latex: "\\mathrm{M}\\Omega" },

  // Temperature delta [0,0,0,0,1]
  "°C": { factor: 1, dim: [0, 0, 0, 0, 1], latex: "{}^\\circ\\mathrm{C}" },
  "℃": { factor: 1, dim: [0, 0, 0, 0, 1], latex: "{}^\\circ\\mathrm{C}" },

  // Specific heat capacity J/(kg·°C) [0,2,-2,0,-1]
  "J/(kg·°C)": { factor: 1, dim: [0, 2, -2, 0, -1], latex: "\\mathrm{J/(kg\\cdot{}^\\circ C)}" },
  "J/(kg·℃)": { factor: 1, dim: [0, 2, -2, 0, -1], latex: "\\mathrm{J/(kg\\cdot{}^\\circ C)}" },

  // Calorific value J/kg [0,2,-2,0,0] and J/m^3 [1,-1,-2,0,0]
  "J/kg": { factor: 1, dim: [0, 2, -2, 0, 0], latex: "\\mathrm{J/kg}" },
  "J/m^3": { factor: 1, dim: [1, -1, -2, 0, 0], latex: "\\mathrm{J/m^3}" }
});

export function lookupUnit(unitStr) {
  const key = String(unitStr ?? "").trim();
  return UNIT_DEFS[key] ?? null;
}

function addDims(a, b) {
  return a.map((v, i) => v + b[i]);
}

function subDims(a, b) {
  return a.map((v, i) => v - b[i]);
}

function scaleDim(a, k) {
  return a.map((v) => v * k);
}

function dimsEqual(a, b) {
  return a.every((v, i) => v === b[i]);
}

function formatDim(d) {
  const names = ["kg", "m", "s", "A", "°C"];
  const parts = [];
  for (let i = 0; i < d.length; i += 1) {
    if (d[i] !== 0) {
      parts.push(d[i] === 1 ? names[i] : `${names[i]}^${d[i]}`);
    }
  }
  return parts.length > 0 ? parts.join("·") : "无量纲";
}

export function verifyCalculationStep(step, questionLabel = "Q?") {
  const findings = [];
  const resUnit = lookupUnit(step.result?.unit);
  if (!resUnit) {
    findings.push({
      ruleId: "physics.unknown-unit",
      severity: "error",
      line: 1,
      excerpt: `${questionLabel} ${step.result?.unit}`,
      message: `未识别的结果单位“${step.result?.unit}”。`,
      fixHint: "请使用标准物理单位（如 N、Pa、J、W、V、A、Ω、kW·h、°C、%）。"
    });
    return findings;
  }

  const parsedGivens = [];
  for (const g of step.givens || []) {
    const u = lookupUnit(g.unit);
    if (!u) {
      findings.push({
        ruleId: "physics.unknown-unit",
        severity: "error",
        line: 1,
        excerpt: `${questionLabel} ${g.symbol}=${g.value} ${g.unit}`,
        message: `未识别的已知量单位“${g.unit}”。`,
        fixHint: "请将已知量单位规范为标准符号。"
      });
      return findings;
    }
    const power = typeof g.power === "number" ? g.power : 1;
    parsedGivens.push({
      symbol: g.symbol,
      siValue: Math.pow(g.value * u.factor, power),
      dim: scaleDim(u.dim, power)
    });
  }

  let expectedSi = null;
  let expectedDim = null;

  if (step.operation === "mul") {
    expectedSi = parsedGivens.reduce((acc, g) => acc * g.siValue, 1);
    expectedDim = parsedGivens.reduce((acc, g) => addDims(acc, g.dim), [0, 0, 0, 0, 0]);
  } else if (step.operation === "div" || step.operation === "ratio_percent") {
    // First item is numerator; remaining items are multiplied in denominator.
    const num = parsedGivens[0];
    const denVal = parsedGivens.slice(1).reduce((acc, g) => acc * g.siValue, 1);
    const denDim = parsedGivens.slice(1).reduce((acc, g) => addDims(acc, g.dim), [0, 0, 0, 0, 0]);
    if (denVal === 0) {
      findings.push({
        ruleId: "physics.division-by-zero",
        severity: "error",
        line: 1,
        excerpt: `${questionLabel} ${step.latexFormula}`,
        message: "计算步分母为零。",
        fixHint: "检查代入数据是否写错。"
      });
      return findings;
    }
    expectedSi = num.siValue / denVal;
    expectedDim = subDims(num.dim, denDim);
  } else if (step.operation === "add" || step.operation === "sub") {
    const firstDim = parsedGivens[0].dim;
    for (const g of parsedGivens.slice(1)) {
      if (!dimsEqual(firstDim, g.dim)) {
        findings.push({
          ruleId: "physics.dimension-mismatch",
          severity: "error",
          line: 1,
          excerpt: `${questionLabel} ${step.latexFormula}`,
          message: `加减运算量纲不一致：${formatDim(firstDim)} 与 ${formatDim(g.dim)} 不能直接相加减。`,
          fixHint: "检查物理量单位换算或公式选用。"
        });
        return findings;
      }
    }
    expectedDim = firstDim;
    expectedSi = parsedGivens.slice(1).reduce(
      (acc, g) => (step.operation === "add" ? acc + g.siValue : acc - g.siValue),
      parsedGivens[0].siValue
    );
  } else if (step.operation === "direct") {
    expectedSi = parsedGivens[0].siValue;
    expectedDim = parsedGivens[0].dim;
  }

  if (!dimsEqual(expectedDim, resUnit.dim)) {
    findings.push({
      ruleId: "physics.dimension-mismatch",
      severity: "error",
      line: 1,
      excerpt: `${questionLabel} ${step.latexFormula} -> ${step.result.value} ${step.result.unit}`,
      message: `计算结果量纲不守恒：公式推导量纲为 [${formatDim(expectedDim)}]，但结果单位“${step.result.unit}”量纲为 [${formatDim(resUnit.dim)}]。`,
      fixHint: "检查公式变形、乘除方向或结果单位。"
    });
    return findings;
  }

  const expectedInResultUnit = expectedSi / resUnit.factor;
  const actual = step.result.value;
  const relTol = step.result.approx ? 0.015 : 0.002;
  const absTol = 1e-9;
  const diff = Math.abs(expectedInResultUnit - actual);
  const threshold = Math.max(absTol, Math.abs(expectedInResultUnit) * relTol);

  if (diff > threshold) {
    findings.push({
      ruleId: "physics.arithmetic-mismatch",
      severity: "error",
      line: 1,
      excerpt: `${questionLabel} ${step.latexFormula} = ${actual} ${step.result.unit}`,
      message: `数值复算不闭合：按代入数据与单位换算应得 ${Number(expectedInResultUnit.toPrecision(6))} ${step.result.unit}，但模型声明为 ${actual} ${step.result.unit}。`,
      fixHint: `核对单位换算与算术结果，修正为 ${Number(expectedInResultUnit.toPrecision(4))} ${step.result.unit}。`
    });
  }

  return findings;
}

export function verifyAnswerIRCalculations(ir) {
  const findings = [];
  for (const section of ir.sections || []) {
    if (section.kind !== "non-choice") continue;
    for (const item of section.items || []) {
      for (const sq of item.subQuestions || []) {
        for (const part of sq.parts || []) {
          if (part.kind !== "calculation") continue;
          for (const step of part.steps || []) {
            findings.push(...verifyCalculationStep(step, `Q${item.number}${sq.label || ""}`));
          }
        }
      }
    }
  }
  return findings;
}
