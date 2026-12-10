const { setupTestDB, clearTestDB, teardownTestDB } = require("../setup");
const City = require("../../models/City");
const Movie = require("../../models/Movie");

jest.mock("../../clients/districtClient", () => ({
  getGroupedMovies: jest.fn(),
}));
const districtClient = require("../../clients/districtClient");

const syncMovies = require("../../services/syncMovies");
const { syncMoviesForCity } = require("../../services/syncMovies");

beforeAll(async () => await setupTestDB());
afterEach(async () => {
  await clearTestDB();
  jest.clearAllMocks();
});
afterAll(async () => await teardownTestDB());

const MOCK_GROUPED_MOVIES = [
  {
    contentId: 100,
    name: "Test Movie",
    posterUrl: "https://example.com/poster.jpg",
    censor: "UA",
    duration: 142,
    genres: ["Action", "Thriller"],
    allScreenFormats: ["2D", "IMAX 2D"],
    bookingStatus: "NOW_SHOWING",
    releaseDate: "2024-07-25",
    languageGroups: [
      {
        language: "English",
        fmtGrpId: "fmt1",
        totalSessions: 10,
        screenFormats: [
          { movieCode: "mc1", screenFormat: "2D" },
          { movieCode: "mc2", screenFormat: "IMAX 2D" },
        ],
      },
      {
        language: "Hindi",
        fmtGrpId: "fmt2",
        totalSessions: 5,
        screenFormats: [{ movieCode: "mc3", screenFormat: "2D" }],
      },
    ],
  },
  {
    contentId: 200,
    name: "Another Movie",
    posterUrl: null,
    censor: "A",
    duration: 120,
    genres: ["Comedy"],
    allScreenFormats: ["2D"],
    bookingStatus: "COMING_SOON",
    releaseDate: "2024-08-01",
    languageGroups: [
      {
        language: "Telugu",
        fmtGrpId: "fmt3",
        totalSessions: 3,
        screenFormats: [{ movieCode: "mc4", screenFormat: "2D" }],
      },
    ],
  },
];

describe("syncMoviesForCity", () => {
  test("upserts movies and catalog entries for a city", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    districtClient.getGroupedMovies.mockResolvedValue(MOCK_GROUPED_MOVIES);

    const result = await syncMoviesForCity(city);

    expect(result.success).toBe(true);
    expect(result.movies).toBe(2);

    const movies = await Movie.find({});
    expect(movies.length).toBe(2);

    const movie1 = await Movie.findOne({ contentId: 100 });
    expect(movie1.name).toBe("Test Movie");
    expect(movie1.frmtids).toContain("fmt1");
    expect(movie1.frmtids).toContain("mc1");
    expect(movie1.frmtids).toContain("mc2");
    expect(movie1.extras.genres).toEqual(["Action", "Thriller"]);
    expect(movie1.booking_status).toBe("NOW_SHOWING");

    expect(movie1.last_seen_active_at).toBeInstanceOf(Date);
  });

  test("updates city last_movie_sync_at", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    districtClient.getGroupedMovies.mockResolvedValue(MOCK_GROUPED_MOVIES);

    await syncMoviesForCity(city);

    const updatedCity = await City.findById(1);
    expect(updatedCity.last_movie_sync_at).toBeInstanceOf(Date);
  });

  test("handles empty movies response", async () => {
    const city = await City.create({ _id: 1, name: "Empty City", slug: "empty" });
    districtClient.getGroupedMovies.mockResolvedValue([]);

    const result = await syncMoviesForCity(city);
    expect(result.success).toBe(true);
    expect(result.movies).toBe(0);
  });

  test("handles API failure", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    districtClient.getGroupedMovies.mockRejectedValue(new Error("API down"));

    const result = await syncMoviesForCity(city);
    expect(result.success).toBe(false);
    expect(result.error).toBe("API down");
  });

  test("updates existing movie data on re-sync", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });

    districtClient.getGroupedMovies.mockResolvedValue([{
      contentId: 100, name: "Old Name", posterUrl: null, censor: "U", duration: 100,
      genres: [], allScreenFormats: ["2D"], bookingStatus: "COMING_SOON", releaseDate: "2024-07-25",
      languageGroups: [{ language: "English", fmtGrpId: "f1", totalSessions: 1, screenFormats: [] }],
    }]);
    await syncMoviesForCity(city);

    districtClient.getGroupedMovies.mockResolvedValue([{
      contentId: 100, name: "New Name", posterUrl: "https://new.jpg", censor: "UA", duration: 142,
      genres: ["Action"], allScreenFormats: ["2D", "IMAX"], bookingStatus: "NOW_SHOWING",
      releaseDate: "2024-07-25",
      languageGroups: [{ language: "English", fmtGrpId: "f1", totalSessions: 5, screenFormats: [] }],
    }]);
    await syncMoviesForCity(city);

    const movies = await Movie.find({});
    expect(movies.length).toBe(1);
    expect(movies[0].name).toBe("New Name");
    expect(movies[0].booking_status).toBe("NOW_SHOWING");
  });
});

describe("syncMoviesForCity: locked release dates", () => {
  const listing = (contentId, releaseDate, language = "English") => ({
    contentId, name: `Movie ${contentId}`, posterUrl: null, censor: "UA", duration: 150,
    genres: [], allScreenFormats: ["2D"], bookingStatus: "COMING_SOON", releaseDate,
    languageGroups: [{ language, fmtGrpId: `f${contentId}`, totalSessions: 1, screenFormats: [] }],
  });

  test("a locked movie keeps its release date while other fields still sync", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    await Movie.create({ contentId: 100, name: "Old Name", release_date: "2026-12-16", release_date_locked: true });
    districtClient.getGroupedMovies.mockResolvedValue([listing(100, "2026-12-18")]);

    await syncMoviesForCity(city);

    const movie = await Movie.findOne({ contentId: 100 }).lean();
    expect(movie.release_date).toBe("2026-12-16");
    expect(movie.release_date_locked).toBe(true);
    expect(movie.name).toBe("Movie 100");
    expect(movie.booking_status).toBe("COMING_SOON");
  });

  test("a locked movie listed twice in one response keeps its release date", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    await Movie.create({ contentId: 100, name: "Movie 100", release_date: "2026-12-16", release_date_locked: true });
    districtClient.getGroupedMovies.mockResolvedValue([listing(100, "2026-12-18"), listing(100, "2026-12-18", "Hindi")]);

    await syncMoviesForCity(city);

    expect((await Movie.findOne({ contentId: 100 }).lean()).release_date).toBe("2026-12-16");
  });

  test("an unlocked movie takes the listed release date", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    await Movie.create({ contentId: 100, name: "Movie 100", release_date: "2026-12-16" });
    await Movie.create({ contentId: 200, name: "Movie 200", release_date: "2026-12-16", release_date_locked: false });
    districtClient.getGroupedMovies.mockResolvedValue([listing(100, "2026-12-18"), listing(200, "2026-12-18"), listing(300, "2026-12-20")]);

    await syncMoviesForCity(city);

    const dates = Object.fromEntries((await Movie.find({}).lean()).map((movie) => [movie.contentId, movie.release_date]));
    expect(dates).toEqual({ 100: "2026-12-18", 200: "2026-12-18", 300: "2026-12-20" });
    expect((await Movie.findOne({ contentId: 300 }).lean()).release_date_locked).toBe(false);
  });
});

describe("syncMovies (all cities)", () => {
  test("iterates all active cities", async () => {
    await City.create({ _id: 1, name: "Active", slug: "active", is_active: true });
    await City.create({ _id: 2, name: "Inactive", slug: "inactive", is_active: false });

    districtClient.getGroupedMovies.mockResolvedValue([]);

    await syncMovies();

    expect(districtClient.getGroupedMovies).toHaveBeenCalledTimes(1);
  });
});

describe("syncMoviesForCity: batched writes", () => {
  const MovieFormat = require("../../models/MovieFormat");
  const MovieLanguage = require("../../models/MovieLanguage");

  test("new movies get schema defaults and timestamps", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    districtClient.getGroupedMovies.mockResolvedValue([MOCK_GROUPED_MOVIES[1]]);

    await syncMoviesForCity(city);

    const movie = await Movie.findOne({ contentId: 200 }).lean();
    expect(movie.requested_by_user).toBe(false);
    expect(movie.created_at).toBeInstanceOf(Date);
    expect(movie.updated_at).toBeInstanceOf(Date);
    expect(movie.extras.genres).toEqual(["Comedy"]);
    expect(movie.language_format_map).toEqual({ mc4: "Telugu" });
  });

  test("keeps requested_by_user and created_at on movies that already exist", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    const createdAt = new Date("2024-01-01T00:00:00Z");
    await Movie.collection.insertOne({
      contentId: 200, name: "Searched", requested_by_user: true, frmtids: ["old"],
      created_at: createdAt, updated_at: createdAt,
    });
    districtClient.getGroupedMovies.mockResolvedValue([MOCK_GROUPED_MOVIES[1]]);

    await syncMoviesForCity(city);

    const movie = await Movie.findOne({ contentId: 200 }).lean();
    expect(movie.requested_by_user).toBe(true);
    expect(movie.created_at).toEqual(createdAt);
    expect(movie.updated_at.getTime()).toBeGreaterThan(createdAt.getTime());
    expect(movie.frmtids.sort()).toEqual(["fmt3", "mc4", "old"]);
    expect(await Movie.countDocuments({})).toBe(1);
  });

  test("the same movie twice in one response merges both entries", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    districtClient.getGroupedMovies.mockResolvedValue([
      { contentId: 300, name: "Twice", allScreenFormats: ["2D"], languageGroups: [{ language: "Tamil", fmtGrpId: "t1", screenFormats: [{ movieCode: "TA", screenFormat: "2D" }] }] },
      { contentId: 300, name: "Twice (again)", allScreenFormats: ["3D"], languageGroups: [{ language: "Hindi", fmtGrpId: "h1", screenFormats: [{ movieCode: "HI", screenFormat: "3D" }] }] },
    ]);

    const result = await syncMoviesForCity(city);

    expect(result.movies).toBe(1);
    const movie = await Movie.findOne({ contentId: 300 }).lean();
    expect(movie.name).toBe("Twice (again)");
    expect(movie.frmtids.sort()).toEqual(["HI", "TA", "h1", "t1"]);
    expect(movie.extras.language_variants.sort()).toEqual(["Hindi", "Tamil"]);
    expect(movie.extras.screen_formats.sort()).toEqual(["2D", "3D"]);
    expect(movie.language_format_map).toEqual({ TA: "Tamil", HI: "Hindi" });
  });

  test("skips movies without a valid contentId", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    districtClient.getGroupedMovies.mockResolvedValue([
      { contentId: 0, name: "Zero" }, { contentId: null, name: "Null" }, { contentId: 400, name: "Good" },
    ]);

    const result = await syncMoviesForCity(city);

    expect(result.movies).toBe(1);
    expect((await Movie.find({}).lean()).map((movie) => movie.contentId)).toEqual([400]);
  });

  test("one bad movie does not stop the others", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    districtClient.getGroupedMovies.mockResolvedValue([
      { contentId: 500, name: "Fine" },
      { contentId: 501, name: "Bad runtime", duration: "not a number" },
    ]);

    const result = await syncMoviesForCity(city);

    expect(result.success).toBe(true);
    expect(result.movies).toBe(1);
    expect((await Movie.find({}).lean()).map((movie) => movie.contentId)).toEqual([500]);
  });

  test("logs each skipped movie by name, even when every movie is invalid", async () => {
    const logger = require("../../utils/logger");
    const spy = jest.spyOn(logger, "error").mockImplementation(() => {});
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });

    districtClient.getGroupedMovies.mockResolvedValue([
      { contentId: 600, name: "Bad A", duration: "x" },
      { contentId: 601, name: "Bad B", languageGroups: [{ language: "English", screenFormats: [{ movieCode: "EN.2D", screenFormat: "2D" }] }] },
    ]);
    const allBad = await syncMoviesForCity(city);

    districtClient.getGroupedMovies.mockResolvedValue([
      { contentId: 602, name: "Good" },
      { contentId: 603, name: "Bad C", languageGroups: [{ language: "Hindi", screenFormats: [{ movieCode: "$HI", screenFormat: "2D" }] }] },
    ]);
    const mixed = await syncMoviesForCity(city);
    const messages = spy.mock.calls.map(([, message]) => message);
    spy.mockRestore();

    expect(allBad).toMatchObject({ success: true, movies: 0 });
    expect(mixed).toMatchObject({ success: true, movies: 1 });
    expect(messages).toEqual([
      "Failed to upsert movie Bad A (600)",
      "Failed to upsert movie Bad B (601)",
      "Failed to upsert movie Bad C (603)",
    ]);
    expect((await Movie.find({}).lean()).map((movie) => movie.contentId)).toEqual([602]);
  });

  test("catalogue rows are written once per city and existing rows are kept", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    await MovieFormat.create({ _id: 7, format_name: "2D" });
    districtClient.getGroupedMovies.mockResolvedValue(MOCK_GROUPED_MOVIES);

    await syncMoviesForCity(city);
    await syncMoviesForCity(city);

    expect((await MovieFormat.find({}).lean()).map((row) => row.format_name).sort()).toEqual(["2D", "IMAX 2D"]);
    expect((await MovieFormat.findOne({ format_name: "2D" }).lean())._id).toBe(7);
    expect((await MovieLanguage.find({}).lean()).map((row) => row.language_name).sort()).toEqual(["English", "Hindi", "Telugu"]);
  });

  test("a database failure reports the city as failed so a requested sync is retried", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    districtClient.getGroupedMovies.mockResolvedValue(MOCK_GROUPED_MOVIES);
    const spy = jest.spyOn(Movie, "find").mockImplementationOnce(() => { throw new Error("db down"); });

    const result = await syncMoviesForCity(city);
    spy.mockRestore();

    expect(result).toEqual({ success: false, error: "db down" });
    expect(await Movie.countDocuments({})).toBe(0);
  });
});

describe("syncMoviesForCity: filter catalogue", () => {
  const MovieFormat = require("../../models/MovieFormat");
  const MovieLanguage = require("../../models/MovieLanguage");

  test("stores the movie's own screen formats, not District movie codes", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    districtClient.getGroupedMovies.mockResolvedValue([MOCK_GROUPED_MOVIES[0]]);

    await syncMoviesForCity(city);

    const movie = await Movie.findOne({ contentId: 100 });
    expect(movie.extras.screen_formats.sort()).toEqual(["2D", "IMAX 2D"]);
    expect(movie.extras.screen_formats).not.toContain("mc1");
    expect(movie.extras.screen_formats).not.toContain("fmt1");
  });

  test("unions top-level formats with the per-language ones", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    districtClient.getGroupedMovies.mockResolvedValue([{
      ...MOCK_GROUPED_MOVIES[0],
      allScreenFormats: ["4DX-3D"],
      languageGroups: [{
        language: "Telugu",
        fmtGrpId: "fmt9",
        screenFormats: [{ movieCode: "mc9", screenFormat: "2D" }],
      }],
    }]);

    await syncMoviesForCity(city);

    const movie = await Movie.findOne({ contentId: 100 });
    expect(movie.extras.screen_formats.sort()).toEqual(["2D", "4DX-3D"]);
  });

  test("collapses casing duplicates before storing", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    districtClient.getGroupedMovies.mockResolvedValue([{
      ...MOCK_GROUPED_MOVIES[0],
      allScreenFormats: ["imax", "IMAX"],
      languageGroups: [
        { language: "Telugu", fmtGrpId: "a", screenFormats: [] },
        { language: "TELUGU", fmtGrpId: "b", screenFormats: [] },
      ],
    }]);

    await syncMoviesForCity(city);

    const movie = await Movie.findOne({ contentId: 100 });
    expect(movie.extras.screen_formats).toEqual(["IMAX"]);
    expect(movie.extras.language_variants).toEqual(["Telugu"]);
  });

  test("does not create duplicate catalogue rows for casing variants", async () => {
    const city = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    districtClient.getGroupedMovies.mockResolvedValue([{
      ...MOCK_GROUPED_MOVIES[0],
      allScreenFormats: ["imax", "IMAX"],
      languageGroups: [
        { language: "Telugu", fmtGrpId: "a", screenFormats: [] },
        { language: "telugu", fmtGrpId: "b", screenFormats: [] },
      ],
    }]);

    await syncMoviesForCity(city);

    expect(await MovieFormat.countDocuments({})).toBe(1);
    expect(await MovieLanguage.countDocuments({})).toBe(1);
  });
});

describe("syncMoviesForCity: multiple cities", () => {
  test("keeps other cities' formats and movieCodes when a second city syncs", async () => {
    const bengaluru = await City.create({ _id: 1, name: "Bengaluru", slug: "bengaluru" });
    const mysuru = await City.create({ _id: 2, name: "Mysuru", slug: "mysuru" });

    districtClient.getGroupedMovies.mockResolvedValueOnce([{
      ...MOCK_GROUPED_MOVIES[0],
      allScreenFormats: ["IMAX 2D"],
      languageGroups: [{ language: "English", fmtGrpId: "g1", screenFormats: [{ movieCode: "IMX1", screenFormat: "IMAX 2D" }] }],
    }]);
    await syncMoviesForCity(bengaluru);

    districtClient.getGroupedMovies.mockResolvedValueOnce([{
      ...MOCK_GROUPED_MOVIES[0],
      allScreenFormats: ["2D"],
      languageGroups: [{ language: "Kannada", fmtGrpId: "g2", screenFormats: [{ movieCode: "KN2D", screenFormat: "2D" }] }],
    }]);
    await syncMoviesForCity(mysuru);

    const movie = await Movie.findOne({ contentId: MOCK_GROUPED_MOVIES[0].contentId });
    expect(movie.extras.screen_formats.sort()).toEqual(["2D", "IMAX 2D"]);
    expect(movie.extras.language_variants.sort()).toEqual(["English", "Kannada"]);
    expect(movie.language_format_map.get("IMX1")).toBe("English");
    expect(movie.language_format_map.get("KN2D")).toBe("Kannada");
  });
});
