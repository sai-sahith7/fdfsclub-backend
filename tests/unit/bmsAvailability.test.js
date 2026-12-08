const availability = require("../../services/bmsAvailability");
const { parseEventShowtimes } = require("../../clients/bmsClient");

const { OPEN, CLOSED, UNKNOWN, EVENT_REFRESH_MS, EVENT_MAX_AGE_MS, CODE_TTL_MS } = availability;
const fixture = (name) => require(`../fixtures/bms/${name}.json`);

const T0 = 1_800_000_000_000;
const ask = (overrides = {}) =>
  availability.evaluate({ region: "HYD", movieName: "Avengers: Doomsday", venueCode: "PRHN", date: "20261218", now: T0, ...overrides });

const answer = ({ date, venues = [], dates = [], variants = [], noShows = false, title = null, requestedDate = date }) => ({
  noShows, date, requestedDate, venues, dates, variants, title,
});

beforeEach(() => availability.reset());

describe("dateState", () => {
  const strip = [{ code: "20261217", open: true }, { code: "20261218", open: true }, { code: "20261221", open: false }];
  test("dates in the strip are open or closed as shown", () => {
    expect(availability.dateState(strip, "20261218")).toBe(OPEN);
    expect(availability.dateState(strip, "20261221")).toBe(CLOSED);
  });
  test("a date before the first open date is closed", () => {
    expect(availability.dateState(strip, "20261210")).toBe(CLOSED);
  });
  test("a date after the strip, or before a strip that starts closed, is unknown", () => {
    expect(availability.dateState(strip, "20261230")).toBe(UNKNOWN);
    expect(availability.dateState([{ code: "20261217", open: false }], "20261210")).toBe(UNKNOWN);
    expect(availability.dateState([], "20261210")).toBe(UNKNOWN);
  });
});

describe("evaluate", () => {
  test("no title or no known movie code means check the theatre directly", () => {
    expect(ask({ movieName: "" })).toMatchObject({ state: UNKNOWN, needs: [] });
    expect(ask()).toMatchObject({ state: UNKNOWN, needs: [] });
  });

  test("a known code with no answer yet asks for a by-movie check", () => {
    availability.learnCode("Avengers: Doomsday", "ET00439706", T0);
    expect(ask()).toMatchObject({ state: UNKNOWN, needs: ["ET00439706"] });
  });

  test("titles match the way by-venue matching does (case, punctuation, bracketed suffixes)", () => {
    availability.learnCode("AVENGERS - DOOMSDAY (3D)", "ET00439706", T0);
    expect(ask().needs).toEqual(["ET00439706"]);
  });

  test("no shows in the region closes every theatre and date", () => {
    availability.learnCode("Avengers: Doomsday", "ET1", T0);
    availability.recordEvent("HYD", null, "ET1", "20261218", answer({ noShows: true }), T0);
    expect(ask()).toMatchObject({ state: CLOSED, reason: "no shows in the region yet" });
    expect(ask({ date: "20261225", venueCode: "OTHER" })).toMatchObject({ state: CLOSED });
  });

  test("a theatre listed for the date is open; one not listed is closed", () => {
    availability.learnCode("Avengers: Doomsday", "ET1", T0);
    availability.recordEvent("HYD", null, "ET1", "20261218", answer({ date: "20261218", venues: ["PRHN"], dates: [{ code: "20261218", open: true }] }), T0);
    expect(ask()).toMatchObject({ state: OPEN });
    expect(ask({ venueCode: "XXXX" })).toMatchObject({ state: CLOSED, reason: "not at this theatre" });
  });

  test("an answer for another date means the asked date has no shows for that variant", () => {
    availability.learnCode("Avengers: Doomsday", "ET1", T0);
    const parsed = parseEventShowtimes(fixture("by-event-multi-variant-substituted-date"), "20261202");
    availability.recordEvent("HYD", "avengersdoomsday", "ET00439706", "20261202", parsed, T0);
    const all = availability.codesFor("HYD", "avengersdoomsday", T0);
    expect(all).toHaveLength(8);
    expect(ask({ date: "20261202" }).needs).not.toContain("ET00439706");
    expect(ask({ date: "20261217", venueCode: "PRHN" })).toMatchObject({ state: OPEN });
  });

  test("an answer for another date does not close a date the strip shows as open", () => {
    availability.learnCode("Avengers: Doomsday", "ET1", T0);
    const strip = [{ code: "20261217", open: true }, { code: "20261218", open: true }];
    availability.recordEvent("HYD", null, "ET1", "20261218", answer({ date: "20261217", requestedDate: "20261218", venues: ["X"], dates: strip }), T0);
    expect(ask()).toMatchObject({ state: UNKNOWN, needs: ["ET1"] });
  });

  test("a date closed in the strip is closed for that variant", () => {
    availability.learnCode("Avengers: Doomsday", "ET1", T0);
    availability.recordEvent("HYD", null, "ET1", "20261217", answer({ date: "20261217", venues: ["X"], dates: [{ code: "20261217", open: true }, { code: "20261221", open: false }] }), T0);
    expect(ask({ date: "20261221" })).toMatchObject({ state: CLOSED, reason: "date not open yet" });
    expect(ask({ date: "20261218" })).toMatchObject({ state: UNKNOWN, needs: ["ET1"] });
  });

  test("open in any one variant is open; unknown variants are asked about", () => {
    availability.learnCode("Avengers: Doomsday", "ET100", T0);
    availability.learnCode("Avengers: Doomsday", "ET200", T0);
    availability.recordEvent("HYD", null, "ET100", "20261218", answer({ date: "20261218", venues: ["OTHER"], dates: [{ code: "20261218", open: true }] }), T0);
    expect(ask()).toMatchObject({ state: UNKNOWN, needs: ["ET200"] });
    availability.recordEvent("HYD", null, "ET200", "20261218", answer({ date: "20261218", venues: ["PRHN"], dates: [{ code: "20261218", open: true }] }), T0);
    expect(ask()).toMatchObject({ state: OPEN });
  });

  test("closed needs every variant to be closed", () => {
    availability.learnCode("Avengers: Doomsday", "ET100", T0);
    availability.learnCode("Avengers: Doomsday", "ET200", T0);
    availability.recordEvent("HYD", null, "ET100", "20261218", answer({ noShows: true }), T0);
    availability.recordEvent("HYD", null, "ET200", "20261218", answer({ date: "20261218", venues: [], dates: [{ code: "20261218", open: true }] }), T0);
    const result = ask();
    expect(result.state).toBe(CLOSED);
    expect(result.basis.map((entry) => entry.code).sort()).toEqual(["ET100", "ET200"]);
  });

  test("variants listed by BookMyShow join the codes for that region only", () => {
    const parsed = parseEventShowtimes(fixture("by-event-multi-variant-substituted-date"), "20261202");
    availability.recordEvent("HYD", "avengersdoomsday", "ET00439706", "20261202", parsed, T0);
    expect(availability.codesFor("HYD", "avengersdoomsday", T0)).toContain("ET00526371");
    expect(availability.codesFor("BANG", "avengersdoomsday", T0)).toContain("ET00526371");
  });

  test("one region's answer never closes another region", () => {
    availability.learnCode("Avengers: Doomsday", "ET1", T0);
    availability.recordEvent("HYD", null, "ET1", "20261218", answer({ noShows: true }), T0);
    expect(ask({ region: "BANG" })).toMatchObject({ state: UNKNOWN, needs: ["ET1"] });
  });

  test("closed answers go stale for refreshing, then stop counting after the max age", () => {
    availability.learnCode("Avengers: Doomsday", "ET1", T0);
    availability.recordEvent("HYD", null, "ET1", "20261218", answer({ noShows: true }), T0);
    expect(availability.isStale(ask(), T0)).toBe(false);
    expect(availability.isStale(ask({ now: T0 + EVENT_REFRESH_MS }), T0 + EVENT_REFRESH_MS)).toBe(true);
    expect(ask({ now: T0 + EVENT_MAX_AGE_MS + 1 })).toMatchObject({ state: UNKNOWN, needs: ["ET1"] });
  });

  test("a not-understood answer records nothing", () => {
    availability.learnCode("Avengers: Doomsday", "ET1", T0);
    availability.recordEvent("HYD", null, "ET1", "20261218", null, T0);
    expect(ask()).toMatchObject({ state: UNKNOWN, needs: ["ET1"] });
  });

  test("by-venue answers and city lists teach codes", () => {
    availability.learnFromVenue({ events: [{ title: "Avengers: Doomsday", variants: [{ child: { EventCode: "ET9" } }, { child: {} }] }] }, T0);
    availability.learnFromList([{ title: "Avengers: Doomsday", eventCode: "ET8" }, { title: null, eventCode: "ET7" }, { title: "X", eventCode: "bad" }], T0);
    expect(availability.codesFor("HYD", "avengersdoomsday", T0)).toEqual(["ET8", "ET9"]);
    expect(availability.codesFor("HYD", "x", T0)).toEqual([]);
  });

  test("old codes and answers are pruned", () => {
    availability.learnCode("Avengers: Doomsday", "ET1", T0);
    availability.recordEvent("HYD", null, "ET1", "20261218", answer({ noShows: true }), T0);
    availability.prune(T0 + CODE_TTL_MS + 1);
    expect(availability.codesFor("HYD", "avengersdoomsday", T0 + CODE_TTL_MS + 1)).toEqual([]);
  });

  test("lists are due again only after the refresh interval", () => {
    expect(availability.listDue("HYD", "movies", T0)).toBe(true);
    availability.markListFetched("HYD", "movies", T0);
    expect(availability.listDue("HYD", "movies", T0 + 60_000)).toBe(false);
    expect(availability.listDue("HYD", "upcoming", T0 + 60_000)).toBe(true);
    expect(availability.listDue("HYD", "movies", T0 + availability.LIST_REFRESH_MS)).toBe(true);
  });
});

describe("when a theatre opened", () => {
  test("a theatre keeps the time it was first listed across later answers", () => {
    availability.learnCode("Avengers: Doomsday", "ET1", T0);
    const open = (venues) => answer({ date: "20261218", venues, dates: [{ code: "20261218", open: true }] });
    availability.recordEvent("HYD", null, "ET1", "20261218", open(["PRHN"]), T0);
    availability.recordEvent("HYD", null, "ET1", "20261218", open(["PRHN", "XXXX"]), T0 + 300_000);
    expect(ask({ now: T0 + 300_000 })).toMatchObject({ state: OPEN, openedAt: T0 });
    expect(ask({ venueCode: "XXXX", now: T0 + 300_000 })).toMatchObject({ state: OPEN, openedAt: T0 + 300_000 });
  });

  test("a theatre that drops off and comes back counts as newly opened", () => {
    availability.learnCode("Avengers: Doomsday", "ET1", T0);
    const open = (venues) => answer({ date: "20261218", venues, dates: [{ code: "20261218", open: true }] });
    availability.recordEvent("HYD", null, "ET1", "20261218", open(["PRHN"]), T0);
    availability.recordEvent("HYD", null, "ET1", "20261218", open(["XXXX"]), T0 + 300_000);
    availability.recordEvent("HYD", null, "ET1", "20261218", open(["PRHN", "XXXX"]), T0 + 600_000);
    expect(ask({ now: T0 + 600_000 })).toMatchObject({ state: OPEN, openedAt: T0 + 600_000 });
  });
});

describe("byMovieView", () => {
  const NOW = 1_900_000_000_000;
  const show = (id) => ({ SessionId: id, ShowDateCode: "20261205", ShowDateTime: "202612051900", CutOffDateTime: "202612051845", AvailStatus: "3", ScreenName: "", Categories: [] });
  const answer = (venues, { variants = [], date = "20261205", shows } = {}) => ({
    noShows: false, date, dates: [{ code: date, open: true }], venues, variants, title: "The Paradise",
    shows: shows || Object.fromEntries(venues.map((venue) => [venue, [show(`${venue}-1`)]])),
  });
  const teach = (code, language = "English", dimension = "2D") =>
    availability.learnFromVenue({ events: [{ title: "The Paradise", variants: [{ child: { EventCode: code, EventLanguage: language, EventDimension: dimension } }] }] }, NOW);
  const view = (options = {}) =>
    availability.byMovieView({ region: "HYD", movieName: "The Paradise", venueCode: "PRHN", date: "20261205", now: NOW, ...options });

  beforeEach(() => availability.reset());

  test("a fresh answer listing the theatre gives its sessions with the variant's format", () => {
    teach("ET1");
    availability.recordEvent("HYD", "theparadise", "ET1", "20261205", answer(["PRHN"]), NOW);
    const result = view();
    expect(result.missing).toEqual([]);
    expect(result.event.variants).toEqual([{ child: { EventCode: "ET1", EventLanguage: "English", EventDimension: "2D" }, shows: [show("PRHN-1")] }]);
  });

  test("a fresh answer not listing the theatre settles it with no sessions", () => {
    availability.recordEvent("HYD", "theparadise", "ET1", "20261205", answer(["AAAA"]), NOW);
    expect(view()).toEqual({ missing: [], at: NOW, event: null, found: null });
  });

  test("a listed theatre whose variant format is unknown cannot be answered", () => {
    availability.recordEvent("HYD", "theparadise", "ET1", "20261205", answer(["PRHN"]), NOW);
    expect(view()).toBeNull();
  });

  test("an answer without shows cannot be answered", () => {
    teach("ET1");
    const bare = answer(["PRHN"]);
    delete bare.shows;
    availability.recordEvent("HYD", "theparadise", "ET1", "20261205", bare, NOW);
    expect(view()).toBeNull();
  });

  test("every variant BookMyShow lists must have a fresh answer", () => {
    teach("ET1");
    teach("ET2", "Telugu");
    const variants = [{ eventCode: "ET1", language: "English" }, { eventCode: "ET2", language: "Telugu" }];
    availability.recordEvent("HYD", "theparadise", "ET1", "20261205", answer(["PRHN"], { variants }), NOW);
    expect(view().missing).toEqual(["ET2"]);
    expect(view({ languages: ["english"] }).missing).toEqual([]);
    expect(view({ languages: ["Telugu"] }).missing).toEqual(["ET2"]);
  });

  test("answers are only used while fresh and newer than the theatre's last check", () => {
    teach("ET1");
    availability.recordEvent("HYD", "theparadise", "ET1", "20261205", answer(["PRHN"]), NOW);
    expect(view({ newerThan: NOW }).missing).toEqual(["ET1"]);
    expect(view({ now: NOW + availability.SESSIONS_MAX_AGE_MS + 1 }).missing).toEqual(["ET1"]);
    expect(view({ now: NOW + availability.EVENT_MAX_AGE_MS + 1 })).toBeNull();
  });

  test("another date or region is never used", () => {
    teach("ET1");
    availability.recordEvent("HYD", "theparadise", "ET1", "20261205", answer(["PRHN"]), NOW);
    expect(view({ date: "20261206" })).toBeNull();
    expect(view({ region: "BANG" })).toBeNull();
  });
});

describe("byMovieView never leaves out a variant it knows of", () => {
  const NOW = 1_900_000_000_000;
  const answer = (venues) => ({
    noShows: false, date: "20261205", dates: [{ code: "20261205", open: true }], venues, variants: [], title: "The Paradise",
    shows: Object.fromEntries(venues.map((venue) => [venue, [{ SessionId: `${venue}-1`, ShowDateCode: "20261205", ShowDateTime: "202612051900", CutOffDateTime: "", AvailStatus: "3", ScreenName: "", Categories: [] }]])),
  });
  const view = (options = {}) =>
    availability.byMovieView({ region: "HYD", movieName: "The Paradise", venueCode: "PRHN", date: "20261205", now: NOW, ...options });

  beforeEach(() => availability.reset());

  test("a code known for the movie but missing from BookMyShow's variant list still has to be answered", () => {
    availability.learnFromVenue({ events: [{ title: "The Paradise", variants: [{ child: { EventCode: "ET1", EventLanguage: "English", EventDimension: "2D" } }] }] }, NOW);
    availability.learnCode("The Paradise", "ET9", NOW);
    availability.recordEvent("HYD", "theparadise", "ET1", "20261205", answer(["PRHN"]), NOW);
    expect(view().missing).toEqual(["ET9"]);
  });

  test("once that code is answered as having no shows, the theatre can be settled", () => {
    availability.learnFromVenue({ events: [{ title: "The Paradise", variants: [{ child: { EventCode: "ET1", EventLanguage: "English", EventDimension: "2D" } }] }] }, NOW);
    availability.learnCode("The Paradise", "ET9", NOW);
    availability.recordEvent("HYD", "theparadise", "ET1", "20261205", answer(["PRHN"]), NOW);
    availability.recordEvent("HYD", "theparadise", "ET9", "20261205", { noShows: true, date: null, dates: [], venues: [], shows: {}, variants: [], title: null }, NOW);
    expect(view().missing).toEqual([]);
  });

  test("an unreadable answer for a theatre's variant is never used", () => {
    availability.learnFromVenue({ events: [{ title: "The Paradise", variants: [{ child: { EventCode: "ET1", EventLanguage: "English", EventDimension: "2D" } }] }] }, NOW);
    availability.recordEvent("HYD", "theparadise", "ET1", "20261205", { ...answer(["PRHN"]), shows: null }, NOW);
    expect(view()).toBeNull();
  });
});

describe("learning variants from by-movie answers", () => {
  const NOW = 1_900_000_000_000;
  const DATE = "20261205";
  const show = (id) => ({ SessionId: id, ShowDateCode: DATE, ShowDateTime: `${DATE}1900`, CutOffDateTime: `${DATE}1845`, AvailStatus: "3", ScreenName: "", Categories: [] });
  const VARIANTS = [
    { eventCode: "ET1", language: "English", format: "2D" },
    { eventCode: "ET2", language: "English", format: "IMAX 3D" },
    { eventCode: "ET3", language: "Telugu", format: "2D" },
  ];
  const answer = (venues, { variants = VARIANTS, unreadable = [] } = {}) => ({
    noShows: false, date: DATE, dates: [{ code: DATE, open: true }], venues, variants, title: "The Paradise", unreadable,
    shows: Object.fromEntries(venues.filter((venue) => !unreadable.includes(venue)).map((venue) => [venue, [show(`${venue}-1`)]])),
  });
  const ask = (overrides = {}) =>
    availability.evaluate({ region: "HYD", movieName: "The Paradise", venueCode: "PRHN", date: DATE, now: NOW, ...overrides });
  const view = (overrides = {}) =>
    availability.byMovieView({ region: "HYD", movieName: "The Paradise", venueCode: "PRHN", date: DATE, now: NOW, ...overrides });

  beforeEach(() => availability.reset());

  test("a variant's language and format come from the answer's format list, so no theatre fetch is needed to learn them", () => {
    availability.recordEvent("HYD", "theparadise", "ET1", DATE, answer(["PRHN"]), NOW);
    const result = view({ languages: ["English"] });
    expect(result.found.variants.find((variant) => variant.child.EventCode === "ET1").child).toEqual({ EventCode: "ET1", EventLanguage: "English", EventDimension: "2D" });
  });

  test("variants in a language the alert does not want are not asked about", () => {
    availability.recordEvent("HYD", "theparadise", "ET1", DATE, answer(["AAAA"]), NOW);
    const result = ask({ languages: ["English"], now: NOW + EVENT_MAX_AGE_MS / 2 });
    expect([...result.needs, ...result.basis.map((entry) => entry.code)]).not.toContain("ET3");
  });

  test("variants in a format the alert does not want are not asked about once a theatre has named the formats", () => {
    const variants = [...VARIANTS, { eventCode: "ET4", language: "English", format: "MS - Inf Vsn 4DX 3D" }];
    availability.recordEvent("HYD", "theparadise", "ET1", DATE, answer(["AAAA"], { variants }), NOW);
    expect(ask({ languages: ["English"], formats: ["MS INFINITY VISION 4DX-3D"] }).needs).toEqual(["ET2", "ET4"]);

    availability.learnFromVenue({ events: [{ title: "The Paradise", variants: [
      { child: { EventCode: "ET1", EventLanguage: "English", EventDimension: "2D" } },
      { child: { EventCode: "ET2", EventLanguage: "English", EventDimension: "3D" } },
    ] }] }, NOW);
    expect(ask({ languages: ["English"], formats: ["MS INFINITY VISION 4DX-3D"] }).needs).toEqual(["ET4"]);

    availability.recordEvent("HYD", "theparadise", "ET4", DATE, answer(["AAAA"], { variants }), NOW + 1000);
    const settled = ask({ languages: ["English"], formats: ["MS INFINITY VISION 4DX-3D"], now: NOW + 2000 });
    expect(settled).toMatchObject({ state: CLOSED, needs: [] });
    expect(settled.basis.map((entry) => entry.code)).toEqual(["ET4"]);
  });

  test("a format named only in the by-movie format list never rules a variant out, since a theatre may name it differently", () => {
    const variants = [...VARIANTS, { eventCode: "ET4", language: "English", format: "HDR By Barco" }];
    availability.recordEvent("HYD", "theparadise", "ET1", DATE, answer(["AAAA"], { variants }), NOW);
    expect(ask({ languages: ["English"], formats: ["2D"] }).needs).toEqual(expect.arrayContaining(["ET4"]));
  });

  test("while no wanted variant has shows, one other variant is kept fresh to spot new variants, not all of them", () => {
    availability.recordEvent("HYD", "theparadise", "ET1", DATE, answer(["AAAA"]), NOW);
    availability.recordEvent("HYD", "theparadise", "ET2", DATE, answer(["AAAA"]), NOW + 1000);
    availability.recordEvent("HYD", "theparadise", "ET3", DATE, { noShows: true, date: null, dates: [], venues: [], variants: [], title: null }, NOW + 2000);
    const result = ask({ languages: ["Telugu"], now: NOW + 3000 });
    expect(result).toMatchObject({ state: CLOSED, reason: "no shows in the region yet" });
    expect(result.basis.map((entry) => entry.code).sort()).toEqual(["ET2", "ET3"]);
  });

  test("a variant whose format is not known yet is still asked about", () => {
    availability.learnCode("The Paradise", "ET9", NOW);
    expect(ask({ formats: ["IMAX 3D"] }).needs).toContain("ET9");
  });

  test("a format learnt from a theatre is not replaced by the by-movie format list", () => {
    availability.learnFromVenue({ events: [{ title: "The Paradise", variants: [{ child: { EventCode: "ET1", EventLanguage: "English", EventDimension: "2D SCREEN 6" } }] }] }, NOW);
    availability.recordEvent("HYD", "theparadise", "ET1", DATE, answer(["PRHN"]), NOW);
    expect(view({ languages: ["English"], formats: [] }).found.variants.find((variant) => variant.child.EventCode === "ET1").child.EventDimension).toBe("2D SCREEN 6");
  });

  test("a theatre whose shows could not be read is left to a direct fetch, while the others are answered", () => {
    availability.recordEvent("HYD", "theparadise", "ET1", DATE, answer(["PRHN", "AAAA"], { variants: [], unreadable: ["PRHN"] }), NOW);
    availability.learnFromVenue({ events: [{ title: "The Paradise", variants: [{ child: { EventCode: "ET1", EventLanguage: "English", EventDimension: "2D" } }] }] }, NOW);
    expect(view()).toBeNull();
    expect(view({ venueCode: "AAAA" }).event.variants[0].shows).toEqual([show("AAAA-1")]);
  });

  test("shows found in one fresh variant are offered even while another variant still needs asking", () => {
    availability.recordEvent("HYD", "theparadise", "ET1", DATE, answer(["PRHN"]), NOW);
    const result = view({ languages: ["English"], now: NOW + 1, newerThan: 0 });
    expect(result.missing).toEqual(["ET2"]);
    expect(result.event).toBeNull();
    expect(result.found.variants.map((variant) => variant.child.EventCode)).toEqual(["ET1"]);
  });
});
