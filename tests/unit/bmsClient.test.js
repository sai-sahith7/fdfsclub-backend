const {
  BmsClient, BmsBlockedError, BmsBudgetError, BmsRateLimitError, ENDPOINT_LIMIT, ENDPOINT_WINDOW_MS, parseRobots, istToUtc, toDistrictSessions,
  MIN_INTERVAL_MS, JITTER_MS, MAX_SLOWDOWN, RECOVERY_REQUESTS, parseEventShowtimes, parseEventsShowtimes, parseSeatLayout, toDistrictSeatLayout, decryptSeatLayout,
} = require("../../clients/bmsClient");

const fixture = (name) => require(`../fixtures/bms/${name}.json`);

function fakeHttp(routes) {
  const calls = [];
  return {
    calls,
    fetch: async (url, options) => {
      calls.push({ url, options });
      const path = url.replace("https://in.bookmyshow.com", "");
      const route = routes.find(([prefix]) => path.startsWith(prefix));
      const [, status, body, headers = {}] = route || [null, 404, "not found"];
      return {
        status,
        headers: { get: (name) => headers[name.toLowerCase()] ?? null, getSetCookie: () => headers["set-cookie"] ? [headers["set-cookie"]] : [] },
        text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
      };
    },
  };
}

function clientWith(routes, options = {}) {
  let clock = 1_000_000;
  const sleeps = [];
  const http = fakeHttp([["/robots.txt", 200, "User-agent: *\nDisallow: /payment/\n"], ...routes]);
  const client = new BmsClient({
    http,
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    ...options,
  });
  return { client, http, sleeps, advance: (ms) => { clock += ms; } };
}

const BYVENUE = {
  ShowDetails: [{
    Venues: { VenueCode: "PRHN", VenueName: "Prasads Multiplex: Hyderabad", VenueAdd: "Khairtabad", VenueLat: "17.4128", VenueLong: "78.4658", VenueCompName: "PRASADS", VenueLegends: ";WC;CAR;FOD;" },
    Event: [{
      EventTitle: "The Paradise",
      EventGroup: "EG00434659",
      ChildEvents: [{
        EventCode: "ET00436621", EventLanguage: "Telugu", EventDimension: "2D",
        ShowTimes: [
          { SessionId: "256713", ShowDateCode: "20260927", ShowDateTime: "202609271905", CutOffDateTime: "202609271850", AvailStatus: "2", ScreenName: "SCREEN 6",
            Categories: [{ PriceDesc: "EXECUTIVE", AreaCatCode: "0002", CurPrice: "390.00", AvailStatus: "2" }] },
          { SessionId: "999", ShowDateCode: "20260928", ShowDateTime: "202609281000", AvailStatus: "3", Categories: [] },
        ],
      }],
    }],
  }],
};

describe("robots.txt", () => {
  test("honours the * group, wildcards and longest match", () => {
    const allowed = parseRobots([
      "User-agent: Googlebot", "Disallow: /", "",
      "User-agent: *", "Disallow: /payment/", "Disallow: /*-test$", "Allow: /payment/public",
    ].join("\n"));
    expect(allowed("/api/v3/mobile/showtimes/byvenue?venueCode=X")).toBe(true);
    expect(allowed("/payment/checkout")).toBe(false);
    expect(allowed("/payment/public/info")).toBe(true);
    expect(allowed("/explore/movies-test")).toBe(false);
    expect(allowed("/explore/movies-test-2")).toBe(true);
  });

  test("a disallowed path is never requested", async () => {
    const { client, http } = clientWith([]);
    await expect(client._request("/payment/x")).rejects.toThrow("robots.txt disallows");
    expect(http.calls.map((call) => call.url)).toEqual(["https://in.bookmyshow.com/robots.txt"]);
  });

  test("a challenged robots.txt is treated as no rules and does not pause", async () => {
    const http = fakeHttp([
      ["/robots.txt", 403, "<html><title>Just a moment...</title></html>", { "content-type": "text/html" }],
      ["/api/v3/mobile/showtimes/byvenue", 200, BYVENUE],
    ]);
    const client = new BmsClient({ http, now: () => 1_000_000, sleep: async () => {} });
    const { venue } = await client.getVenueShowtimes("PRHN", "HYD", "20260927");
    expect(venue.code).toBe("PRHN");
    expect(client.isPaused()).toBe(false);
  });
});

describe("conversions", () => {
  test("IST show codes become District-style UTC", () => {
    expect(istToUtc("202609271905")).toBe("2026-09-27T13:35");
    expect(istToUtc("202609280100")).toBe("2026-09-27T19:30");
    expect(istToUtc("1905")).toBe("");
  });
});

describe("BmsClient", () => {
  test("stops at the daily request cap and counts usage", async () => {
    const { client, http } = clientWith([["/api/v3/mobile/showtimes/byvenue", 200, BYVENUE]], { dailyCap: 3 });
    await client.getVenueShowtimes("PRHN", "HYD", "20260927");
    await client.getVenueShowtimes("PRHN", "HYD", "20260927");
    expect(client.usage()).toEqual({ sentToday: 3, dailyCap: 3 });
    await expect(client.getVenueShowtimes("PRHN", "HYD", "20260927")).rejects.toBeInstanceOf(BmsBudgetError);
    expect(http.calls.length).toBe(3);
  });

  test("the daily cap resets at IST midnight", async () => {
    const { client, advance } = clientWith([["/api/v3/mobile/showtimes/byvenue", 200, BYVENUE]], { dailyCap: 2 });
    await client.getVenueShowtimes("PRHN", "HYD", "20260927");
    await expect(client.getVenueShowtimes("PRHN", "HYD", "20260927")).rejects.toBeInstanceOf(BmsBudgetError);
    advance(24 * 3600 * 1000);
    await expect(client.getVenueShowtimes("PRHN", "HYD", "20260927")).resolves.toBeTruthy();
  });

  test("spaces requests evenly, about 6 s apart by default", async () => {
    expect(MIN_INTERVAL_MS).toBe(6000);
    const { client, sleeps } = clientWith([["/api/v3/mobile/showtimes/byvenue", 200, BYVENUE]]);
    await client.getVenueShowtimes("PRHN", "HYD", "20260927");
    await client.getVenueShowtimes("PRHN", "HYD", "20260927");
    expect(sleeps.length).toBeGreaterThanOrEqual(2);
    for (const ms of sleeps) {
      expect(ms).toBeGreaterThanOrEqual(MIN_INTERVAL_MS);
      expect(ms).toBeLessThanOrEqual(MIN_INTERVAL_MS + JITTER_MS);
    }
  });

  test("a 429 doubles the spacing up to 4x, and a clean run of requests eases it back", async () => {
    let status = 429;
    const http = fakeHttp([["/robots.txt", 200, ""]]);
    const fetch = http.fetch;
    http.fetch = async (url, options) => {
      const response = await fetch(url, options);
      if (!url.includes("byvenue")) return response;
      const headers = { get: (name) => (name.toLowerCase() === "retry-after" && status === 429 ? "3600" : null) };
      return { ...response, status, headers, text: async () => (status === 200 ? JSON.stringify(BYVENUE) : "{}") };
    };
    let clock = 1_000_000;
    const sleeps = [];
    const client = new BmsClient({ http, now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; }, endpointLimit: Infinity });
    const scan = () => client.getVenueShowtimes("PRHN", "HYD", "20260927");
    const restedUntil = () => Math.max(...client._bannedUntil.values());

    expect(client.interval()).toBe(MIN_INTERVAL_MS);
    for (const expected of [2, 4, 4]) {
      await expect(scan()).rejects.toThrow(/rate limited/);
      expect(restedUntil() - clock).toBeCloseTo(3600 * 1000, 0);
      expect(client.interval()).toBe(MIN_INTERVAL_MS * expected);
      clock = restedUntil();
    }
    expect(MAX_SLOWDOWN).toBe(4);

    status = 200;
    sleeps.length = 0;
    await scan();
    await scan();
    expect(sleeps[sleeps.length - 1]).toBeGreaterThanOrEqual(MIN_INTERVAL_MS * 4);

    for (let i = 2; i < RECOVERY_REQUESTS; i++) await scan();
    expect(client.interval()).toBe(MIN_INTERVAL_MS * 2);
    for (let i = 0; i < RECOVERY_REQUESTS; i++) await scan();
    expect(client.interval()).toBe(MIN_INTERVAL_MS);
    for (let i = 0; i < RECOVERY_REQUESTS; i++) await scan();
    expect(client.interval()).toBe(MIN_INTERVAL_MS);
  });

  test("a 429 part way through recovery starts the clean run over", async () => {
    let status = 429;
    const http = fakeHttp([["/robots.txt", 200, ""]]);
    const fetch = http.fetch;
    http.fetch = async (url, options) => {
      const response = await fetch(url, options);
      return url.includes("byvenue") ? { ...response, status, text: async () => (status === 200 ? JSON.stringify(BYVENUE) : "{}") } : response;
    };
    let clock = 1_000_000;
    const client = new BmsClient({ http, now: () => clock, sleep: async (ms) => { clock += ms; }, endpointLimit: Infinity });
    const scan = () => client.getVenueShowtimes("PRHN", "HYD", "20260927");
    const restedUntil = () => Math.max(...client._bannedUntil.values());

    await expect(scan()).rejects.toThrow(/rate limited/);
    clock = restedUntil();
    status = 200;
    for (let i = 0; i < RECOVERY_REQUESTS - 1; i++) await scan();
    status = 429;
    await expect(scan()).rejects.toThrow(/rate limited/);
    clock = restedUntil();
    status = 200;
    for (let i = 0; i < RECOVERY_REQUESTS - 1; i++) await scan();
    expect(client.interval()).toBe(MIN_INTERVAL_MS * 4);
    await scan();
    expect(client.interval()).toBe(MIN_INTERVAL_MS * 2);
  });

  test("spacing can be set per client", async () => {
    const { client, sleeps } = clientWith([["/api/v3/mobile/showtimes/byvenue", 200, BYVENUE]], { minInterval: 5000 });
    await client.getVenueShowtimes("PRHN", "HYD", "20260927");
    expect(client.interval()).toBe(5000);
    for (const ms of sleeps) expect(ms).toBeLessThanOrEqual(5000 + JITTER_MS);
  });

  test("city movies use the client's own visitor id and JSON headers, without a page load", async () => {
    const { client, http } = clientWith([["/api/explore/v1/discover/movies-bengaluru", 200, { listings: [] }]]);
    await client.getCityMovies("bengaluru", "BANG");
    await client.getCityMovies("bengaluru", "BANG");
    const api = http.calls.filter((call) => call.url.includes("/api/explore/v1/discover/movies-bengaluru"));
    expect(http.calls.some((call) => call.url.endsWith("/explore/movies-bengaluru"))).toBe(false);
    expect(api[0].options.headers.Accept).toMatch(/application\/json/);
    expect(api[0].options.headers["x-bms-id"]).toMatch(/^1\.\d+\.\d+$/);
    expect(api[1].options.headers["x-bms-id"]).toBe(api[0].options.headers["x-bms-id"]);
  });

  test("a challenge page pauses all traffic instead of retrying", async () => {
    const { client, http } = clientWith([
      ["/api/v3/mobile/showtimes/byvenue", 403, "<html><title>Just a moment...</title></html>", { "content-type": "text/html" }],
    ]);
    await expect(client.getVenueShowtimes("PRHN", "HYD", "20260927")).rejects.toBeInstanceOf(BmsBlockedError);
    const sent = http.calls.length;
    await expect(client.getRegions()).rejects.toBeInstanceOf(BmsBlockedError);
    expect(http.calls.length).toBe(sent);
  });

  test("denials in a row pause for 2, 4, 8 ... up to 30 min, and a success resets it", async () => {
    let status = 403;
    const http = fakeHttp([["/robots.txt", 200, ""]]);
    const fetch = http.fetch;
    http.fetch = async (url, options) => {
      const response = await fetch(url, options);
      return url.includes("byvenue") ? { ...response, status, text: async () => (status === 200 ? JSON.stringify(BYVENUE) : "") } : response;
    };
    let clock = 1_000_000;
    const client = new BmsClient({ http, now: () => clock, sleep: async (ms) => { clock += ms; } });
    const scan = () => client.getVenueShowtimes("PRHN", "HYD", "20260927");
    const pauses = [];
    for (let i = 0; i < 6; i++) {
      const before = clock;
      await expect(scan()).rejects.toBeInstanceOf(BmsBlockedError);
      pauses.push(client._pausedUntil - before);
      clock = client._pausedUntil;
    }
    expect(pauses.map((ms) => Math.round(ms / 60000))).toEqual([2, 4, 8, 16, 30, 30]);
    status = 200;
    await scan();
    status = 403;
    const before = clock;
    await expect(scan()).rejects.toBeInstanceOf(BmsBlockedError);
    expect(Math.round((client._pausedUntil - before) / 60000)).toBe(2);
  });

  test("a challenged regions list fails that call without pausing scans", async () => {
    const { client } = clientWith([
      ["/api/explore/v1/discover/regions", 403, "<html><title>Just a moment...</title></html>", { "content-type": "text/html" }],
      ["/api/v3/mobile/showtimes/byvenue", 200, BYVENUE],
    ]);
    await expect(client.getRegions()).rejects.not.toBeInstanceOf(BmsBlockedError);
    expect(client.isPaused()).toBe(false);
    await expect(client.getVenueShowtimes("PRHN", "HYD", "20260927")).resolves.toMatchObject({ venue: { code: "PRHN" } });
  });

  test("a 429 rests only that endpoint, for as long as Retry-After says", async () => {
    const { client, http, advance } = clientWith([
      ["/api/explore/v1/discover/movies-hyderabad", 429, "{}", { "retry-after": "120" }],
      ["/api/v3/mobile/showtimes/byvenue", 200, BYVENUE],
    ]);
    await expect(client.getCityMovies("hyderabad", "HYD")).rejects.toBeInstanceOf(BmsRateLimitError);
    expect(client.isPaused()).toBe(false);
    expect(client.headroom("lists")).toBe(0);
    await expect(client.getVenueShowtimes("PRHN", "HYD", "20260927")).resolves.toMatchObject({ venue: { code: "PRHN" } });
    advance(60_000);
    await expect(client.getCityMovies("hyderabad", "HYD")).rejects.toThrow(/request limit/);
    expect(http.calls.filter((call) => call.url.includes("movies-hyderabad")).length).toBe(1);
    advance(60_000);
    expect(client.headroom("lists")).toBeGreaterThan(0);
  });

  test("a 429 on a request that may fail still surfaces as a rate limit to its caller", async () => {
    const { client } = clientWith([["/api/explore/v1/discover/regions", 429, "{}", { "retry-after": "120" }]]);
    await expect(client.getRegions()).rejects.toBeInstanceOf(BmsRateLimitError);
    await expect(client.getRegions()).rejects.toThrow(/rate limited/);
  });

  test("a Retry-After of zero, below zero or not in seconds rests the endpoint for the full hour", async () => {
    for (const retryAfter of ["0", "-5", "Wed, 09 Dec 2026 10:00:00 GMT"]) {
      const { client, advance } = clientWith([["/api/v3/mobile/showtimes/byvenue", 429, "{}", { "retry-after": retryAfter }]]);
      await expect(client.getVenueShowtimes("PRHN", "HYD", "20260927")).rejects.toBeInstanceOf(BmsRateLimitError);
      advance(59 * 60_000);
      expect(client.headroom("venue")).toBe(0);
    }
  });

  test("a 429 on a request that may fail, like robots.txt, rests that endpoint without slowing or stopping the rest", async () => {
    const { client, http } = clientWith([
      ["/robots.txt", 429, "{}"],
      ["/api/v3/mobile/showtimes/byvenue", 200, BYVENUE],
    ]);
    await expect(client.getVenueShowtimes("PRHN", "HYD", "20260927")).resolves.toMatchObject({ venue: { code: "PRHN" } });
    await expect(client.getVenueShowtimes("PRHN", "HYD", "20260927")).resolves.toMatchObject({ venue: { code: "PRHN" } });
    expect(client.interval()).toBe(MIN_INTERVAL_MS);
    expect(client.isPaused()).toBe(false);
    expect(http.calls.filter((call) => call.url.endsWith("/robots.txt"))).toHaveLength(1);
  });

  test("a request that never answers fails after 30 s instead of holding up the scan", async () => {
    jest.useFakeTimers();
    try {
      const http = { calls: [], fetch: (url) => (url.endsWith("/robots.txt") ? Promise.resolve({ status: 200, headers: { get: () => null }, text: async () => "" }) : new Promise(() => {})) };
      const client = new BmsClient({ http, sleep: async () => {}, now: () => 1_000_000 });
      const pending = client.getVenueShowtimes("PRHN", "HYD", "20260927");
      const settled = expect(pending).rejects.toThrow(/did not answer .*byvenue within 30 s/);
      await jest.advanceTimersByTimeAsync(30_000);
      await settled;
    } finally {
      jest.useRealTimers();
    }
  });

  test("a 429 without Retry-After rests the endpoint for an hour, as Cloudflare does", async () => {
    const { client, advance } = clientWith([["/api/v3/mobile/showtimes/byvenue", 429, "{}"]]);
    await expect(client.getVenueShowtimes("PRHN", "HYD", "20260927")).rejects.toBeInstanceOf(BmsRateLimitError);
    advance(59 * 60_000);
    expect(client.headroom("venue")).toBe(0);
    advance(2 * 60_000);
    expect(client.headroom("venue")).toBe(ENDPOINT_LIMIT);
  });

  test("each endpoint gets at most its limit of requests in any 10 min, without touching the others", async () => {
    expect(ENDPOINT_LIMIT).toBe(40);
    const { client, http, advance } = clientWith([
      ["/api/v3/mobile/showtimes/byvenue", 200, BYVENUE],
      ["/api/movies-data/v4/showtimes-by-event/primary-dynamic", 200, fixture("by-event-telugu-variant")],
    ], { minInterval: 1000 });
    for (let i = 0; i < ENDPOINT_LIMIT; i++) await client.getVenueShowtimes("PRHN", "HYD", "20260927");
    expect(client.headroom("venue")).toBe(0);
    await expect(client.getVenueShowtimes("PRHN", "HYD", "20260927")).rejects.toBeInstanceOf(BmsRateLimitError);
    expect(http.calls.filter((call) => call.url.includes("byvenue"))).toHaveLength(ENDPOINT_LIMIT);
    expect(client.headroom("byMovie")).toBe(ENDPOINT_LIMIT);
    await expect(client.getEventShowtimes("ET00526371", "HYD", "20261218")).resolves.toBeTruthy();
    advance(ENDPOINT_WINDOW_MS);
    expect(client.headroom("venue")).toBeGreaterThan(0);
    await expect(client.getVenueShowtimes("PRHN", "HYD", "20260927")).resolves.toBeTruthy();
  });

  test("by-venue parsing keeps only shows on the requested date", async () => {
    const { client } = clientWith([["/api/v3/mobile/showtimes/byvenue", 200, BYVENUE]]);
    const { venue, events } = await client.getVenueShowtimes("PRHN", "HYD", "20260927");
    expect(venue).toMatchObject({ code: "PRHN", latitude: 17.4128, longitude: 78.4658, chain: "PRASADS", amenities: ["WC", "CAR", "FOD"] });
    expect(events[0].variants[0].shows.map((show) => show.SessionId)).toEqual(["256713"]);
  });

  test("sessions come out in District's shape", async () => {
    const { client } = clientWith([["/api/v3/mobile/showtimes/byvenue", 200, BYVENUE]]);
    const { events } = await client.getVenueShowtimes("PRHN", "HYD", "20260927");
    const [session] = toDistrictSessions(events[0], { cinemaId: -1202027, bookingUrl: "https://bms/x" });
    expect(session).toMatchObject({
      source: "bookmyshow", sessionId: "256713", cinemaId: -1202027, movieCode: "ET00436621",
      showTime: "2026-09-27T13:35", closeTime: "2026-09-27T13:20", screen: "SCREEN 6",
      screenFormat: "2D", language: "Telugu", statusColor: "Y", available: null, bookingUrl: "https://bms/x",
    });
    expect(session.areas).toEqual([{ label: "EXECUTIVE", code: "0002", available: null, total: null, price: 390, statusColor: "Y" }]);
  });
});

describe("showtimes by movie (real BookMyShow responses)", () => {
  test("an open date lists every theatre with a show that day and the date strip", () => {
    const parsed = parseEventShowtimes(fixture("by-event-single-variant-open"), "20261202");
    expect(parsed.noShows).toBe(false);
    expect(parsed.date).toBe("20261202");
    expect(parsed.title).toBe("You Can See Everything");
    expect(parsed.venues).toEqual(expect.arrayContaining(["PVUM", "PIIC", "AMBH"]));
    expect(parsed.venues).toHaveLength(11);
    expect(parsed.dates.map((day) => `${day.code.slice(6)}${day.open ? "o" : "x"}`)).toEqual(["02o", "03o", "04x", "05x", "06x", "07x", "08x"]);
    expect(parsed.variants).toEqual([]);
  });

  test("a date before the first show comes back as the earliest open date, with every open variant", () => {
    const parsed = parseEventShowtimes(fixture("by-event-multi-variant-substituted-date"), "20261202");
    expect(parsed.requestedDate).toBe("20261202");
    expect(parsed.date).toBe("20261217");
    expect(parsed.venues.sort()).toEqual(["AACN", "APNS", "PRHN"]);
    expect(parsed.dates.filter((day) => day.open).map((day) => day.code)).toEqual(["20261217", "20261218", "20261219", "20261220"]);
    expect(parsed.variants.map((variant) => variant.eventCode).sort()).toEqual(
      ["ET00439706", "ET00526287", "ET00526306", "ET00526320", "ET00526323", "ET00526371", "ET00526396"]
    );
    expect(parsed.variants.find((variant) => variant.eventCode === "ET00526371")).toMatchObject({ language: "Telugu" });
  });

  test("each language variant has its own theatres", () => {
    const parsed = parseEventShowtimes(fixture("by-event-telugu-variant"), "20261218");
    expect(parsed.date).toBe("20261218");
    expect(parsed.venues.sort()).toEqual(["ALUC", "CVMU"]);
  });

  test("no shows in the region is a definite answer", () => {
    expect(parseEventShowtimes(fixture("by-event-no-shows"), "20261203")).toMatchObject({ noShows: true, venues: [], dates: [] });
  });

  test("a strip of only disabled dates and no theatres is no shows", () => {
    const parsed = parseEventShowtimes(fixture("by-event-all-dates-disabled"), "20261218");
    expect(parsed).toMatchObject({ noShows: true, venues: [] });
    expect(parsed.dates.length).toBeGreaterThan(0);
    expect(parsed.dates.every((day) => !day.open)).toBe(true);
  });

  test("anything unrecognisable is null, never 'no shows'", () => {
    expect(parseEventShowtimes(null)).toBeNull();
    expect(parseEventShowtimes({})).toBeNull();
    expect(parseEventShowtimes({ data: {} })).toBeNull();
    expect(parseEventShowtimes({ data: { showtimeWidgets: [] } })).toBeNull();
    expect(parseEventShowtimes({ data: {}, metadata: { error: { errorCode: "x", message: "Something went wrong" } } })).toBeNull();
    expect(parseEventShowtimes({ data: { showtimeWidgets: "x" } })).toBeNull();
  });

  test("an open date with no theatres in the answer is null, so theatres are never skipped on a changed layout", () => {
    const strip = [{ type: "vertical-text-list", id: "20261205", styleId: "date-selected" }];
    expect(parseEventShowtimes({ data: { topStickyWidgets: strip, showtimeWidgets: [{ type: "renamed-card", additionalData: { venueCode: "AAA" } }] } })).toBeNull();
    expect(parseEventShowtimes({ data: { topStickyWidgets: [{ type: "vertical-text-list", id: "20261205", styleId: "date-default" }], showtimeWidgets: [] } })).toBeNull();
  });

  test("shows on other dates are not counted for the returned date", () => {
    const payload = {
      data: {
        topStickyWidgets: [{ type: "vertical-text-list", id: "20261205", styleId: "date-selected" }],
        showtimeWidgets: [
          { type: "venue-card", additionalData: { venueCode: "AAA" }, showtimes: [{ additionalData: { showDateCode: "20261205" } }] },
          { type: "venue-card", additionalData: { venueCode: "BBB" }, showtimes: [{ additionalData: { showDateCode: "20261206" } }] },
          { type: "venue-card", additionalData: { venueCode: "CCC" }, showtimes: [] },
        ],
      },
    };
    expect(parseEventShowtimes(payload, "20261205").venues).toEqual(["AAA"]);
  });

  test("getEventShowtimes asks the by-movie endpoint for the region and date", async () => {
    const { client, http } = clientWith([["/api/movies-data/v4/showtimes-by-event/primary-dynamic", 200, fixture("by-event-telugu-variant")]]);
    const parsed = await client.getEventShowtimes("ET00526371", "HYD", "20261218");
    const call = http.calls.find((entry) => entry.url.includes("showtimes-by-event"));
    expect(call.url).toContain("eventCode=ET00526371");
    expect(call.url).toContain("regionCode=HYD");
    expect(call.url).toContain("dateCode=20261218");
    expect(call.options.headers["x-region-code"]).toBe("HYD");
    expect(parsed.venues.sort()).toEqual(["ALUC", "CVMU"]);
  });

  test("city movie lists carry titles, and the upcoming list has its own path", async () => {
    const { client, http } = clientWith([
      ["/api/explore/v1/discover/movies-hyderabad", 200, fixture("city-movies")],
      ["/api/explore/v1/discover/upcoming-movies-hyderabad", 200, fixture("city-movies")],
    ]);
    const movies = await client.getCityMovies("hyderabad", "HYD");
    expect(movies.find((movie) => movie.eventCode === "ET00526232")).toEqual({ eventCode: "ET00526232", eventGroupCode: "EG00524004", slug: "you-can-see-everything", title: "You Can See Everything" });
    expect(movies.every((movie) => movie.title)).toBe(true);
    expect(movies).toHaveLength(4);
    await client.getCityMovies("hyderabad", "HYD", { upcoming: true });
    expect(http.calls.some((entry) => entry.url.includes("/discover/upcoming-movies-hyderabad?"))).toBe(true);
  });

  test("cards with plain-text labels or no title never break the list or erase a known title", async () => {
    const listings = [{
      cards: [
        { id: "EG1", ctaUrl: "https://in.bookmyshow.com/movies/hyderabad/big-film/ET0001", text: [{ styleId: "card-title-01", components: [{ text: "Big Film" }] }] },
        { id: "EG1", ctaUrl: "https://in.bookmyshow.com/movies/hyderabad/big-film/ET0001", text: "Book now" },
        { ctaUrl: "https://in.bookmyshow.com/movies/hyderabad/new-film/ET0002", text: "Coming soon", image: { altText: "New Film" } },
      ],
    }];
    const { client } = clientWith([["/api/explore/v1/discover/movies-hyderabad", 200, { listings }]]);
    const movies = await client.getCityMovies("hyderabad", "HYD");
    expect(movies.sort((a, b) => a.eventCode.localeCompare(b.eventCode))).toEqual([
      { eventCode: "ET0001", eventGroupCode: "EG1", slug: "big-film", title: "Big Film" },
      { eventCode: "ET0002", eventGroupCode: null, slug: "new-film", title: "New Film" },
    ]);
  });

  test("pending counts requests waiting in the queue", async () => {
    const { client } = clientWith([["/api/v3/mobile/showtimes/byvenue", 200, BYVENUE]]);
    expect(client.pending()).toBe(0);
    const first = client.getVenueShowtimes("PRHN", "HYD", "20260927");
    const second = client.getVenueShowtimes("PRHN", "HYD", "20260928");
    expect(client.pending()).toBe(2);
    await Promise.all([first, second]);
    expect(client.pending()).toBe(0);
  });
});

describe("shows in a by-movie answer", () => {
  test("each listed theatre keeps its shows for the selected date", () => {
    const parsed = parseEventShowtimes(fixture("by-event-single-variant-open"), "20261202");
    expect(Object.keys(parsed.shows).sort()).toEqual([...parsed.venues].sort());
    expect(parsed.shows.AMBH[0]).toEqual({
      SessionId: "123407", ShowDateCode: "20261202", ShowDateTime: "202612021335", CutOffDateTime: "202612021420",
      AvailStatus: "1", ScreenName: "",
      Categories: [{ PriceDesc: "PLATINUM", AreaCatCode: "0000000001", CurPrice: "350.00", AvailStatus: "1" }],
    });
    expect(Object.values(parsed.shows).flat().every((show) => show.ShowDateCode === parsed.date)).toBe(true);
  });

  test("no shows has no theatres' shows", () => {
    expect(parseEventShowtimes(fixture("by-event-no-shows"), "20261203").shows).toEqual({});
    expect(parseEventShowtimes(fixture("by-event-all-dates-disabled"), "20261218").shows).toEqual({});
  });

  test("sessions built from a by-movie answer equal the theatre's own sessions, except the screen name", async () => {
    const parsed = parseEventShowtimes(fixture("by-event-paired"), "20261204");
    const { client } = clientWith([["/api/v3/mobile/showtimes/byvenue", 200, fixture("by-venue-paired")]]);
    const { events } = await client.getVenueShowtimes("PRHN", "HYD", "20261204");
    const variant = events[0].variants.find((entry) => entry.child.EventCode === "ET00524518");
    const options = { cinemaId: 7, bookingUrl: "https://example.test" };

    const fromTheatre = toDistrictSessions({ variants: [variant] }, options);
    const fromMovie = toDistrictSessions({ variants: [{ child: variant.child, shows: parsed.shows.PRHN }] }, options);

    expect(fromTheatre.length).toBeGreaterThan(0);
    expect(fromMovie.map(({ screen, ...rest }) => rest)).toEqual(fromTheatre.map(({ screen, ...rest }) => rest));
    expect(fromMovie.every((session) => session.screen === "")).toBe(true);
  });
});

describe("shows in a by-movie answer that cannot be trusted", () => {
  const answerWith = (showtimes, extraCards = []) => ({
    data: {
      topStickyWidgets: [{ type: "vertical-text-list", id: "20261205", styleId: "date-selected" }],
      showtimeWidgets: [
        { type: "venue-card", additionalData: { venueCode: "PRHN" }, showtimes },
        ...extraCards,
      ],
      header: { title: { text: "The Paradise" } },
    },
  });
  const show = (overrides = {}) => ({
    additionalData: {
      sessionId: "1", showDateCode: "20261205", showDateTime: "202612051900", cutOffDateTime: "202612051845", availStatus: "3",
      categories: [{ priceDesc: "GOLD", areaCatCode: "1", curPrice: "250.00", availStatus: "3" }],
      ...overrides,
    },
  });

  test("a readable answer keeps the shows", () => {
    expect(parseEventShowtimes(answerWith([show()]), "20261205").shows.PRHN).toHaveLength(1);
  });

  test.each([
    ["no show time", { showDateTime: undefined }],
    ["a show time in another format", { showDateTime: "2026-12-05T19:00" }],
    ["no seat categories", { categories: [] }],
    ["a category without a price", { categories: [{ priceDesc: "GOLD", areaCatCode: "1", availStatus: "3" }] }],
    ["no session id", { sessionId: undefined }],
  ])("a show with %s makes only its theatre's shows unusable, while every theatre is still listed", (label, overrides) => {
    const other = { type: "venue-card", additionalData: { venueCode: "AAAA" }, showtimes: [show({ sessionId: "3" })] };
    const parsed = parseEventShowtimes(answerWith([show(), show({ sessionId: "2", ...overrides })], [other]), "20261205");
    expect(parsed.venues.sort()).toEqual(["AAAA", "PRHN"]);
    expect(parsed.unreadable).toEqual(["PRHN"]);
    expect(Object.keys(parsed.shows)).toEqual(["AAAA"]);
    expect(parsed.shows.AAAA).toHaveLength(1);
  });

  test("a real answer with one theatre missing seat categories keeps every other theatre's shows", () => {
    const payload = fixture("by-event-paired");
    const parsed = parseEventShowtimes(payload, "20261204");
    const broken = JSON.parse(JSON.stringify(payload));
    const venueCards = [];
    (function find(node) {
      if (Array.isArray(node)) return node.forEach(find);
      if (node && typeof node === "object") {
        if (node.type === "venue-card") venueCards.push(node);
        Object.values(node).forEach(find);
      }
    })(broken.data.showtimeWidgets);
    venueCards[0].showtimes[0].additionalData.categories = [];
    const reparsed = parseEventShowtimes(broken, "20261204");
    expect(reparsed.venues.sort()).toEqual([...parsed.venues].sort());
    expect(reparsed.unreadable).toEqual([String(venueCards[0].additionalData.venueCode)]);
    expect(reparsed.shows[venueCards[0].additionalData.venueCode]).toBeUndefined();
  });

  test("a theatre listed twice keeps each show once", () => {
    const parsed = parseEventShowtimes(answerWith([show()], [{ type: "venue-card", additionalData: { venueCode: "PRHN" }, showtimes: [show()] }]), "20261205");
    expect(parsed.shows.PRHN).toHaveLength(1);
  });

  test("every real by-movie answer we keep is readable", () => {
    for (const [name, date] of [["by-event-single-variant-open", "20261202"], ["by-event-multi-variant-substituted-date", "20261217"], ["by-event-telugu-variant", "20261218"], ["by-event-paired", "20261204"]]) {
      const parsed = parseEventShowtimes(fixture(name), date);
      expect(parsed.shows).not.toBeNull();
      expect(Object.keys(parsed.shows).sort()).toEqual([...parsed.venues].sort());
    }
  });
});

describe("showtimes for several movie codes at once (real BookMyShow responses)", () => {
  test("splits theatres by code and learns the format list once", () => {
    const parsed = parseEventsShowtimes(fixture("by-events-mixed-movies"), ["ET00491771", "ET00526390", "ET00472260"], "20261218");
    expect(parsed.get("ET00491771")).toMatchObject({ noShows: false, date: "20261218", title: "Dune: Part Three" });
    expect(parsed.get("ET00491771").venues.sort()).toEqual(["ACAS", "PRHN"]);
    expect(parsed.get("ET00526390").venues.sort()).toEqual(["AMBH", "PRHN"]);
    expect(parsed.get("ET00472260")).toMatchObject({ noShows: false, date: "20261218", venues: [] });
    expect(parsed.get("ET00491771").variants).toHaveLength(4);
    expect(parsed.get("ET00526390")).toMatchObject({ title: "Dune: Part Three", variants: parsed.get("ET00491771").variants });
  });

  test("the movie's title and formats go only to codes BookMyShow lists among that movie's formats", () => {
    const mixed = parseEventsShowtimes(fixture("by-events-mixed-movies"), ["ET00472260", "ET00491771", "ET00526390"], "20261218");
    expect(mixed.get("ET00472260")).toMatchObject({ title: null, variants: [] });
    expect(mixed.get("ET00491771").title).toBe("Dune: Part Three");
  });

  test("marks every theatre as present only, since prices are not included", () => {
    const parsed = parseEventsShowtimes(fixture("by-events-mixed-movies"), ["ET00491771", "ET00526390", "ET00472260"], "20261218");
    expect(parsed.get("ET00491771").shows).toEqual({});
    expect(parsed.get("ET00491771").unreadable.sort()).toEqual(["ACAS", "PRHN"]);
  });

  test("reports the date BookMyShow served when the asked one is not open", () => {
    const parsed = parseEventsShowtimes(fixture("by-events-substituted-date"), ["ET00491771", "ET00526390"], "20261230");
    expect(parsed.get("ET00491771")).toMatchObject({ date: "20261216", requestedDate: "20261230" });
    expect(parsed.get("ET00491771").dates.find((day) => day.code === "20261230")).toBeUndefined();
  });

  test("keeps the date strip shared by all codes", () => {
    const parsed = parseEventsShowtimes(fixture("by-events-one-variant-open"), ["ET00439706", "ET00508621"], "20261218");
    expect(parsed.get("ET00508621")).toMatchObject({ date: "20261217", venues: ["CPOV"] });
    expect(parsed.get("ET00439706")).toMatchObject({ date: "20261217", venues: [] });
    expect(parsed.get("ET00439706").dates.find((day) => day.code === "20261218")).toEqual({ code: "20261218", open: false });
  });

  test("answers no shows for every code", () => {
    const parsed = parseEventsShowtimes(fixture("by-events-no-shows"), ["ET00439706", "ET00508621"], "20261218");
    expect([...parsed.values()].every((entry) => entry.noShows)).toBe(true);
  });

  test("refuses an answer it cannot attribute", () => {
    const payload = JSON.parse(JSON.stringify(fixture("by-events-mixed-movies")));
    expect(parseEventsShowtimes(payload, ["ET00491771"], "20261218")).toBeNull();
    expect(parseEventsShowtimes({ data: {} }, ["ET00491771"], "20261218")).toBeNull();
  });

  test("getEventsShowtimes joins the codes with a pipe", async () => {
    const { client, http } = clientWith([["/api/movies-data/v5/showtimes-by-event/primary-dynamic", 200, fixture("by-events-mixed-movies")]]);
    const parsed = await client.getEventsShowtimes(["ET00491771", "ET00526390", "ET00472260"], "HYD", "20261218");
    const call = http.calls.find((entry) => entry.url.includes("/v5/"));
    expect(call.url).toContain("etCodes=ET00491771%7CET00526390%7CET00472260");
    expect(call.url).toContain("regionCode=HYD");
    expect(call.options.headers["x-region-code"]).toBe("HYD");
    expect(parsed.get("ET00526390").venues.sort()).toEqual(["AMBH", "PRHN"]);
  });
});

describe("seat layout (real BookMyShow responses)", () => {
  test("converts to District's seat map shape, one entry per seat class, keeping rows in order", async () => {
    const { client } = clientWith([[SEAT_LAYOUT, 200, fixture("seat-layout-single-screen")]]);
    const areas = toDistrictSeatLayout(await client.getSeatLayout("BRKH", "12820"));
    expect(areas.map((area) => [area.areaName, area.availableCount, area.totalCount])).toEqual([
      ["BOX", 0, 13], ["MAHARAJA CIRCLE", 398, 488], ["DRESS CIRCLE", 153, 190], ["FIRST CLASS", 160, 170],
    ]);
    for (const area of areas) {
      const seats = Object.values(area.rows).flat();
      expect(seats).toHaveLength(area.totalCount);
      expect(seats.filter((seat) => seat.status === "0")).toHaveLength(area.availableCount);
    }
  });

  test("a sold out show has no seat map", () => {
    expect(toDistrictSeatLayout({ soldOut: true, areas: [], rows: [] })).toEqual([]);
  });

  test("two rows sharing a label in one class stay separate rows", () => {
    const areas = toDistrictSeatLayout({
      areas: [{ code: "1", name: "GOLD" }],
      rows: [{ label: "A", seats: [{ number: "1", area: "1", status: "available" }] }, { label: "A", seats: [{ number: "2", area: "1", status: "sold" }] }],
    });
    expect(Object.keys(areas[0].rows)).toHaveLength(2);
    expect(areas[0]).toMatchObject({ availableCount: 1, totalCount: 2 });
  });

  const SEAT_LAYOUT = "https://services-in.bookmyshow.com/doTrans.aspx";
  const seatCount = (layout) => layout.rows.reduce((count, row) => count + row.seats.length, 0);

  test("asks for one show's layout and counts every seat in each area", async () => {
    const { client, http } = clientWith([[SEAT_LAYOUT, 200, fixture("seat-layout-single-screen")]]);
    const layout = await client.getSeatLayout("BRKH", "12820");

    const call = http.calls.find((entry) => entry.url === SEAT_LAYOUT);
    expect(call.options.method).toBe("POST");
    expect(call.options.body.get("strCommand")).toBe("GETSEATLAYOUT");
    expect(call.options.body.get("strVenueCode")).toBe("BRKH");
    expect(call.options.body.get("strParam1")).toBe("12820");
    expect(http.calls.map((entry) => entry.url)).not.toContain("https://services-in.bookmyshow.com/robots.txt");

    expect(layout.soldOut).toBe(false);
    expect(layout.areas).toEqual([
      { code: "0000000002", name: "BOX", available: 0, total: 13 },
      { code: "0000000003", name: "MAHARAJA CIRCLE", available: 398, total: 488 },
      { code: "0000000004", name: "DRESS CIRCLE", available: 153, total: 190 },
      { code: "0000000005", name: "FIRST CLASS", available: 160, total: 170 },
    ]);
    expect(seatCount(layout)).toBe(861);
    expect(layout.rows[0].label).toBe("A");
    expect(layout.rows[0].seats[0]).toEqual({ number: "1", area: "0000000002", status: "sold" });
  });

  test("wheelchair and companion seats can be booked, and seats without a printed number keep their own", async () => {
    const { client } = clientWith([[SEAT_LAYOUT, 200, fixture("seat-layout-companion-seats")]]);
    const layout = await client.getSeatLayout("IGMH", "90119");
    expect(layout.areas).toEqual([
      { code: "RY", name: "RY", available: 2, total: 12 },
      { code: "EX", name: "EX", available: 48, total: 180 },
    ]);
    expect(seatCount(layout)).toBe(192);
    const rowA = layout.rows.find((row) => row.label === "A").seats;
    expect(rowA.slice(-2)).toEqual([
      { number: "11", area: "RY", status: "available" },
      { number: "12", area: "RY", status: "available" },
    ]);
    expect(layout.rows.every((row) => row.label && row.seats.length > 0)).toBe(true);
  });

  test("a sold-out show is an answer, not an error", async () => {
    const { client } = clientWith([[SEAT_LAYOUT, 200, fixture("seat-layout-sold-out")]]);
    await expect(client.getSeatLayout("APNS", "6330")).resolves.toEqual({ soldOut: true, areas: [], rows: [] });
  });

  test("a refused layout fails with BookMyShow's reason", async () => {
    const { client } = clientWith([[SEAT_LAYOUT, 200, fixture("seat-layout-bad-session")]]);
    await expect(client.getSeatLayout("PVFS", "0")).rejects.toThrow("(#-1033)");
  });

  test("a challenge or 429 on the layout host fails that seat map without pausing or slowing scans", async () => {
    for (const [status, body, headers] of [[403, "<html><title>Just a moment...</title></html>", { "content-type": "text/html" }], [429, "{}", {}]]) {
      const { client } = clientWith([[SEAT_LAYOUT, status, body, headers]]);
      await expect(client.getSeatLayout("BRKH", "12820")).rejects.toThrow(`BookMyShow HTTP ${status} for seat layout`);
      expect(client.isPaused()).toBe(false);
      expect(client.interval()).toBe(MIN_INTERVAL_MS);
    }
  });

  test("gangways, spacer rows and unknown seat codes are handled", () => {
    const layout = parseSeatLayout("GOLD:A:0001:1:N:0||1:A:A000:A101+01:A0+0:A202+02:A903+03:A504|2::A000:A000|3:B:A110+10");
    expect(layout.areas).toEqual([{ code: "0001", name: "GOLD", available: 2, total: 5 }]);
    expect(layout.rows).toEqual([
      { label: "A", seats: [
        { number: "01", area: "0001", status: "available" },
        { number: "02", area: "0001", status: "sold" },
        { number: "03", area: "0001", status: "blocked" },
        { number: "4", area: "0001", status: "unavailable" },
      ] },
      { label: "B", seats: [{ number: "10", area: "0001", status: "available" }] },
    ]);
  });

  test("rows named with numbers keep BookMyShow's order in the seat map", () => {
    const rows = ["12", "11", "A", "2"].map((label) => ({ label, seats: [{ number: "1", area: "1", status: "available" }] }));
    const [area] = toDistrictSeatLayout({ areas: [{ code: "1", name: "GOLD" }], rows });
    expect(Object.values(area.rows).map((seats) => seats[0].row)).toEqual(["12", "11", "A", "2"]);
  });

  test("decrypts the layout BookMyShow sends", () => {
    expect(decryptSeatLayout(fixture("seat-layout-companion-seats").BookMyShow.strData)).toMatch(/^RY:A:RY:1:N:0\|EX:B:EX:2:N:0\|\|A:A:A000:A201/);
  });
});
