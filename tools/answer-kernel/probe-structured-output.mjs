import path from "node:path";
import { loadGatewayConfig, assertLiveEgressAllowed, repoRoot } from "../ai-gateway/validate-config.mjs";
import { fail, isDirectInvocation, parseArgvFlags } from "../shared.mjs";

const usage = `Usage:
  node tools/answer-kernel/probe-structured-output.mjs --allow-cloud-egress [--config-env-file .env] [--timeout-ms 30000]

Sends a single minimal strict JSON Schema probe to the configured primary AI gateway
to verify whether it supports strict Structured Outputs for AnswerIR v2.0.
Fails closed without --allow-cloud-egress and CLASSROOM_TOOLKIT_CLOUD_EGRESS_ENABLED=true.
`;

export const MINIMAL_CHOICE_PROBE_SCHEMA = Object.freeze({
  name: "answer_ir_choice_probe",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["number", "answer", "scratchpad"],
    properties: {
      number: { type: "integer" },
      answer: { type: "string", enum: ["A", "B", "C", "D"] },
      scratchpad: { type: "string" }
    }
  }
});

export function buildStructuredProbePayload(provider) {
  const prompt = "物理常识探测：声音的响度主要取决于发声体的（A.频率 B.振幅 C.材料 D.传播速度）。按给定 JSON Schema 返回第 1 题结果。";
  if (provider.apiStyle === "responses") {
    return {
      url: `${provider.baseUrl.replace(/\/$/, "")}/responses`,
      body: {
        model: provider.model,
        input: [{ role: "user", content: prompt }],
        max_output_tokens: 128,
        text: {
          format: {
            type: "json_schema",
            ...MINIMAL_CHOICE_PROBE_SCHEMA
          }
        }
      }
    };
  }
  return {
    url: `${provider.baseUrl.replace(/\/$/, "")}/chat/completions`,
    body: {
      model: provider.model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: 128,
      response_format: {
        type: "json_schema",
        json_schema: MINIMAL_CHOICE_PROBE_SCHEMA
      }
    }
  };
}

function parseArgs(argv) {
  return parseArgvFlags(argv, {
    booleanFlags: { "allow-cloud-egress": "allowCloudEgress" },
    stringFlags: {
      "config-env-file": "configEnvFile",
      "timeout-ms": "timeoutMs"
    },
    defaults: {
      allowCloudEgress: false,
      configEnvFile: ".env",
      timeoutMs: "30000"
    },
    help: true
  });
}

async function main() {
  const { options } = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage);
    process.exit(0);
  }
  if (!options.allowCloudEgress) {
    fail("Cloud egress is disabled. Pass --allow-cloud-egress to run the single minimal structured-output probe.");
  }

  const envPath = path.resolve(repoRoot, options.configEnvFile);
  const { config } = loadGatewayConfig({ configEnvFile: envPath, allowMissingSecrets: false });
  assertLiveEgressAllowed(config, options.allowCloudEgress);

  const provider = config.providers?.primary ?? config.primary;
  const { url, body } = buildStructuredProbePayload(provider);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(options.timeoutMs) || 30000);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${provider.apiKey}`
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const text = await res.text();
    let parsed = null;
    try {
      const json = JSON.parse(text);
      const rawContent = json.output_text
        ?? json.output?.[0]?.content?.[0]?.text
        ?? json.choices?.[0]?.message?.content
        ?? "";
      parsed = JSON.parse(rawContent);
    } catch {
      parsed = null;
    }

    const validShape = Boolean(
      parsed
      && Number.isInteger(parsed.number)
      && ["A", "B", "C", "D"].includes(parsed.answer)
      && typeof parsed.scratchpad === "string"
    );

    console.log(JSON.stringify({
      url,
      apiStyle: provider.apiStyle,
      model: provider.model,
      httpStatus: res.status,
      strictJsonSchemaSupported: res.ok && validShape,
      parsedOutput: parsed
    }, null, 2));

    process.exit(res.ok && validShape ? 0 : 1);
  } finally {
    clearTimeout(timer);
  }
}

if (isDirectInvocation(import.meta.url)) {
  main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
}
