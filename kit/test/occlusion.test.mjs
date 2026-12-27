// The ambient occlusion's noise turned per resting frame: runtime.js rewrites two angles in three.js's shaders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { GTAOShader } from "three/addons/shaders/GTAOShader.js";
import { PoissonDenoiseShader } from "three/addons/shaders/PoissonDenoiseShader.js";

test("three.js's occlusion shaders still have the angles runtime.js turns", () => {
  const runtime = readFileSync(new URL("../runtime.js", import.meta.url), "utf8");
  for (const [material, shader] of [["gtaoMaterial", GTAOShader], ["pdMaterial", PoissonDenoiseShader]]) {
    const from = runtime.match(new RegExp(`turnable\\(this\\.${material}, "([^"]+)"`))?.[1];
    assert.ok(from, `${material} is turned in runtime.js`);
    assert.ok(shader.fragmentShader.includes(from), `"${from}" is in ${shader.name || material}`);
  }
});
