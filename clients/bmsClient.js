const crypto = require("crypto");
const logger = require("../utils/logger");

const BASE_URL = "https://in.bookmyshow.com";
const SERVICES_URL = "https://services-in.bookmyshow.com";
const SEAT_LAYOUT_KEY = "kYp3s6v9y$B&E)H+MbQeThWmZq4t7w!z";
const TAG = "bmsClient";

const envInt = (name, fallback) => {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const MIN_INTERVAL_MS = envInt("BMS_MIN_INTERVAL_MS", 6000);
const JITTER_MS = 1000;
const MAX_SLOWDOWN = 4;
const RECOVERY_REQUESTS = 60;
const TIMEOUT_MS = 20000;
const REQUEST_DEADLINE_MS = 30000;
const BLOCK_COOLDOWN_MIN_MS = 2 * 60 * 1000;
const BLOCK_COOLDOWN_MAX_MS = 30 * 60 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000;
const REGIONS_TTL_MS = 24 * 60 * 60 * 1000;
const ROBOTS_TTL_MS = 24 * 60 * 60 * 1000;
const DAILY_REQUEST_CAP = envInt("BMS_DAILY_REQUEST_CAP", 15000);
// Cloudflare bans an endpoint for an hour once it sees about 50 requests to it within 10 min.
const ENDPOINT_LIMIT = envInt("BMS_ENDPOINT_LIMIT", 40);
const ENDPOINT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_BAN_MS = 60 * 60 * 1000;
const PROXY_URL = process.env.BMS_PROXY_URL || undefined;

const CHALLENGE_MARKERS = [
  "just a moment", "cf-chl-", "cf-turnstile", "challenges.cloudflare.com",
  "sorry, you have been blocked", "verify you are human", "<title>access denied",
];

const STATUS_COLOR = { 3: "G", 2: "Y", 1: "R", 0: "R" };
const SEAT_STATUS = { 1: "available", 2: "sold", 4: "available", 7: "available", 8: "available", 9: "blocked" };

class BmsBlockedError extends Error {}
class BmsBudgetError extends BmsBlockedError {}
class BmsRateLimitError extends Error {}

const ENDPOINTS = {
  venue: `${BASE_URL}/api/v3/mobile/showtimes/byvenue`,
  byMovie: `${BASE_URL}/api/movies-data/v4/showtimes-by-event/primary-dynamic`,
  byMovies: `${BASE_URL}/api/movies-data/v5/showtimes-by-event/primary-dynamic`,
  lists: `${BASE_URL}/api/explore/v1/discover`,
};

function withDeadline(promise, ms, message) {
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function endpointOf(origin, path) {
  return (origin + path.split("?")[0]).replace(/\/api\/explore\/v1\/discover\/.*$/, "/api/explore/v1/discover");
}

function istDay(ms) {
  return new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

function* walk(value) {
  const pending = [value];
  while (pending.length) {
    const current = pending.pop();
    if (Array.isArray(current)) pending.push(...current);
    else if (current && typeof current === "object") {
      yield current;
      pending.push(...Object.values(current));
    }
  }
}

function coordinate(value) {
  const number = Number(value);
  return Number.isFinite(number) && number !== 0 && Math.abs(number) <= 180 ? number : null;
}

function istToUtc(code) {
  if (!/^\d{12}$/.test(String(code || ""))) return "";
  const c = String(code);
  const utc = new Date(`${c.slice(0, 4)}-${c.slice(4, 6)}-${c.slice(6, 8)}T${c.slice(8, 10)}:${c.slice(10, 12)}:00+05:30`);
  return utc.toISOString().slice(0, 16);
}

function price(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function parseRobots(text) {
  const rules = [];
  let applies = false;
  let inAgents = false;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const match = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!match) continue;
    const field = match[1].toLowerCase();
    const value = match[2].trim();
    if (field === "user-agent") {
      if (!inAgents) applies = false;
      inAgents = true;
      if (value === "*") applies = true;
      continue;
    }
    inAgents = false;
    if (applies && (field === "allow" || field === "disallow") && value) {
      const pattern = value.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$");
      rules.push({ allow: field === "allow", length: value.length, regex: new RegExp(`^${pattern}`) });
    }
  }
  return (path) => {
    let best = null;
    for (const rule of rules) {
      if (!rule.regex.test(path)) continue;
      if (!best || rule.length > best.length || (rule.length === best.length && rule.allow)) best = rule;
    }
    return !best || best.allow;
  };
}

class BmsClient {
  constructor({
    http = null,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = () => Date.now(),
    dailyCap = DAILY_REQUEST_CAP,
    minInterval = MIN_INTERVAL_MS,
    endpointLimit = ENDPOINT_LIMIT,
  } = {}) {
    this._http = http;
    this._dailyCap = dailyCap;
    this._minInterval = minInterval;
    this._endpointLimit = endpointLimit;
    this._sentTo = new Map();
    this._bannedUntil = new Map();
    this._slowdown = 1;
    this._cleanStreak = 0;
    this._day = null;
    this._sentToday = 0;
    this._sleep = sleep;
    this._now = now;
    this._queue = Promise.resolve();
    this._pending = 0;
    this._lastRequestAt = 0;
    this._pausedUntil = 0;
    this._denials = 0;
    this._robots = null;
    this._regions = null;
  }

  _client() {
    if (!this._http) {
      const { Impit } = require("impit");
      this._http = new Impit({ browser: "chrome", timeout: TIMEOUT_MS, proxyUrl: PROXY_URL });
    }
    return this._http;
  }

  _request(path, options = {}) {
    this._pending++;
    const task = this._queue.then(() => this._send(path, options)).finally(() => this._pending--);
    this._queue = task.catch(() => {});
    return task;
  }

  pending() {
    return this._pending;
  }

  async _send(path, { headers = {}, robots = true, page = false, optional = false, origin = BASE_URL, method = "GET", form } = {}) {
    if (this._now() < this._pausedUntil) {
      throw new BmsBlockedError(`BookMyShow paused until ${new Date(this._pausedUntil).toISOString()}`);
    }
    if (robots) await this._checkRobots(path);
    const endpoint = endpointOf(origin, path);
    if (this._room(endpoint) <= 0) {
      throw new BmsRateLimitError(`BookMyShow rate limited the client: ${endpoint.replace(/^https:\/\/[^/]+/, "")} is resting or at its request limit`);
    }
    this._spend();

    const wait = this._lastRequestAt + this.interval() + Math.random() * JITTER_MS - this._now();
    if (wait > 0) await this._sleep(wait);
    this._lastRequestAt = this._now();
    if (!this._sentTo.has(endpoint)) this._sentTo.set(endpoint, []);
    this._sentTo.get(endpoint).push(this._lastRequestAt);

    const requestHeaders = page
      ? headers
      : { Accept: "application/json, text/plain, */*", "Accept-Language": "en-IN,en;q=0.9", ...headers };
    const { response, body } = await withDeadline(
      (async () => {
        const fetched = await this._client().fetch(origin + path, { method, body: form, headers: requestHeaders, redirect: "manual" });
        return { response: fetched, body: await fetched.text() };
      })(),
      REQUEST_DEADLINE_MS,
      `BookMyShow did not answer ${path.split("?")[0]} within ${REQUEST_DEADLINE_MS / 1000} s`
    );
    const lowered = body.slice(0, 5000).toLowerCase();
    const isHtml = /html/i.test(response.headers.get("content-type") || "") || lowered.trimStart().startsWith("<");
    const denied = response.status === 401 || response.status === 403 || (isHtml && CHALLENGE_MARKERS.some((m) => lowered.includes(m)));

    if (denied && optional) return { status: 403, headers: response.headers, body: "" };
    if (denied) {
      const cooldown = Math.min(BLOCK_COOLDOWN_MIN_MS * 2 ** this._denials, BLOCK_COOLDOWN_MAX_MS);
      this._denials++;
      this._pausedUntil = this._now() + cooldown;
      logger.error(TAG, `Access denied or challenge (HTTP ${response.status}) on ${path.split("?")[0]}, pausing BookMyShow for ${cooldown / 60000} min`);
      throw new BmsBlockedError(`BookMyShow denied access (HTTP ${response.status})`);
    }
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("retry-after")) * 1000;
      const until = this._now() + (retryAfter > 0 ? Math.max(RATE_LIMIT_COOLDOWN_MS, retryAfter) : RATE_LIMIT_BAN_MS);
      this._bannedUntil.set(endpoint, until);
      if (optional) {
        logger.warn(TAG, `Rate limited (HTTP 429) on ${path.split("?")[0]}, resting it until ${new Date(until).toISOString()}`);
        return { status: 429, headers: response.headers, body: "" };
      }
      this._slowdown = Math.min(this._slowdown * 2, MAX_SLOWDOWN);
      this._cleanStreak = 0;
      logger.warn(
        TAG,
        `Rate limited (HTTP 429) on ${path.split("?")[0]}, resting it until ${new Date(until).toISOString()}; ` +
          `requests will now be ${Math.round(this.interval() / 1000)} s apart`
      );
      throw new BmsRateLimitError("BookMyShow rate limited the client");
    }
    if (response.status < 400) {
      this._denials = 0;
      this._recover();
    }
    return { status: response.status, headers: response.headers, body };
  }

  _spend() {
    const today = istDay(this._now());
    if (today !== this._day) {
      if (this._day) logger.info(TAG, `BookMyShow requests on ${this._day}: ${this._sentToday}/${this._dailyCap}`);
      this._day = today;
      this._sentToday = 0;
    }
    if (this._sentToday >= this._dailyCap) {
      throw new BmsBudgetError(`BookMyShow daily budget of ${this._dailyCap} requests is spent`);
    }
    this._sentToday++;
  }

  _recover() {
    if (this._slowdown === 1) return;
    this._cleanStreak++;
    if (this._cleanStreak < RECOVERY_REQUESTS) return;
    this._slowdown /= 2;
    this._cleanStreak = 0;
    logger.info(TAG, `No rate limits for ${RECOVERY_REQUESTS} requests, requests now ${Math.round(this.interval() / 1000)} s apart`);
  }

  interval() {
    return this._minInterval * this._slowdown;
  }

  _room(endpoint) {
    if (this._now() < (this._bannedUntil.get(endpoint) || 0)) return 0;
    const since = this._now() - ENDPOINT_WINDOW_MS;
    const sent = (this._sentTo.get(endpoint) || []).filter((at) => at > since);
    this._sentTo.set(endpoint, sent);
    return this._endpointLimit - sent.length;
  }

  headroom(kind) {
    return ENDPOINTS[kind] ? this._room(ENDPOINTS[kind]) : Infinity;
  }

  usage() {
    const today = istDay(this._now());
    return { sentToday: today === this._day ? this._sentToday : 0, dailyCap: this._dailyCap };
  }

  isPaused() {
    return this._now() < this._pausedUntil;
  }

  async _checkRobots(path) {
    if (!this._robots || this._now() > this._robots.expires) {
      const response = await this._send("/robots.txt", { robots: false, page: true, optional: true });
      const allowed = response.status === 200 ? parseRobots(response.body) : () => true;
      this._robots = { allowed, expires: this._now() + ROBOTS_TTL_MS };
    }
    if (!this._robots.allowed(path)) throw new Error(`robots.txt disallows ${path.split("?")[0]}`);
  }

  async _json(path, headers = {}, { optional = false } = {}) {
    const response = await this._request(path, { headers, optional });
    if (response.status === 429) throw new BmsRateLimitError(`BookMyShow rate limited the client on ${path.split("?")[0]}`);
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`BookMyShow HTTP ${response.status} for ${path.split("?")[0]}`);
    }
    try {
      return JSON.parse(response.body);
    } catch {
      throw new Error(`BookMyShow returned non-JSON for ${path.split("?")[0]}`);
    }
  }

  _visitorId() {
    if (!this._bmsId) this._bmsId = `1.${Math.floor(Math.random() * 1e9)}.${this._now()}`;
    return this._bmsId;
  }

  async getRegions() {
    if (this._regions && this._now() < this._regions.expires) return this._regions.list;
    const payload = await this._json("/api/explore/v1/discover/regions", {}, { optional: true });
    const byCode = new Map();
    for (const item of walk(payload)) {
      const code = item.RegionCode || item.regionCode;
      const name = item.RegionName || item.regionName;
      if (!code || !name) continue;
      byCode.set(String(code), {
        code: String(code),
        name,
        slug: item.RegionSlug || item.regionSlug || null,
        aliases: Array.isArray(item.Alias) ? item.Alias : [],
        latitude: coordinate(item.Lat),
        longitude: coordinate(item.Long),
      });
    }
    if (byCode.size === 0) throw new Error("BookMyShow regions response had no regions");
    this._regions = { list: [...byCode.values()], expires: this._now() + REGIONS_TTL_MS };
    return this._regions.list;
  }

  async getCityMovies(regionSlug, regionCode, { upcoming = false } = {}) {
    const bmsId = this._visitorId();
    const query = new URLSearchParams({ embedded: "true", scrollId: crypto.randomUUID(), pageId: "1" });
    const list = upcoming ? "upcoming-movies" : "movies";
    const payload = await this._json(`/api/explore/v1/discover/${list}-${encodeURIComponent(regionSlug)}?${query}`, {
      "x-app-code": "WEB", "x-platform": "WEB", "x-platform-code": "DESKTOP-WEB",
      "x-region-code": regionCode, "x-region-slug": regionSlug, "x-bms-id": bmsId, cookie: `bmsId=${bmsId}`,
    });
    const movies = new Map();
    for (const card of walk(payload.listings || [])) {
      const match = String(card.ctaUrl || "").match(/\/movies\/[a-z0-9-]+\/([a-z0-9-]+)\/(ET\d+)/);
      if (!match) continue;
      const lines = Array.isArray(card.text) ? card.text : [];
      const title = lines.find((line) => /title/i.test(line?.styleId || ""))?.components?.[0]?.text || card.image?.altText || null;
      const known = movies.get(match[2]);
      if (known?.title) continue;
      movies.set(match[2], { eventCode: match[2], eventGroupCode: card.id || known?.eventGroupCode || null, slug: match[1], title });
    }
    return [...movies.values()];
  }

  async getVenuesForEvent(eventCode, regionCode, dateCode) {
    const query = new URLSearchParams({
      eventCode, dateCode, regionCode, isDesktop: "true", xLocationShared: "false", memberId: "", lsId: "", subCode: "",
    });
    const payload = await this._json(`/api/movies-data/v4/showtimes-by-event/primary-dynamic?${query}`, {
      "x-app-code": "WEB", "x-region-code": regionCode,
    });
    const venues = new Map();
    for (const node of walk(payload?.data?.showtimeWidgets || [])) {
      const info = node.additionalData;
      if (node.type === "venue-card" && info?.venueCode) venues.set(info.venueCode, { code: info.venueCode, name: info.venueName || info.venueCode });
    }
    return [...venues.values()];
  }

  async getEventShowtimes(eventCode, regionCode, dateCode) {
    const query = new URLSearchParams({
      eventCode, dateCode, regionCode, isDesktop: "true", xLocationShared: "false", memberId: "", lsId: "", subCode: "",
    });
    const payload = await this._json(`/api/movies-data/v4/showtimes-by-event/primary-dynamic?${query}`, {
      "x-app-code": "WEB", "x-region-code": regionCode,
    });
    return parseEventShowtimes(payload, dateCode);
  }

  async getEventsShowtimes(eventCodes, regionCode, dateCode) {
    const query = new URLSearchParams({
      etCodes: eventCodes.join("|"), dateCode, isDesktop: "true", regionCode, xLocationShared: "false",
      memberId: "", lsId: "", subCode: "", appCode: "WEB", language: "", refEventCode: "",
    });
    const payload = await this._json(`/api/movies-data/v5/showtimes-by-event/primary-dynamic?${query}`, {
      "x-app-code": "WEB", "x-region-code": regionCode,
    });
    return parseEventsShowtimes(payload, eventCodes, dateCode);
  }

  async getVenueShowtimes(venueCode, regionCode, dateCode) {
    const query = new URLSearchParams({ venueCode, regionCode, dateCode, appCode: "WEB" });
    const payload = await this._json(`/api/v3/mobile/showtimes/byvenue?${query}`, {
      "x-app-code": "WEB", "x-region-code": regionCode,
    });
    const details = Array.isArray(payload?.ShowDetails) ? payload.ShowDetails : null;
    if (!details) throw new Error("BookMyShow byvenue response had no ShowDetails");

    let venue = null;
    const events = [];
    for (const detail of details) {
      const info = detail.Venues || {};
      if (!venue && info.VenueCode) {
        venue = {
          code: info.VenueCode,
          name: info.VenueName || info.VenueCode,
          address: info.VenueAdd || null,
          latitude: coordinate(info.VenueLat),
          longitude: coordinate(info.VenueLong),
          chain: info.VenueCompName || null,
          amenities: String(info.VenueLegends || "").split(";").filter(Boolean),
        };
      }
      for (const event of detail.Event || []) {
        const variants = [];
        for (const child of event.ChildEvents || []) {
          const shows = (child.ShowTimes || []).filter((show) => String(show.ShowDateCode) === dateCode && show.SessionId);
          if (shows.length) variants.push({ child, shows });
        }
        if (variants.length) events.push({ title: event.EventTitle || "", eventGroup: event.EventGroup || null, variants });
      }
    }
    return { venue, events };
  }

  async getSeatLayout(venueCode, sessionId) {
    const form = new FormData();
    const fields = {
      strAppCode: "WEB", lngTransactionIdentifier: "0", strCommand: "GETSEATLAYOUT", strVenueCode: venueCode,
      strParam1: String(sessionId), strParam2: "WEB", strParam5: "Y", strParam6: "N", strParam7: "N", strFormat: "json",
    };
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    const response = await this._request("/doTrans.aspx", {
      origin: SERVICES_URL, method: "POST", form, robots: false, optional: true,
      headers: { "x-app-code": "WEB", "x-platform": "WEB", Origin: BASE_URL, Referer: `${BASE_URL}/` },
    });
    if (response.status !== 200) throw new Error(`BookMyShow HTTP ${response.status} for seat layout`);
    let result;
    try {
      result = JSON.parse(response.body).BookMyShow;
    } catch {
      throw new Error("BookMyShow returned non-JSON for seat layout");
    }
    if (result?.blnSuccess !== "true") {
      if (/sold out/i.test(result?.strException || "")) return { soldOut: true, areas: [], rows: [] };
      throw new Error(`BookMyShow seat layout failed: ${result?.strException || "no reason given"}`);
    }
    return { soldOut: false, ...parseSeatLayout(decryptSeatLayout(result.strData)) };
  }
}

function decryptSeatLayout(data) {
  const decipher = crypto.createDecipheriv("aes-256-cbc", Buffer.from(SEAT_LAYOUT_KEY), Buffer.alloc(16));
  return Buffer.concat([decipher.update(Buffer.from(String(data), "base64")), decipher.final()]).toString("utf8");
}

function parseSeatLayout(text) {
  const [areaPart = "", rowPart = ""] = String(text).split("||");
  const areas = new Map();
  for (const chunk of areaPart.split("|").filter(Boolean)) {
    const [name, id, code] = chunk.split(":");
    areas.set(id, { code, name, available: 0, total: 0 });
  }
  const rows = [];
  for (const chunk of rowPart.split("|").filter(Boolean)) {
    const [, label, ...tokens] = chunk.split(":");
    const seats = [];
    for (const token of tokens) {
      const [id, shown = ""] = token.split("+");
      if (id.charAt(1) === "0") continue;
      const area = areas.get(id.charAt(0));
      const status = SEAT_STATUS[id.charAt(1)] || "unavailable";
      seats.push({ number: /^0*$/.test(shown) ? id.slice(2).replace(/^0+(?=\d)/, "") : shown, area: area?.code || null, status });
      if (!area) continue;
      area.total++;
      if (status === "available") area.available++;
    }
    if (seats.length) rows.push({ label, seats });
  }
  return { areas: [...areas.values()], rows };
}

const DATE_CODE = /^\d{8}$/;

function parseEventShowtimes(payload, requestedDate = null) {
  const data = payload?.data;
  if (!data || typeof data !== "object") return null;
  const errorCode = payload?.metadata?.error?.errorCode;
  const widgets = data.showtimeWidgets;
  if (!widgets && errorCode && /no shows/i.test(String(payload.metadata.error.message || ""))) {
    return { noShows: true, date: null, dates: [], venues: [], shows: {}, variants: [], title: null };
  }
  if (!Array.isArray(widgets)) return null;

  const dates = dateStrip(data);

  const venues = new Map();
  const showDates = new Set();
  const showsByDate = new Map();
  const unreadable = new Map();
  for (const node of walk(widgets)) {
    if (node.type !== "venue-card" || !node.additionalData?.venueCode) continue;
    const venueCode = String(node.additionalData.venueCode);
    for (const show of node.showtimes || []) {
      const info = show?.additionalData || {};
      const showDate = String(info.showDateCode || "");
      if (!DATE_CODE.test(showDate)) continue;
      showDates.add(showDate);
      if (!venues.has(showDate)) venues.set(showDate, new Set());
      venues.get(showDate).add(venueCode);
      const venueShow = toVenueShow(info, showDate);
      if (!venueShow) {
        if (!unreadable.has(showDate)) unreadable.set(showDate, new Set());
        unreadable.get(showDate).add(venueCode);
        continue;
      }
      if (!showsByDate.has(showDate)) showsByDate.set(showDate, new Map());
      const byVenue = showsByDate.get(showDate);
      if (!byVenue.has(venueCode)) byVenue.set(venueCode, new Map());
      byVenue.get(venueCode).set(venueShow.SessionId, venueShow);
    }
  }

  if (venues.size === 0 && dates.length > 0 && dates.every((day) => !day.open)) {
    return { noShows: true, date: null, dates, venues: [], shows: {}, variants: [], title: null };
  }

  const selected = dates.find((day) => day.selected)?.code || (showDates.size === 1 ? [...showDates][0] : null);
  if (!selected || !venues.has(selected)) return null;

  return {
    noShows: false,
    date: selected,
    requestedDate,
    dates: dates.map(({ code, open }) => ({ code, open })),
    venues: selected ? [...(venues.get(selected) || [])] : [],
    shows: showsByVenue(showsByDate.get(selected), unreadable.get(selected)),
    unreadable: [...(unreadable.get(selected) || [])],
    variants: formatVariants(data),
    title: data.header?.title?.text || null,
  };
}

function parseEventsShowtimes(payload, eventCodes, requestedDate) {
  const data = payload?.data;
  if (!data || typeof data !== "object") return null;
  const widgets = data.showtimeWidgets;
  const errorCode = payload?.metadata?.error?.errorCode;
  const none = () => new Map(eventCodes.map((code) => [code, { noShows: true, date: null, dates: [], venues: [], shows: {}, unreadable: [], variants: [], title: null }]));
  if (!widgets && errorCode && /no shows/i.test(String(payload.metadata.error.message || ""))) return none();
  if (!Array.isArray(widgets)) return null;

  const dates = dateStrip(data);
  const venuesByCode = new Map(eventCodes.map((code) => [code, new Set()]));
  let selected = DATE_CODE.test(String(data.additionalData?.dateCode || "")) ? String(data.additionalData.dateCode) : dates.find((day) => day.selected)?.code;
  for (const node of walk(widgets)) {
    if (node.type !== "venue-card" || !node.additionalData?.venueCode) continue;
    if (Array.isArray(node.showtimes) && node.showtimes.length > 0) return null;
    for (const section of node.showtimesSections || []) {
      const venues = venuesByCode.get(String(section?.additionalData?.eventCode || ""));
      const shows = (section?.showtimes || []).filter((show) => DATE_CODE.test(String(show?.additionalData?.showDateCode || "")));
      if (shows.length === 0) continue;
      if (!venues) return null;
      selected ||= String(shows[0].additionalData.showDateCode);
      if (shows.some((show) => String(show.additionalData.showDateCode) !== selected)) return null;
      venues.add(String(node.additionalData.venueCode));
    }
  }
  const anyVenues = [...venuesByCode.values()].some((venues) => venues.size > 0);
  if (!anyVenues && dates.length > 0 && dates.every((day) => !day.open)) return none();
  if (!selected) return null;

  const variants = formatVariants(data);
  const described = new Set(variants.map((variant) => variant.eventCode));
  return new Map(eventCodes.map((code) => {
    const venues = [...venuesByCode.get(code)];
    return [code, {
      noShows: false,
      date: selected,
      requestedDate,
      dates: dates.map(({ code: day, open }) => ({ code: day, open })),
      venues,
      shows: {},
      unreadable: venues,
      variants: described.has(code) ? variants : [],
      title: described.has(code) ? data.header?.title?.text || null : null,
    }];
  }));
}

function dateStrip(data) {
  const dates = [];
  for (const node of walk(data.topStickyWidgets || [])) {
    if (node.type !== "vertical-text-list" || !DATE_CODE.test(String(node.id || ""))) continue;
    const style = String(node.styleId || "");
    if (!/date/i.test(style)) continue;
    dates.push({ code: String(node.id), open: !/disabled/i.test(style), selected: /selected/i.test(style) });
  }
  return dates.sort((a, b) => a.code.localeCompare(b.code));
}

function formatVariants(data) {
  const variants = new Map();
  for (const node of walk(data)) {
    if (node.type !== "chip-list" || !Array.isArray(node.data)) continue;
    for (const chip of node.data) {
      const code = chip?.cta?.type === "formatSelector" ? chip.cta.additionalData?.eventCode : null;
      if (code && /^ET\d+$/.test(code)) variants.set(code, { eventCode: code, language: node.text || null, format: chip.title || null });
    }
  }
  return [...variants.values()];
}

function toVenueShow(info, showDate) {
  const categories = info.categories || [];
  if (!info.sessionId || !/^\d{12}$/.test(String(info.showDateTime || "")) || categories.length === 0) return null;
  if (categories.some((category) => price(category.curPrice) == null)) return null;
  return {
    SessionId: String(info.sessionId),
    ShowDateCode: showDate,
    ShowDateTime: String(info.showDateTime),
    CutOffDateTime: info.cutOffDateTime,
    AvailStatus: info.availStatus,
    ScreenName: "",
    Categories: categories.map((category) => ({
      PriceDesc: category.priceDesc,
      AreaCatCode: category.areaCatCode,
      CurPrice: category.curPrice,
      AvailStatus: category.availStatus,
    })),
  };
}

function showsByVenue(byVenue, unreadable = new Set()) {
  const shows = {};
  for (const [venueCode, sessions] of byVenue || []) {
    if (!unreadable.has(venueCode)) shows[venueCode] = [...sessions.values()];
  }
  return shows;
}

function toDistrictSessions(event, { cinemaId, bookingUrl }) {
  const sessions = [];
  for (const { child, shows } of event.variants) {
    for (const show of shows) {
      sessions.push({
        source: "bookmyshow",
        sessionId: String(show.SessionId),
        providerId: null,
        cinemaId,
        movieCode: child.EventCode || "",
        showTime: istToUtc(show.ShowDateTime),
        closeTime: istToUtc(show.CutOffDateTime),
        screen: show.ScreenName || "",
        screenFormat: child.EventDimension || "",
        available: null,
        total: null,
        statusColor: STATUS_COLOR[show.AvailStatus] || "",
        availabilityRaw: show.AvailStatus ?? null,
        areas: (show.Categories || []).map((category) => ({
          label: category.PriceDesc || "",
          code: category.AreaCatCode || "",
          available: null,
          total: null,
          price: price(category.CurPrice),
          statusColor: STATUS_COLOR[category.AvailStatus] || "",
        })),
        tags: [],
        language: child.EventLanguage || "",
        bookingUrl,
      });
    }
  }
  return sessions.filter((session) => session.showTime).sort((a, b) => a.showTime.localeCompare(b.showTime));
}

function toDistrictSeatLayout(layout) {
  const seatAreas = [];
  for (const area of layout?.areas || []) {
    const rows = {};
    let availableCount = 0;
    let totalCount = 0;
    for (const row of layout.rows || []) {
      const seats = row.seats.filter((seat) => seat.area === area.code);
      if (seats.length === 0) continue;
      let rowKey = /^\d+$/.test(row.label) ? `${row.label}\u200b` : row.label;
      while (rows[rowKey]) rowKey += "\u200b";
      rows[rowKey] = seats.map((seat) => {
        const status = seat.status === "available" ? "0" : "1";
        totalCount++;
        if (status === "0") availableCount++;
        return { row: row.label, seatNumber: seat.number, displayNumber: seat.number, status };
      });
    }
    if (totalCount > 0) seatAreas.push({ areaName: area.name, areaCode: area.code, rows, availableCount, totalCount });
  }
  return seatAreas;
}

const bmsClient = new BmsClient();

module.exports = bmsClient;
module.exports.BmsClient = BmsClient;
module.exports.BmsBlockedError = BmsBlockedError;
module.exports.BmsBudgetError = BmsBudgetError;
module.exports.BmsRateLimitError = BmsRateLimitError;
module.exports.MIN_INTERVAL_MS = MIN_INTERVAL_MS;
module.exports.ENDPOINT_LIMIT = ENDPOINT_LIMIT;
module.exports.ENDPOINT_WINDOW_MS = ENDPOINT_WINDOW_MS;
module.exports.JITTER_MS = JITTER_MS;
module.exports.MAX_SLOWDOWN = MAX_SLOWDOWN;
module.exports.RECOVERY_REQUESTS = RECOVERY_REQUESTS;
module.exports.DAILY_REQUEST_CAP = DAILY_REQUEST_CAP;
module.exports.parseRobots = parseRobots;
module.exports.istToUtc = istToUtc;
module.exports.toDistrictSessions = toDistrictSessions;
module.exports.parseEventShowtimes = parseEventShowtimes;
module.exports.parseEventsShowtimes = parseEventsShowtimes;
module.exports.parseSeatLayout = parseSeatLayout;
module.exports.toDistrictSeatLayout = toDistrictSeatLayout;
module.exports.decryptSeatLayout = decryptSeatLayout;
module.exports.STATUS_COLOR = STATUS_COLOR;
