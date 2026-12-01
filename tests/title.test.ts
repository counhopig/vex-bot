import { describe, expect, it } from "vitest";
import { cleanTitle } from "../src/core/title.js";

describe("cleanTitle", () => {
  it("keeps the first line without quotes or a label", () => {
    expect(cleanTitle("「周末去爬山」\n多余")).toBe("周末去爬山");
    expect(cleanTitle("标题：“咖啡推荐”")).toBe("咖啡推荐");
    expect(cleanTitle("一".repeat(30))).toBe("一".repeat(20));
  });
});
