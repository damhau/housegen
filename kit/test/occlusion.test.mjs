// The ambient occlusion's grain: runtime.js rewrites an angle and the denoiser's main() in three.js's shaders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateMagicSquareNoise, GTAOShader } from "three/addons/shaders/GTAOShader.js";
import { PoissonDenoiseShader } from "three/addons/shaders/PoissonDenoiseShader.js";

test("three.js's occlusion shader still has the angle runtime.js turns", () => {
  const runtime = readFileSync(new URL("../runtime.js", import.meta.url), "utf8");
  const from = runtime.match(/turnable\(this\.gtaoMaterial, "([^"]+)"/)?.[1];
  assert.ok(from, "gtaoMaterial is turned in runtime.js");
  assert.ok(GTAOShader.fragmentShader.includes(from), `"${from}" is in GTAOShader`);
});

test("three.js's denoiser still has what runtime.js's main() calls", () => {
  const head = PoissonDenoiseShader.fragmentShader.split("void main() {")[0];
  for (const name of ["float getDepth(const vec2 uv)", "vec3 getViewPosition(", "vec3 getViewNormal(const vec2 uv)", "uniform vec2 resolution"]) {
    assert.ok(head.includes(name), name);
  }
});

test("the occlusion's noise is a 5 x 5 tile, the denoiser's window", () => {
  const { width, height } = generateMagicSquareNoise().image;
  assert.deepEqual([width, height], [5, 5]);
});
