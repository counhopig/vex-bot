import { describe, expect, it } from "vitest";
import { cleanTitle } from "../src/core/title.js";

describe("cleanTitle", () => {
  it("keeps the first line without quotes or a label", () => {
    expect(cleanTitle("「周末去爬山」\n多余")).toBe("周末去爬山");
    expect(cleanTitle("标题：“咖啡推荐”")).toBe("咖啡推荐");
    expect(cleanTitle("一".repeat(30))).toBe("一".repeat(20));
  });

  it("normalizes repeated whitespace in the first nonempty line", () => {
    expect(cleanTitle("\n \n  规划\t 周末   出行  \n第二行")).toBe("规划 周末 出行");
  });

  it("trims surrounding quotes and trailing punctuation while preserving internal punctuation", () => {
    expect(cleanTitle("《「周末，去爬山！」》。")).toBe("周末，去爬山");
    expect(cleanTitle("Title:  \"Plan, then act...\" ")).toBe("Plan, then act");
  });
});
