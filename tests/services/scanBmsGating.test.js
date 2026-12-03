const { setupTestDB, clearTestDB, teardownTestDB } = require("../setup");
const Alert = require("../../models/Alert");
const AlertNotification = require("../../models/AlertNotification");
const City = require("../../models/City");
const Movie = require("../../models/Movie");
const User = require("../../models/User");
const Venue = require("../../models/Venue");

jest.mock("nodemailer", () => ({
  createTransport: jest.fn().mockReturnValue({ sendMail: jest.fn().mockResolvedValue(true) }),
}));
jest.mock("../../clients/districtClient", () => ({
  getShowtimes: jest.fn(),
  pageExists: jest.fn().mockResolvedValue(null),
  getSeatLayout: jest.fn().mockResolvedValue([]),
}));

const { BmsBlockedError } = require("../../clients/bmsClient");
const { bmsVenueId } = require("../../services/bmsVenues");
const { clearCache } = require("../../services/bmsShowtimes");
const availability = require("../../services/bmsAvailability");
const scanBmsAlerts = require("../../services/scanBmsAlerts");
const { resetScanState, SAFETY_CHECK_MS } = require("../../services/scanBmsAlerts");

beforeAll(async () => await setupTestDB());
afterEach(async () => {
  await clearTestDB();
  jest.clearAllMocks();
  clearCache();
  resetScanState();
});
afterAll(async () => await teardownTestDB());

const MIN = 60 * 1000;
const day = (offset) => {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  date.setHours(0, 0, 0, 0);
  return date;
};
const iso = (date) => date.toISOString().slice(0, 10);
const code = (date) => iso(date).replace(/-/g, "");
const TOMORROW = day(1);
const DAY_AFTER = day(2);

function bmsWorld({ intervalMs = null, withShows = false } = {}) {
  const variants = new Map();
  const shows = [];
  const lists = { movies: [], upcoming: [] };
  const calls = { byMovie: [], venue: [], lists: [] };
  const faults = { byMovie: null, venue: null };

  const client = {
    isPaused: () => false,
    usage: () => ({ sentToday: 0, dailyCap: 5000 }),
    async getCityMovies(slug, region, { upcoming = false } = {}) {
      calls.lists.push(upcoming ? "upcoming" : "movies");
      return lists[upcoming ? "upcoming" : "movies"];
    },
    async getEventShowtimes(eventCode, region, date) {
      calls.byMovie.push({ eventCode, date });
      if (faults.byMovie) return faults.byMovie(eventCode, date);
      const mine = shows.filter((show) => show.eventCode === eventCode);
      if (mine.length === 0) return { noShows: true, date: null, dates: [], venues: [], variants: [], title: null };
      const dates = [...new Set(mine.map((show) => show.date))].sort();
      const selected = dates.includes(date) ? date : dates[0];
      const first = new Date(`${dates[0].slice(0, 4)}-${dates[0].slice(4, 6)}-${dates[0].slice(6)}T00:00:00Z`);
      const strip = Array.from({ length: 7 }, (_, i) => {
        const stripCode = new Date(first.getTime() + i * 86400000).toISOString().slice(0, 10).replace(/-/g, "");
        return { code: stripCode, open: dates.includes(stripCode) };
      });
      const title = variants.get(eventCode).title;
      const siblings = [...variants].filter(([, info]) => info.title === title).filter(([sibling]) => shows.some((show) => show.eventCode === sibling));
      const answer = {
        noShows: false,
        date: selected,
        requestedDate: date,
        dates: strip,
        venues: [...new Set(mine.filter((show) => show.date === selected).map((show) => show.venue))],
        variants: siblings.length > 1 ? siblings.map(([sibling, info]) => ({ eventCode: sibling, language: info.language, format: info.dimension })) : [],
        title,
      };
      if (withShows) {
        answer.shows = {};
        for (const show of mine.filter((item) => item.date === selected)) {
          (answer.shows[show.venue] ||= []).push({ ...toShow(show), ScreenName: "" });
        }
      }
      return answer;
    },
    async getVenueShowtimes(venueCode, region, date) {
      calls.venue.push({ venueCode, date });
      if (faults.venue) return faults.venue(venueCode, date);
      const here = shows.filter((show) => show.venue === venueCode && show.date === date);
      const byTitle = new Map();
      for (const show of here) {
        const info = variants.get(show.eventCode);
        if (!byTitle.has(info.title)) byTitle.set(info.title, { title: info.title, eventGroup: null, variants: [] });
        const title = byTitle.get(info.title);
        let variant = title.variants.find((entry) => entry.child.EventCode === show.eventCode);
        if (!variant) {
          variant = { child: { EventCode: show.eventCode, EventLanguage: info.language, EventDimension: info.dimension }, shows: [] };
          title.variants.push(variant);
        }
        variant.shows.push(toShow(show));
      }
      return { venue: { code: venueCode, name: venueCode }, events: [...byTitle.values()] };
    },
  };
  if (intervalMs) client.interval = () => intervalMs;

  function toShow(show) {
    const id = `${show.eventCode}-${show.venue}-${show.date}${show.time === "1900" ? "" : `-${show.time}`}`;
    return {
      SessionId: id, ShowDateCode: show.date, ShowDateTime: `${show.date}${show.time}`, CutOffDateTime: `${show.date}${show.time.slice(0, 2)}00`,
      AvailStatus: show.status, ScreenName: "SCREEN 1",
      Categories: [{ PriceDesc: "GOLD", AreaCatCode: "1", CurPrice: show.price, AvailStatus: show.status }],
    };
  }

  return {
    client,
    calls,
    faults,
    lists,
    variant(eventCode, title, language = "English", dimension = "2D") {
      variants.set(eventCode, { title, language, dimension });
    },
    open(eventCode, venue, date, { time = "1900", price = "250.00", status = "3" } = {}) {
      shows.push({ eventCode, venue, date: code(date), time, price, status });
    },
    clearCalls() {
      calls.byMovie.length = 0;
      calls.venue.length = 0;
      calls.lists.length = 0;
    },
  };
}

const THEATRES = ["PRHN", "AAAA", "BBBB", "CCCC"];

async function seed({ alerts = [{}] } = {}) {
  await User.create({ email: "test@example.com", name: "Test User" });
  await City.create({ _id: 12, name: "Hyderabad", slug: "hyderabad", latitude: 17.38, longitude: 78.48, bms_region: { code: "HYD", slug: "hyderabad" } });
  await Movie.create({ contentId: 185027, name: "The Paradise" });
  for (const theatre of THEATRES) {
    await Venue.create({ _id: bmsVenueId(theatre), name: theatre, city_name: "Hyderabad", cinema_id: `bms:${theatre}`, source: "bookmyshow", bms_venue_code: theatre });
  }
  const created = [];
  for (const spec of alerts) {
    const date = spec.date || TOMORROW;
    const expires = new Date(date);
    expires.setHours(23, 59, 0, 0);
    created.push(await Alert.create({
      user_email: "test@example.com",
      movie: { id: spec.movieId || 185027, name: spec.movie || "The Paradise" },
      city: { name: "Hyderabad" },
      venues: (spec.theatres || []).map((theatre) => ({ id: bmsVenueId(theatre), name: theatre, source: "bookmyshow" })),
      filters: spec.filters || {},
      alert_date: date,
      expires_at: expires,
    }));
  }
  return created;
}

function runner(world, start = 1_900_000_000_000) {
  let now = start;
  return {
    advance: (ms) => { now += ms; },
    cycle: (options = {}) => scanBmsAlerts({ client: world.client, clock: () => now, windowMs: 5 * MIN, ...options }),
  };
}

const notified = async (alert) => AlertNotification.countDocuments({ alert_id: alert._id });

describe("skipping theatres that cannot have shows yet", () => {
  test("a movie with no shows in the region costs one by-movie check and no theatre requests", async () => {
    await seed();
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.lists.upcoming = [{ eventCode: "ET1", title: "The Paradise" }];
    const result = await runner(world).cycle();

    expect(world.calls.lists).toEqual(["movies", "upcoming"]);
    expect(world.calls.byMovie).toEqual([{ eventCode: "ET1", date: code(TOMORROW) }]);
    expect(world.calls.venue).toEqual([]);
    expect(result).toMatchObject({ items: 4, skipped: 4, checked: 0, matches: 0, byMovieRequests: 1, venueRequests: 0, listRequests: 2 });
  });

  test("when bookings open at a picked theatre, the next cycle checks just that theatre and alerts", async () => {
    const [alert] = await seed({ alerts: [{ theatres: ["PRHN"] }] });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    const run = runner(world);
    await run.cycle();
    expect(world.calls.venue).toEqual([]);

    world.open("ET1", "PRHN", TOMORROW);
    world.clearCalls();
    run.advance(availability.EVENT_REFRESH_MS);
    const result = await run.cycle();
    expect(world.calls.byMovie).toHaveLength(1);
    expect(world.calls.venue).toEqual([{ venueCode: "PRHN", date: code(TOMORROW) }]);
    expect(result.matches).toBe(1);
    expect(await notified(alert)).toBe(1);
  });

  test("an 'any theatre' alert checks only the theatres that opened", async () => {
    const [alert] = await seed();
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.open("ET1", "BBBB", TOMORROW);
    const result = await runner(world).cycle();
    expect(world.calls.venue).toEqual([{ venueCode: "BBBB", date: code(TOMORROW) }]);
    expect(result).toMatchObject({ skipped: 3, matches: 1 });
    expect(await notified(alert)).toBe(1);
  });

  test("opening at other theatres does not touch a picked theatre that has not opened", async () => {
    const [alert] = await seed({ alerts: [{ theatres: ["PRHN"] }] });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.open("ET1", "AAAA", TOMORROW);
    const result = await runner(world).cycle();
    expect(world.calls.venue).toEqual([]);
    expect(result.skipped).toBe(1);
    expect(await notified(alert)).toBe(0);
  });

  test("a date that has not opened is skipped even when an earlier date has", async () => {
    const [alert] = await seed({ alerts: [{ theatres: ["PRHN"], date: DAY_AFTER }] });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.open("ET1", "PRHN", TOMORROW);
    await runner(world).cycle();
    expect(world.calls.venue).toEqual([]);
    expect(await notified(alert)).toBe(0);
  });

  test("each language variant is asked about, and a theatre counts as open until a fetch shows its language", async () => {
    const [alert] = await seed({ alerts: [{ filters: { languages: ["Telugu"] } }] });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise", "English");
    world.variant("ET2", "The Paradise", "Telugu");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }, { eventCode: "ET2", title: "The Paradise" }];
    world.open("ET1", "AAAA", TOMORROW);
    world.open("ET2", "PRHN", TOMORROW);
    const result = await runner(world).cycle();
    expect(world.calls.byMovie.map((call) => call.eventCode).sort()).toEqual(["ET1", "ET2"]);
    expect(world.calls.venue.map((call) => call.venueCode).sort()).toEqual(["AAAA", "PRHN"]);
    expect(result.skipped).toBe(2);
    expect(await notified(alert)).toBe(1);
  });

  test("a variant first named in a by-movie answer gets its theatre checked in the same cycle", async () => {
    const [alert] = await seed({ alerts: [{ theatres: ["PRHN"], filters: { languages: ["Telugu"] } }] });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise", "English");
    world.variant("ET2", "The Paradise", "Telugu");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.open("ET1", "AAAA", TOMORROW);
    world.open("ET2", "PRHN", TOMORROW);
    await runner(world).cycle();
    expect(world.calls.byMovie.map((call) => call.eventCode)).toEqual(["ET1"]);
    expect(world.calls.venue).toEqual([{ venueCode: "PRHN", date: code(TOMORROW) }]);
    expect(await notified(alert)).toBe(1);
  });

  test("filters are still decided by the theatre's own showtimes: a Telugu alert ignores an English show", async () => {
    const [alert] = await seed({ alerts: [{ theatres: ["PRHN"], filters: { languages: ["Telugu"] } }] });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise", "English");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.open("ET1", "PRHN", TOMORROW);
    const result = await runner(world).cycle();
    expect(world.calls.venue).toHaveLength(1);
    expect(result.matches).toBe(0);
    expect(await notified(alert)).toBe(0);
  });

  test("when by-movie would cost more than the theatres themselves, the theatres are checked directly", async () => {
    const [alert] = await seed({ alerts: [{ theatres: ["PRHN"] }] });
    const world = bmsWorld();
    ["ET1", "ET2", "ET3"].forEach((eventCode, i) => world.variant(eventCode, "The Paradise", ["English", "Telugu", "Hindi"][i]));
    world.lists.movies = ["ET1", "ET2", "ET3"].map((eventCode) => ({ eventCode, title: "The Paradise" }));
    world.open("ET3", "PRHN", TOMORROW);
    await runner(world).cycle();
    expect(world.calls.byMovie).toEqual([]);
    expect(world.calls.venue).toEqual([{ venueCode: "PRHN", date: code(TOMORROW) }]);
    expect(await notified(alert)).toBe(1);
  });

  test("two movies at one theatre: one closed and one unknown still gets the theatre checked", async () => {
    const [, other] = await seed({ alerts: [{ theatres: ["PRHN"] }, { theatres: ["PRHN"], movie: "Hexed", movieId: 999 }] });
    await Movie.create({ contentId: 999, name: "Hexed" });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.variant("ET9", "Hexed");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.open("ET9", "PRHN", TOMORROW);
    await runner(world).cycle();
    expect(world.calls.venue).toEqual([{ venueCode: "PRHN", date: code(TOMORROW) }]);
    expect(await notified(other)).toBe(1);
  });
});

describe("theatres that are already open", () => {
  test("an open theatre with nothing that fits the alert is fetched once, then re-checked every 15 min", async () => {
    const [alert] = await seed({ alerts: [{ theatres: ["PRHN"], filters: { price_max: 100 } }] });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.open("ET1", "PRHN", TOMORROW);
    const run = runner(world);

    await run.cycle();
    expect(world.calls.venue).toHaveLength(1);

    for (let i = 0; i < 2; i++) {
      world.clearCalls();
      clearCache();
      run.advance(5 * MIN);
      await run.cycle();
      expect(world.calls.venue).toEqual([]);
    }

    world.clearCalls();
    clearCache();
    run.advance(5 * MIN);
    await run.cycle();
    expect(world.calls.venue).toEqual([{ venueCode: "PRHN", date: code(TOMORROW) }]);
    expect(await notified(alert)).toBe(0);
  });

  test("a theatre fetched right after it was listed is fetched again once BookMyShow's cache has caught up", async () => {
    const [alert] = await seed({ alerts: [{ theatres: ["PRHN"] }] });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.open("ET1", "PRHN", TOMORROW);
    let stale = true;
    const getVenueShowtimes = world.client.getVenueShowtimes;
    world.client.getVenueShowtimes = async (venueCode, region, date) => {
      if (stale) {
        world.calls.venue.push({ venueCode, date });
        return { venue: { code: venueCode, name: venueCode }, events: [] };
      }
      return getVenueShowtimes(venueCode, region, date);
    };
    const run = runner(world);
    await run.cycle();
    expect(world.calls.venue).toHaveLength(1);
    expect(await notified(alert)).toBe(0);

    stale = false;
    world.clearCalls();
    clearCache();
    run.advance(5 * MIN);
    await run.cycle();
    expect(world.calls.venue).toEqual([{ venueCode: "PRHN", date: code(TOMORROW) }]);
    expect(await notified(alert)).toBe(1);
  });

  test("a theatre newly listed by a later by-movie answer is fetched in that cycle", async () => {
    const [first, second] = await seed({ alerts: [{ theatres: ["AAAA"], filters: { price_max: 100 } }, { theatres: ["PRHN"], email: "second@example.com" }] });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.open("ET1", "AAAA", TOMORROW);
    const run = runner(world);
    await run.cycle();

    world.open("ET1", "PRHN", TOMORROW);
    world.clearCalls();
    clearCache();
    run.advance(5 * MIN);
    await run.cycle();
    expect(world.calls.venue).toEqual([{ venueCode: "PRHN", date: code(TOMORROW) }]);
    expect(await notified(first)).toBe(0);
    expect(await notified(second)).toBe(1);
  });
});

describe("keeping up with BookMyShow", () => {
  test("a movie that opens under a code not seen before is learnt from the city list", async () => {
    const [alert] = await seed({ alerts: [{ theatres: ["PRHN"] }] });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise", "Hindi");
    world.variant("ET2", "The Paradise", "Telugu");
    world.lists.upcoming = [{ eventCode: "ET1", title: "The Paradise" }];
    const run = runner(world);
    await run.cycle();
    expect(world.calls.byMovie.map((call) => call.eventCode)).toEqual(["ET1"]);

    world.open("ET2", "PRHN", TOMORROW);
    world.lists.movies = [{ eventCode: "ET2", title: "The Paradise" }];
    world.clearCalls();
    clearCache();
    run.advance(availability.LIST_REFRESH_MS);
    await run.cycle();
    expect(world.calls.lists).toEqual(["movies"]);
    expect(world.calls.venue).toEqual([{ venueCode: "PRHN", date: code(TOMORROW) }]);
    expect(await notified(alert)).toBe(1);
  });

  test("theatres waiting equally long take turns when the budget cannot cover them all", async () => {
    await seed({ alerts: [{}, { date: DAY_AFTER }] });
    const world = bmsWorld({ intervalMs: 150_000 });
    world.variant("ET1", "The Paradise");
    const { getEventShowtimes, ...withoutByMovie } = world.client;
    const run = runner({ ...world, client: withoutByMovie });
    for (let i = 0; i < 8; i++) {
      clearCache();
      await run.cycle();
      run.advance(45 * MIN);
    }
    const fetches = new Map();
    for (const call of world.calls.venue) fetches.set(`${call.venueCode}|${call.date}`, (fetches.get(`${call.venueCode}|${call.date}`) || 0) + 1);
    expect(getEventShowtimes).toBeDefined();
    expect(fetches.size).toBe(8);
    expect([...fetches.values()]).toEqual(Array(8).fill(2));
  });

  test("a theatre is fetched again after the cache window when the movie that opened was missing, even if another was there", async () => {
    const [, alert] = await seed({ alerts: [{ theatres: ["PRHN"], movie: "Other Film", movieId: 999, filters: { price_max: 100 } }, { theatres: ["PRHN"] }] });
    const world = bmsWorld();
    world.variant("ET5", "Other Film");
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET5", title: "Other Film" }, { eventCode: "ET1", title: "The Paradise" }];
    world.open("ET5", "PRHN", TOMORROW);
    world.open("ET1", "PRHN", TOMORROW);
    let stale = true;
    const getVenueShowtimes = world.client.getVenueShowtimes;
    world.client.getVenueShowtimes = async (...args) => {
      const showtimes = await getVenueShowtimes(...args);
      return stale ? { ...showtimes, events: showtimes.events.filter((event) => event.title !== "The Paradise") } : showtimes;
    };
    const run = runner(world);
    await run.cycle();
    expect(await notified(alert)).toBe(0);

    stale = false;
    world.clearCalls();
    clearCache();
    run.advance(5 * MIN);
    await run.cycle();
    expect(world.calls.venue).toEqual([{ venueCode: "PRHN", date: code(TOMORROW) }]);
    expect(await notified(alert)).toBe(1);
  });

  test("alerts settled by a fresh by-movie answer get a last checked time", async () => {
    const [alert] = await seed({ alerts: [{ theatres: ["PRHN"] }] });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.lists.upcoming = [{ eventCode: "ET1", title: "The Paradise" }];
    await runner(world).cycle();
    expect(world.calls.venue).toEqual([]);
    expect((await Alert.findById(alert._id).lean()).last_checked_at).toBeInstanceOf(Date);
  });
});

describe("never hiding a theatre by mistake", () => {
  test("with no known code the theatres are checked as before, and the code is learnt from them", async () => {
    const [alert] = await seed({ alerts: [{ theatres: ["PRHN", "AAAA"] }] });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.variant("ET5", "Other Film");
    world.open("ET5", "PRHN", TOMORROW);
    world.open("ET1", "AAAA", TOMORROW);
    const run = runner(world);
    await run.cycle();
    expect(world.calls.venue.map((call) => call.venueCode).sort()).toEqual(["AAAA", "PRHN"]);
    expect(await notified(alert)).toBe(1);
    expect(availability.codesFor("HYD", "theparadise", Date.now())).toEqual(["ET1"]);
  });

  test("a failed by-movie answer sends its theatres to a direct check in the same cycle", async () => {
    const [alert] = await seed({ alerts: [{ theatres: ["PRHN"] }, { theatres: ["AAAA"] }] });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.open("ET1", "PRHN", TOMORROW);
    world.faults.byMovie = () => { throw new Error("BookMyShow HTTP 500"); };
    await runner(world).cycle();
    expect(world.calls.venue.map((call) => call.venueCode).sort()).toEqual(["AAAA", "PRHN"]);
    expect(await notified(alert)).toBe(1);
  });

  test("an answer we cannot read is treated like a failure, not as 'closed'", async () => {
    const [alert] = await seed();
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.open("ET1", "CCCC", TOMORROW);
    world.faults.byMovie = () => null;
    await runner(world).cycle();
    expect(world.calls.venue).toHaveLength(4);
    expect(await notified(alert)).toBe(1);
  });

  test("by-movie checks that keep failing are switched off for an hour", async () => {
    await seed({ alerts: [{ theatres: ["PRHN", "AAAA"] }, { theatres: ["BBBB", "CCCC"], movie: "Hexed", movieId: 999 }, { theatres: ["PRHN", "BBBB"], movie: "Dune", movieId: 998 }] });
    const world = bmsWorld();
    for (const [eventCode, title] of [["ET1", "The Paradise"], ["ET2", "Hexed"], ["ET3", "Dune"]]) {
      world.variant(eventCode, title);
      world.lists.movies.push({ eventCode, title });
    }
    world.faults.byMovie = () => { throw new Error("BookMyShow HTTP 404"); };
    const run = runner(world);
    await run.cycle();
    expect(world.calls.byMovie).toHaveLength(3);
    world.clearCalls();
    clearCache();
    run.advance(10 * MIN);
    await run.cycle();
    expect(world.calls.byMovie).toHaveLength(0);
    expect(world.calls.venue.length).toBeGreaterThan(0);
    world.clearCalls();
    world.faults.byMovie = null;
    clearCache();
    run.advance(60 * MIN);
    await run.cycle();
    expect(world.calls.byMovie.length).toBeGreaterThan(0);
  });

  test("a block during a by-movie check stops the cycle with no further requests", async () => {
    await seed();
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.faults.byMovie = () => { throw new BmsBlockedError("BookMyShow rate limited the client"); };
    const result = await runner(world).cycle();
    expect(result.stoppedBy).toBe("BookMyShow rate limited the client");
    expect(world.calls.venue).toEqual([]);
  });

  test("a block while loading movie lists stops the cycle", async () => {
    await seed();
    const world = bmsWorld();
    world.client.getCityMovies = async () => { throw new BmsBlockedError("BookMyShow denied access (HTTP 403)"); };
    const result = await runner(world).cycle();
    expect(result.stoppedBy).toMatch(/denied/);
    expect(world.calls.byMovie).toEqual([]);
    expect(world.calls.venue).toEqual([]);
  });

  test("a failed movie list is not retried every cycle and the theatres are still checked", async () => {
    await seed({ alerts: [{ theatres: ["PRHN"] }] });
    const world = bmsWorld();
    let listCalls = 0;
    world.client.getCityMovies = async () => { listCalls++; throw new Error("BookMyShow HTTP 500"); };
    const run = runner(world);
    await run.cycle();
    expect(listCalls).toBe(2);
    clearCache();
    run.advance(5 * MIN);
    await run.cycle();
    expect(listCalls).toBe(2);
    expect(world.calls.venue.length).toBe(2);
  });

  test("a theatre skipped as 'not open yet' is still checked directly once an hour", async () => {
    await seed({ alerts: [{ theatres: ["PRHN"] }] });
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    const run = runner(world);
    for (let minute = 0; minute < 60; minute += 5) {
      await run.cycle();
      run.advance(5 * MIN);
      clearCache();
    }
    expect(world.calls.venue).toEqual([]);
    run.advance(SAFETY_CHECK_MS);
    await run.cycle();
    expect(world.calls.venue).toEqual([{ venueCode: "PRHN", date: code(TOMORROW) }]);
  });

  test("closed answers are refreshed every few minutes, not every cycle in between", async () => {
    await seed();
    const world = bmsWorld();
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    const run = runner(world);
    await run.cycle();
    run.advance(2 * MIN);
    await run.cycle();
    expect(world.calls.byMovie).toHaveLength(1);
    run.advance(availability.EVENT_REFRESH_MS);
    await run.cycle();
    expect(world.calls.byMovie).toHaveLength(2);
    expect(world.calls.venue).toEqual([]);
  });

  test("by-movie checks never take more than their share of a paced cycle", async () => {
    const movies = ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8"];
    await seed({ alerts: movies.map((title, i) => ({ movie: title, movieId: 500 + i })) });
    const world = bmsWorld({ intervalMs: 20_000 });
    movies.forEach((title, i) => {
      world.variant(`ET${100 + i}`, title);
      world.lists.movies.push({ eventCode: `ET${100 + i}`, title });
    });
    let now = 1_900_000_000_000;
    const clock = () => now;
    const tick = (fn) => async (...args) => { now += 20_000; return fn(...args); };
    world.client.getEventShowtimes = tick(world.client.getEventShowtimes);
    world.client.getVenueShowtimes = tick(world.client.getVenueShowtimes);
    world.client.getCityMovies = tick(world.client.getCityMovies);
    const result = await scanBmsAlerts({ client: world.client, clock, windowMs: 5 * MIN });
    expect(result.requests).toBeLessThanOrEqual(15);
    expect(result.byMovieRequests + result.listRequests).toBeLessThanOrEqual(10);
    expect(now - 1_900_000_000_000).toBeLessThanOrEqual(5 * MIN + 20_000);
  });
});

describe("answering theatres from by-movie data", () => {
  const openEverywhere = (world, options) => THEATRES.forEach((theatre) => world.open("ET1", theatre, TOMORROW, options));

  test("one theatre is fetched to learn the variant's format, then the rest are settled from the by-movie answer", async () => {
    await seed({ alerts: [{ filters: { price_max: 100 } }] });
    const world = bmsWorld({ withShows: true });
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    openEverywhere(world);
    const result = await runner(world).cycle();

    expect(world.calls.venue).toHaveLength(1);
    expect(result).toMatchObject({ answered: 3, checked: 4, matches: 0 });
  });

  test("open theatres with nothing that fits are re-checked with one by-movie request instead of one per theatre", async () => {
    const [alert] = await seed({ alerts: [{ filters: { price_max: 100 } }] });
    const world = bmsWorld({ withShows: true });
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    openEverywhere(world);
    const run = runner(world);
    await run.cycle();

    for (let i = 0; i < 2; i++) {
      world.clearCalls();
      clearCache();
      run.advance(5 * MIN);
      await run.cycle();
      expect(world.calls.venue).toEqual([]);
    }

    world.clearCalls();
    clearCache();
    run.advance(5 * MIN);
    const result = await run.cycle();
    expect(world.calls.venue).toEqual([]);
    expect(world.calls.byMovie).toEqual([{ eventCode: "ET1", date: code(TOMORROW) }]);
    expect(result).toMatchObject({ answered: 4, checked: 4, venueRequests: 0, byMovieRequests: 1, matches: 0 });
    expect(await notified(alert)).toBe(0);
  });

  test("a show that fits found in by-movie data is confirmed from the theatre itself and notified with its details", async () => {
    const [alert] = await seed({ alerts: [{ filters: { price_max: 300 } }] });
    const world = bmsWorld({ withShows: true });
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    openEverywhere(world, { price: "400.00" });
    const run = runner(world);
    await run.cycle();
    expect(await notified(alert)).toBe(0);

    world.open("ET1", "BBBB", TOMORROW, { time: "2130", price: "250.00" });
    world.clearCalls();
    clearCache();
    run.advance(15 * MIN);
    const result = await run.cycle();

    expect(world.calls.byMovie).toEqual([{ eventCode: "ET1", date: code(TOMORROW) }]);
    expect(world.calls.venue).toEqual([{ venueCode: "BBBB", date: code(TOMORROW) }]);
    expect(result).toMatchObject({ matches: 1, answered: 3 });
    const notification = await AlertNotification.findOne({ alert_id: alert._id }).lean();
    expect(notification.payload.matches).toHaveLength(1);
    expect(notification.payload.matches[0]).toMatchObject({ venue: "BBBB", screen: "SCREEN 1", screen_format: "2D", language: "English", price: 250, source: "bookmyshow" });
  });

  test("theatres that open later are settled from the by-movie answer that listed them", async () => {
    const [alert] = await seed({ alerts: [{ filters: { price_max: 300 } }] });
    const world = bmsWorld({ withShows: true });
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.open("ET1", "AAAA", TOMORROW, { price: "400.00" });
    const run = runner(world);
    await run.cycle();
    expect(world.calls.venue).toEqual([{ venueCode: "AAAA", date: code(TOMORROW) }]);

    ["BBBB", "CCCC", "PRHN"].forEach((theatre) => world.open("ET1", theatre, TOMORROW, { price: "400.00" }));
    world.clearCalls();
    clearCache();
    run.advance(availability.EVENT_REFRESH_MS);
    const result = await run.cycle();
    expect(world.calls.byMovie).toHaveLength(1);
    expect(world.calls.venue).toEqual([]);
    expect(result).toMatchObject({ answered: 4, matches: 0 });
    expect(await notified(alert)).toBe(0);
  });

  test("a later theatre with a show that fits is still fetched and notified in the cycle it opens", async () => {
    const [alert] = await seed({ alerts: [{ filters: { price_max: 300 } }] });
    const world = bmsWorld({ withShows: true });
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.open("ET1", "AAAA", TOMORROW, { price: "400.00" });
    const run = runner(world);
    await run.cycle();

    world.open("ET1", "CCCC", TOMORROW, { price: "400.00" });
    world.open("ET1", "PRHN", TOMORROW, { price: "200.00" });
    world.clearCalls();
    clearCache();
    run.advance(availability.EVENT_REFRESH_MS);
    const result = await run.cycle();
    expect(world.calls.venue).toEqual([{ venueCode: "PRHN", date: code(TOMORROW) }]);
    expect(result).toMatchObject({ matches: 1 });
    const notification = await AlertNotification.findOne({ alert_id: alert._id }).lean();
    expect(notification.payload.matches[0]).toMatchObject({ venue: "PRHN", price: 200, screen: "SCREEN 1" });
  });

  test("a language filter only waits on variants in that language", async () => {
    const [alert] = await seed({ alerts: [{ filters: { languages: ["Telugu"], price_max: 100 } }] });
    const world = bmsWorld({ withShows: true });
    world.variant("ET1", "The Paradise", "English");
    world.variant("ET2", "The Paradise", "Telugu");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }, { eventCode: "ET2", title: "The Paradise" }];
    THEATRES.forEach((theatre) => {
      world.open("ET1", theatre, TOMORROW);
      world.open("ET2", theatre, TOMORROW);
    });
    const run = runner(world);
    await run.cycle();

    world.clearCalls();
    clearCache();
    run.advance(15 * MIN);
    const result = await run.cycle();
    expect(world.calls.venue).toEqual([]);
    expect(world.calls.byMovie).toEqual([{ eventCode: "ET2", date: code(TOMORROW) }]);
    expect(result).toMatchObject({ answered: 4, matches: 0 });
    expect(await notified(alert)).toBe(0);
  });

  test("when one theatre is due, it is fetched directly since a by-movie request would not save anything", async () => {
    await seed({ alerts: [{ theatres: ["PRHN"], filters: { price_max: 100 } }] });
    const world = bmsWorld({ withShows: true });
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    world.open("ET1", "PRHN", TOMORROW);
    const run = runner(world);
    await run.cycle();

    world.clearCalls();
    clearCache();
    run.advance(15 * MIN);
    await run.cycle();
    expect(world.calls.venue).toEqual([{ venueCode: "PRHN", date: code(TOMORROW) }]);
  });

  test("a failed by-movie re-check falls back to fetching the theatres in the same cycle", async () => {
    await seed({ alerts: [{ filters: { price_max: 100 } }] });
    const world = bmsWorld({ withShows: true });
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    openEverywhere(world);
    const run = runner(world);
    await run.cycle();

    world.faults.byMovie = () => { throw new Error("boom"); };
    world.clearCalls();
    clearCache();
    run.advance(15 * MIN);
    const result = await run.cycle();
    expect(world.calls.byMovie).toHaveLength(1);
    expect(world.calls.venue).toHaveLength(4);
    expect(result).toMatchObject({ answered: 0, checked: 4 });
  });
});

describe("theatres answered from by-movie data are still fetched directly", () => {
  test("an open theatre settled from by-movie data is still fetched directly once an hour", async () => {
    await seed({ alerts: [{ filters: { price_max: 100 } }] });
    const world = bmsWorld({ withShows: true });
    world.variant("ET1", "The Paradise");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }];
    THEATRES.forEach((theatre) => world.open("ET1", theatre, TOMORROW));
    const run = runner(world);
    await run.cycle();

    const fetched = new Set();
    for (let minutes = 5; minutes <= 65; minutes += 5) {
      world.clearCalls();
      clearCache();
      run.advance(5 * MIN);
      await run.cycle();
      world.calls.venue.forEach((call) => fetched.add(call.venueCode));
    }
    expect([...fetched].sort()).toEqual([...THEATRES].sort());
  });

  test("an alert for a movie the by-movie data misses at an open theatre is caught by the hourly direct check", async () => {
    const [, other] = await seed({ alerts: [{ filters: { price_max: 100 } }, { movie: "Other Film", movieId: 999, theatres: ["PRHN"] }] });
    const world = bmsWorld({ withShows: true });
    world.variant("ET1", "The Paradise");
    world.variant("ET7", "Other Film");
    world.lists.movies = [{ eventCode: "ET1", title: "The Paradise" }, { eventCode: "ET7", title: "Other Film" }];
    THEATRES.forEach((theatre) => world.open("ET1", theatre, TOMORROW));
    const getEventShowtimes = world.client.getEventShowtimes;
    world.client.getEventShowtimes = async (eventCode, region, date) => {
      const answer = await getEventShowtimes(eventCode, region, date);
      if (eventCode !== "ET7" || answer.noShows) return answer;
      return { ...answer, venues: answer.venues.filter((venue) => venue !== "PRHN"), shows: Object.fromEntries(Object.entries(answer.shows || {}).filter(([venue]) => venue !== "PRHN")) };
    };
    const run = runner(world);
    await run.cycle();
    world.open("ET7", "PRHN", TOMORROW);
    world.open("ET7", "AAAA", TOMORROW);

    for (let minutes = 5; minutes <= 65 && (await notified(other)) === 0; minutes += 5) {
      clearCache();
      run.advance(5 * MIN);
      await run.cycle();
    }
    expect(await notified(other)).toBe(1);
  });
});
