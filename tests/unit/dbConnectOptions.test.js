const { connectOptions } = require("../../config/db");

describe("connectOptions", () => {
  test("turns on zlib compression by default", () => {
    expect(connectOptions("mongodb+srv://user:pass@cluster.example.net/?appName=App")).toEqual({
      serverSelectionTimeoutMS: 10000,
      compressors: ["zlib"],
    });
  });

  test("leaves compression to the URI when it sets compressors", () => {
    expect(connectOptions("mongodb://127.0.0.1:27017/db?compressors=zstd").compressors).toBeUndefined();
    expect(connectOptions("mongodb://127.0.0.1:27017/db?retryWrites=true&Compressors=snappy").compressors).toBeUndefined();
  });
});
