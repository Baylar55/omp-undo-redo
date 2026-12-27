import { describe, expect, it } from "vitest";
import * as entry from "../src/index.js";
import extension from "../src/extension.js";

describe("package entry", () => {
  it("exports only the extension", () => {
    expect(entry.default).toBe(extension);
    expect(Object.keys(entry)).toEqual(["default"]);
  });
});
