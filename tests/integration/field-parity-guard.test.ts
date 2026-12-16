/**
 * Guard for the field-parity ratchet (`field-parity.live.test.ts`).
 *
 * That suite only runs with MYSQL_HOST, so a plain `npm test` never executes it
 * and cannot notice it going soft. It did go soft once: both of its tests
 * `return`ed / `continue`d on a grid that sampled ZERO rows, so an empty grid
 * (or a query that silently stopped matching) made the ratchet green having
 * compared nothing. This hermetic check pins the source so that early exit
 * cannot come back unnoticed, and that the zero-row path asserts.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = readFileSync(
  fileURLToPath(new URL("./field-parity.live.test.ts", import.meta.url)),
  "utf8",
);

describe("field-parity ratchet cannot pass on zero sampled rows", () => {
  it("has no early exit on an empty sample", () => {
    expect(SRC).not.toMatch(/rows\.length === 0\)\s*(return|continue)/);
  });

  it("asserts a non-empty sample in both of its tests", () => {
    const asserts = SRC.match(/rows\.length,[\s\S]*?\)\.toBeGreaterThan\(0\)/g) ?? [];
    expect(asserts).toHaveLength(2);
  });
});
