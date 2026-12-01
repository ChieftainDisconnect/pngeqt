import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  loadParameterSpec,
  loadSelectedParameters,
  renderTemplate,
} from "../research/trade-long/parameter-template.js";

function workspace(t: { after: (fn: () => void) => void }, files: Record<string, unknown> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "parameter-template-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
  }
  return dir;
}

test("the parameter spec loads when a template and parameters exist", t => {
  const dir = workspace(t, {
    "research/trade-long/parameter-search.json": {
      templateTs: "templates/strategy.md.tpl",
      parameters: [
        { name: "lookback", values: [10, 20, 30] },
        { name: "style", values: ["fast", "slow"] },
      ],
    },
  });
  const spec = loadParameterSpec(dir)!;
  assert.equal(spec!.templateTs, "templates/strategy.md.tpl");
  assert.deepEqual(spec!.parameters[0]!.values, [10, 20, 30]);
  assert.equal(loadParameterSpec(workspace(t)), null);
  assert.equal(loadParameterSpec(workspace(t, { "research/trade-long/parameter-search.json": {} })), null);
});

test("selected parameters load from the hook sidecar; missing files are null", t => {
  const dir = workspace(t, {
    ".autoresearch/trade-long/selected-parameters.json": { values: { lookback: 20 } },
  });
  assert.deepEqual(loadSelectedParameters(dir), { lookback: 20 });
  assert.equal(loadSelectedParameters(workspace(t)), null);
});

test("templates render placeholders for values and JSON forms", () => {
  const template = "lookback={{lookback}} json={{json:style}} alt=__PARAM_lookback__";
  assert.equal(
    renderTemplate(template, { lookback: 20, style: "fast" }),
    "lookback=20 json=\"fast\" alt=20",
  );
  assert.equal(renderTemplate(template, { lookback: 20, style: { nested: true } }),
    'lookback=20 json={"nested":true} alt=20');
});
