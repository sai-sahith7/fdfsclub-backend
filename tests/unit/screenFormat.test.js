const { formatKey, formatMatches } = require("../../utils/screenFormat");

describe("formatKey", () => {
  test.each([
    ["MS INFINITY VISION 4DX-3D", "MS - Inf Vsn 4DX 3D"],
    ["MS INFINITY VISION 3D", "MS-Infinity Vsn 3d"],
    ["MS INFINITY VISION", "MS InfVsn 2D"],
    ["MS INFINITY VISION 3", "MS-Infinity Vsn 3d"],
    ["4DX-2D", "4DX"],
    ["IMAX 2D", "imax 2d"],
    ["3D SCREEN X", "3D ScreenX"],
    ["SCREEN X", "Screen X 2D"],
    ["2D", "2d"],
    ["2D", "Normal"],
    ["MS INFINITY VISION MX4D-2D", "MS Inf Vsn MX4D"],
  ])("%s on District and %s on BookMyShow are the same format", (district, bms) => {
    expect(formatKey(district)).toBe(formatKey(bms));
  });

  test.each([
    ["2D", "3D"],
    ["IMAX 2D", "IMAX 3D"],
    ["4DX-3D", "4DX-2D"],
    ["MS INFINITY VISION 3D", "3D"],
    ["MS INFINITY VISION 4DX-3D", "MS INFINITY VISION MX4D-3D"],
    ["ICE 2D", "2D"],
    ["DOLBY CINEMA 2D", "2D"],
  ])("%s and %s stay different formats", (a, b) => {
    expect(formatKey(a)).not.toBe(formatKey(b));
  });

  test("an empty format has no key", () => {
    expect(formatKey("")).toBe("");
    expect(formatKey(null)).toBe("");
    expect(formatKey("  ")).toBe("");
  });
});

describe("formatMatches", () => {
  test("no wanted formats accepts anything", () => {
    expect(formatMatches([], "IMAX 3D")).toBe(true);
    expect(formatMatches(undefined, "")).toBe(true);
  });

  test("a BookMyShow format matches the District name the user picked", () => {
    expect(formatMatches(["2D", "MS INFINITY VISION 4DX-3D"], "MS - Inf Vsn 4DX 3D")).toBe(true);
    expect(formatMatches(["4DX-2D"], "4DX")).toBe(true);
  });

  test("an empty or different format does not match a wanted format", () => {
    expect(formatMatches(["2D"], "")).toBe(false);
    expect(formatMatches(["IMAX 2D"], "2D")).toBe(false);
  });
});
