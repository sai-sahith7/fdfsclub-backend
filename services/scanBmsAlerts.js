const Alert = require("../models/Alert");
const City = require("../models/City");
const Venue = require("../models/Venue");
const bmsClient = require("../clients/bmsClient");
const { BmsBlockedError, BmsRateLimitError } = require("../clients/bmsClient");
const { venueShowtimes, toCinema, isCached, titleKey } = require("./bmsShowtimes");
const availability = require("./bmsAvailability");
const matchAlert = require("./matchAlert");
const { sendNotification } = require("./notificationSender");
const { toIsoDate, parseIsoDate } = require("../utils/dateOptions");
const logger = require("../utils/logger");

const TAG = "ScanBmsAlerts";

const envInt = (name, fallback) => {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const BMS_SCAN_BUDGET = envInt("BMS_SCAN_BUDGET", 60);
const BMS_SCAN_MINUTES = [3, 9, 13, 19, 23, 29, 33, 39, 43, 49, 53, 59];
const CYCLE_MARGIN_MS = 30 * 1000;
const MIN_CYCLE_WINDOW_MS = 60 * 1000;
const GATE_SHARE = 0.7;
const SAFETY_CHECK_MS = 60 * 60 * 1000;
const BY_MOVIE_FAILURE_LIMIT = 3;
const BY_MOVIE_COOLDOWN_MS = 60 * 60 * 1000;
const CODES_PER_REQUEST = 10;
const MIN_RECHECK_MS = 4 * 60 * 1000;
const OPEN_RECHECK_MS = 15 * 60 * 1000;
// BookMyShow's CDN serves copies up to ~5 min old, so a fetch this soon after opening may predate it.
const CDN_MAX_AGE_MS = 5 * 60 * 1000;
const CLOSED_COUNTS_AS_CHECKED_MS = 15 * 60 * 1000;
const PICKED_BONUS = 5;
const AGE_SCORE_CAP = 40;
const VENUE_SCAN_PROJECTION = "_id name address city_name location bms_venue_code";

const lastFetchedAt = new Map();
const lastRestingCheckAt = new Map();
const lastAnsweredAt = new Map();
const lastTheatreAt = new Map();
const firstSeenAt = new Map();
const moviesAtLastFetch = new Map();
const byMovieHealth = { failures: 0, disabledUntil: 0, batchingDisabledUntil: 0 };

function buildWorkItems(alerts, citiesByName, venuesByCity) {
  const items = new Map();

  for (const alert of alerts) {
    const city = citiesByName.get(alert.city.name);
    const cityVenues = city ? venuesByCity.get(city.name) : null;
    if (!cityVenues || cityVenues.length === 0) continue;

    const date = alert.alert_date.toISOString().slice(0, 10);
    const picked = alert.venues || [];
    const anyVenue = picked.length === 0;
    const pickedIds = new Set(picked.map((venue) => venue.id));
    const targets = anyVenue ? cityVenues : cityVenues.filter((venue) => pickedIds.has(venue._id));

    for (const venue of targets) {
      const key = `${venue._id}:${date}`;
      let item = items.get(key);
      if (!item) {
        item = { key, venue, city, date, tier: 1, alerts: [] };
        items.set(key, item);
      }
      if (!anyVenue) item.tier = 0;
      item.alerts.push(alert);
    }
  }
  return [...items.values()];
}

const dateCodeOf = (item) => item.date.replace(/-/g, "");
const cachedItem = (item) => isCached(item.venue.bms_venue_code, item.city.bms_region.code, dateCodeOf(item));

function cycleWindowMs(start = new Date()) {
  const istMs = start.getTime() + 5.5 * 3600 * 1000;
  const minute = Math.floor(istMs / 60000) % 60;
  const intoMinute = istMs % 60000;
  const next = BMS_SCAN_MINUTES.find((m) => m > minute) ?? BMS_SCAN_MINUTES[0] + 60;
  return Math.max(MIN_CYCLE_WINDOW_MS, (next - minute) * 60000 - intoMinute - CYCLE_MARGIN_MS);
}

function cycleBudget(client, budget, windowMs) {
  if (typeof client.interval !== "function") return budget;
  return Math.max(1, Math.min(budget, Math.floor(windowMs / client.interval())));
}

const RANK = { [availability.OPEN]: 2, [availability.UNKNOWN]: 1, [availability.CLOSED]: 0 };

async function scanBmsAlerts({ client = bmsClient, budget = BMS_SCAN_BUDGET, now = new Date(), clock = Date.now, windowMs } = {}) {
  const cycleStart = clock();

  if (client.isPaused && client.isPaused()) {
    logger.info(TAG, "BookMyShow is paused after a block or rate limit, skipping this cycle");
    return { success: true, skipped: "paused", requests: 0, matches: 0 };
  }

  const today = parseIsoDate(toIsoDate(now));
  const alerts = await Alert.findForScan(now, today);
  if (alerts.length === 0) {
    logger.debug(TAG, "No active alerts");
    return { success: true, requests: 0, matches: 0 };
  }

  const cityNames = [...new Set(alerts.map((alert) => alert.city.name))];
  const cities = await City.find({ name: { $in: cityNames }, "bms_region.code": { $ne: null }, "bms_region.slug": { $ne: null } }).lean();
  if (cities.length === 0) return { success: true, requests: 0, matches: 0 };

  const venues = await Venue.find({ city_name: { $in: cities.map((city) => city.name) }, source: "bookmyshow" })
    .select(VENUE_SCAN_PROJECTION)
    .lean();
  const venuesByCity = new Map();
  for (const venue of venues) {
    if (!venuesByCity.has(venue.city_name)) venuesByCity.set(venue.city_name, []);
    venuesByCity.get(venue.city_name).push(venue);
  }

  const items = buildWorkItems(alerts, new Map(cities.map((city) => [city.name, city])), venuesByCity);
  if (items.length === 0) {
    logger.debug(TAG, "No alerts can match a BookMyShow-only theatre");
    return { success: true, requests: 0, matches: 0 };
  }

  const window = windowMs ?? cycleWindowMs(new Date(cycleStart));
  budget = cycleBudget(client, budget, window);
  const paced = typeof client.interval === "function";
  const gateCap = paced ? Math.max(1, Math.floor(budget * GATE_SHARE)) : budget;
  const counts = { lists: 0, byMovie: 0, venues: 0 };
  let requests = 0;
  let stoppedBy = null;

  function canSpend() {
    if (stoppedBy) return false;
    if (requests >= budget) return false;
    const queued = typeof client.pending === "function" ? client.pending() : 0;
    if (paced && clock() - cycleStart + client.interval() * (1 + queued) > window) {
      stoppedBy = "cycle time limit";
      return false;
    }
    return true;
  }
  async function spend(kind, call) {
    requests++;
    counts[kind]++;
    try {
      return { ok: true, value: await call() };
    } catch (error) {
      if (error instanceof BmsBlockedError) stoppedBy = error.message;
      return { ok: false, error, limited: error instanceof BmsRateLimitError };
    }
  }
  const room = (kind) => (typeof client.headroom === "function" ? client.headroom(kind) : Infinity);

  const seenKeys = new Set(items.map((item) => item.key));
  for (const map of [firstSeenAt, lastFetchedAt, lastRestingCheckAt, lastAnsweredAt, lastTheatreAt, moviesAtLastFetch]) {
    for (const itemKey of map.keys()) if (!seenKeys.has(itemKey)) map.delete(itemKey);
  }
  for (const item of items) if (!firstSeenAt.has(item.key)) firstSeenAt.set(item.key, cycleStart);
  availability.prune(cycleStart);

  let gating = typeof client.getEventShowtimes === "function" && clock() >= byMovieHealth.disabledUntil;
  let batching = gating && typeof client.getEventsShowtimes === "function" && clock() >= byMovieHealth.batchingDisabledUntil;

  if (gating && typeof client.getCityMovies === "function") {
    const regions = new Map();
    for (const item of items) {
      const region = item.city.bms_region;
      for (const alert of item.alerts) {
        const movieKey = titleKey(alert.movie?.name);
        if (!movieKey) continue;
        const kinds = regions.get(region.code)?.kinds || new Set();
        if (availability.codesFor(region.code, movieKey, cycleStart).length === 0) kinds.add("movies").add("upcoming");
        else if (availability.notShowingYet(region.code, movieKey, cycleStart)) kinds.add("movies");
        if (kinds.size > 0) regions.set(region.code, { region, kinds });
      }
    }
    for (const { region, kinds } of regions.values()) {
      for (const kind of ["movies", "upcoming"].filter((name) => kinds.has(name))) {
        if (!availability.listDue(region.code, kind, clock())) continue;
        if (counts.lists + counts.byMovie >= gateCap || !canSpend() || room("lists") <= 0) break;
        availability.markListFetched(region.code, kind, clock());
        const result = await spend("lists", () => client.getCityMovies(region.slug, region.code, { upcoming: kind === "upcoming" }));
        if (result.ok) availability.learnFromList(result.value, clock());
        else if (!stoppedBy) logger.warn(TAG, `Could not load BookMyShow ${kind} list for ${region.slug}`, result.error.message);
      }
    }
  }

  const notifiedIds = new Set();
  const checkedAlertIds = new Set();
  const reasons = {};
  const processed = new Set();
  const asked = new Set();
  const askedWithShows = new Set();
  const askedMovies = new Set();
  const askCost = (count) => (batching ? Math.ceil(count / CODES_PER_REQUEST) : count);
  const worthAsking = (count, directCost, group) =>
    askCost(count) < directCost || (askCost(count) === directCost && !askedMovies.has(`${group.region.code}|${group.movieKey}`));
  const failedGroups = new Set();
  let matches = 0;
  const checkedKeys = new Set();
  const answeredKeys = new Set();
  const restingPlanned = new Set();
  const openWhenAnswered = new Map();

  const ageMinutes = (at) => Math.min(AGE_SCORE_CAP, Math.max(0, (clock() - at) / 60000));
  const bonus = (item) => (item.tier === 0 ? PICKED_BONUS : 0);

  function evaluateItem(item) {
    item.live = item.alerts.filter((alert) => !notifiedIds.has(String(alert._id)));
    item.results = item.live.map((alert) =>
      gating
        ? availability.evaluate({
            region: item.city.bms_region.code,
            movieName: alert.movie?.name,
            venueCode: item.venue.bms_venue_code,
            date: dateCodeOf(item),
            languages: alert.filters?.languages || [],
            formats: alert.filters?.formats || [],
            now: clock(),
          })
        : { state: availability.UNKNOWN, needs: [], basis: [] }
    );
    item.state = item.results.reduce((best, result) => (RANK[result.state] > RANK[best] ? result.state : best), availability.CLOSED);
    const open = item.live.filter((alert, i) => item.results[i].state === availability.OPEN);
    item.openedAt = Math.max(0, ...item.results.filter((result) => result.state === availability.OPEN).map((result) => result.openedAt));
    item.openMovies = new Set(open.map((alert) => titleKey(alert.movie?.name)));
    item.answer = gating && item.state === availability.OPEN ? answerFromMovies(item) : null;
  }

  function answerFromMovies(item) {
    const region = item.city.bms_region;
    const dateCode = dateCodeOf(item);
    const answer = { at: 0, match: false, movies: new Set(), missing: new Map() };
    for (const [i, alert] of item.live.entries()) {
      const state = item.results[i].state;
      if (state === availability.UNKNOWN) return null;
      if (state === availability.CLOSED) continue;
      const view = availability.byMovieView({
        region: region.code,
        movieName: alert.movie?.name,
        venueCode: item.venue.bms_venue_code,
        date: dateCode,
        languages: alert.filters?.languages || [],
        formats: alert.filters?.formats || [],
        now: clock(),
        newerThan: Math.max(lastFetchedAt.get(item.key) || 0, lastAnsweredAt.get(item.key) || 0),
      });
      if (!view) return null;
      const movieKey = titleKey(alert.movie?.name);
      if (view.found) {
        const cinema = toCinema({ venue: item.venue, region, dateCode, movie: alert.movie, showtimes: { events: [view.found] } });
        if (cinema && matchAlert(alert, [cinema]).length > 0) answer.match = true;
      }
      if (view.missing.length > 0) {
        if (!answer.missing.has(movieKey)) answer.missing.set(movieKey, new Set());
        view.missing.forEach((code) => answer.missing.get(movieKey).add(code));
        continue;
      }
      answer.at = Math.max(answer.at, view.at);
      if (!view.event) continue;
      const cinema = toCinema({ venue: item.venue, region, dateCode, movie: alert.movie, showtimes: { events: [view.event] } });
      if (!cinema) continue;
      answer.movies.add(movieKey);
    }
    return answer;
  }

  function restingAnswer(item) {
    const region = item.city.bms_region;
    const dateCode = dateCodeOf(item);
    const answer = { found: [], missing: new Map() };
    for (const [i, alert] of item.live.entries()) {
      if (item.results[i].state !== availability.OPEN) continue;
      const view = availability.byMovieView({
        region: region.code,
        movieName: alert.movie?.name,
        venueCode: item.venue.bms_venue_code,
        date: dateCode,
        languages: alert.filters?.languages || [],
        formats: alert.filters?.formats || [],
        now: clock(),
        newerThan: Math.max(lastFetchedAt.get(item.key) || 0, lastAnsweredAt.get(item.key) || 0),
        lenient: true,
      });
      if (!view) continue;
      if (view.found) {
        const cinema = toCinema({ venue: item.venue, region, dateCode, movie: alert.movie, showtimes: { events: [view.found] } });
        const found = cinema ? matchAlert(alert, [cinema]) : [];
        if (found.length > 0) {
          answer.found.push({ alert, found });
          continue;
        }
      }
      const movieKey = titleKey(alert.movie?.name);
      if (view.missing.length > 0 && !answer.missing.has(movieKey)) answer.missing.set(movieKey, new Set());
      view.missing.forEach((code) => answer.missing.get(movieKey).add(code));
    }
    return answer;
  }

  function planTasks() {
    const now = clock();
    const tasks = [];
    const groups = new Map();
    for (const item of items) {
      evaluateItem(item);
      if (item.live.length === 0 || processed.has(item.key)) continue;
      item.live.forEach((alert, i) => {
        const movieKey = titleKey(alert.movie?.name);
        if (!movieKey) return;
        const groupKey = `${item.city.bms_region.code}|${movieKey}|${item.date}`;
        if (!groups.has(groupKey)) {
          groups.set(groupKey, { key: groupKey, region: item.city.bms_region, movieKey, date: dateCodeOf(item), items: new Set(), needs: new Set(), refresh: new Map(), picked: false });
        }
        const group = groups.get(groupKey);
        const result = item.results[i];
        group.items.add(item);
        if (item.tier === 0) group.picked = true;
        result.needs.forEach((code) => group.needs.add(code));
        if (result.state === availability.CLOSED) {
          for (const entry of result.basis) {
            if (now - entry.at < availability.EVENT_REFRESH_MS) continue;
            const refreshKey = `${entry.code}|${entry.date || "*"}`;
            const known = group.refresh.get(refreshKey);
            if (!known || entry.at < known.at) group.refresh.set(refreshKey, entry);
          }
        }
      });
    }

    const theatresResting = room("venue") <= 0;
    const gateOpen = gating && counts.lists + counts.byMovie < gateCap;
    const forced = new Map();
    for (const group of groups.values()) {
      const directCost = [...group.items].filter((item) => !cachedItem(item)).length;
      if (failedGroups.has(group.key)) {
        group.items.forEach((item) => forced.set(item, 40));
        continue;
      }
      const needs = [...group.needs].filter((code) => !asked.has(`${group.region.code}|${code}|${group.date}`));
      if (gateOpen && needs.length > 0 && worthAsking(needs.length, directCost, group)) {
        for (const code of needs) tasks.push({ kind: "byMovie", reason: "movie:new", group, code, date: group.date, since: 0, score: 90 + (group.picked ? PICKED_BONUS : 0) });
      }
      const refresh = [];
      const coveredCodes = new Set();
      for (const entry of [...group.refresh.values()].sort((a, b) => a.at - b.at)) {
        if (coveredCodes.has(entry.code)) continue;
        coveredCodes.add(entry.code);
        refresh.push(entry);
      }
      if (refresh.length === 0) continue;
      if (gateOpen && worthAsking(refresh.length, directCost, group)) {
        for (const entry of refresh) {
          const date = entry.date || group.date;
          if (asked.has(`${group.region.code}|${entry.code}|${date}`)) continue;
          tasks.push({ kind: "byMovie", reason: "movie:refresh", group, code: entry.code, date, since: entry.at, score: 40 + ageMinutes(entry.at) + (group.picked ? PICKED_BONUS : 0) });
        }
      } else {
        const oldest = Math.min(...refresh.map((entry) => entry.at));
        group.items.forEach((item) => forced.set(item, Math.max(forced.get(item) || 0, 40 + ageMinutes(oldest))));
      }
    }

    const theatreTasks = [];
    const openChecks = new Map();
    for (const item of items) {
      if (item.live.length === 0 || processed.has(item.key)) continue;
      const last = lastFetchedAt.get(item.key) || 0;
      const fresh = cachedItem(item);
      const recent = now - last < MIN_RECHECK_MS;
      const lastTheatre = lastTheatreAt.get(item.key) || firstSeenAt.get(item.key);
      const safetyDue = now - lastTheatre >= SAFETY_CHECK_MS;
      const answer = item.answer;
      const answerable = Boolean(answer) && !answer.match && answer.missing.size === 0 && answer.at > 0 && !safetyDue;
      let score = null;
      let reason = "cached";
      if (item.state === availability.OPEN) {
        if (answer?.match) [score, reason] = [105, "theatre:matched-by-movie"];
        else if (item.openedAt > last || openedSinceAnswered(item)) [score, reason] = [100, "theatre:opened"];
        else if (
          [...item.openMovies].some((movieKey) => !moviesAtLastFetch.get(item.key)?.has(movieKey)) &&
          last < item.openedAt + CDN_MAX_AGE_MS &&
          now >= item.openedAt + CDN_MAX_AGE_MS
        ) {
          [score, reason] = [95, "theatre:opened-confirm"];
        }
        else if (now - last >= OPEN_RECHECK_MS) [score, reason] = [40 + ageMinutes(last), "theatre:open-recheck"];
        else if (safetyDue) [score, reason] = [20 + ageMinutes(lastTheatre), "theatre:safety"];
      } else if (item.state === availability.UNKNOWN) {
        if (!last) [score, reason] = [85, "theatre:first"];
        else if (!recent) [score, reason] = [40 + ageMinutes(last), "theatre:unknown-recheck"];
      } else if (forced.has(item) && !recent) {
        [score, reason] = [forced.get(item), "theatre:instead-of-movie"];
      } else if (safetyDue) {
        [score, reason] = [20 + ageMinutes(lastTheatre), "theatre:safety"];
      }
      if (answerable && !fresh) {
        tasks.push({ kind: "answer", item, answer, due: score != null, free: true, date: dateCodeOf(item), since: last, score: 0 });
        continue;
      }
      const resting = theatresResting && !fresh && item.state === availability.OPEN ? restingAnswer(item) : null;
      if (resting?.found.length > 0) {
        tasks.push({ kind: "backup", item, answer: resting, free: true, date: dateCodeOf(item), since: last, score: 0 });
        continue;
      }
      if (score == null && !fresh) continue;
      const task = { kind: "venue", reason, item, date: dateCodeOf(item), since: last || firstSeenAt.get(item.key), free: fresh, score: (score ?? 0) + bonus(item) };
      theatreTasks.push(task);
      const missing = resting ? resting.missing : answer?.missing;
      const restingCheck = lastRestingCheckAt.get(item.key) || { at: 0, codes: new Set() };
      const restingDue = restingPlanned.has(item.key) ||
        item.openedAt > restingCheck.at ||
        now - restingCheck.at >= OPEN_RECHECK_MS ||
        [...(resting?.missing.values() || [])].some((codes) => [...codes].some((code) => !restingCheck.codes.has(code)));
      const checkable = resting ? score != null && restingDue : !safetyDue && (reason === "theatre:opened" || reason === "theatre:open-recheck");
      if (!fresh && checkable && missing?.size > 0) {
        for (const [movieKey, codes] of missing) {
          const checkKey = `${item.city.bms_region.code}|${movieKey}|${task.date}`;
          if (!openChecks.has(checkKey)) {
            openChecks.set(checkKey, { key: `open|${checkKey}`, region: item.city.bms_region, movieKey, date: task.date, codes: new Set(), tasks: [] });
          }
          const check = openChecks.get(checkKey);
          codes.forEach((code) => check.codes.add(code));
          check.tasks.push(task);
        }
      }
    }

    const replaced = new Map();
    for (const check of openChecks.values()) {
      const codes = [...check.codes].filter((code) => !askedWithShows.has(`${check.region.code}|${code}|${check.date}`));
      if (!gateOpen || failedGroups.has(check.key) || codes.length === 0 || codes.length !== check.codes.size) continue;
      if (!theatresResting && codes.length >= check.tasks.length) continue;
      const score = Math.max(...check.tasks.map((task) => task.score));
      const since = Math.min(...check.tasks.map((task) => task.since));
      for (const code of codes) tasks.push({ kind: "byMovie", reason: "movie:open-check", group: check, code, date: check.date, since, score });
      check.tasks.forEach((task) => replaced.set(task, (replaced.get(task) || 0) + 1));
      if (theatresResting) check.tasks.forEach((task) => restingPlanned.add(task.item.key));
    }
    for (const task of theatreTasks) {
      const buckets = [...(task.item.answer?.missing.keys() || [])].length;
      if (buckets > 0 && replaced.get(task) === buckets) continue;
      tasks.push(task);
    }
    return tasks;
  }

  function batchFor(task, paid) {
    if (!batching || task.reason === "movie:open-check" || room("byMovies") <= 0) return null;
    const batch = [task];
    const codes = new Set([task.code]);
    for (const other of paid) {
      if (batch.length >= CODES_PER_REQUEST) break;
      if (other.kind !== "byMovie" || other.reason === "movie:open-check" || codes.has(other.code)) continue;
      if (other.group.region.code !== task.group.region.code || other.date !== task.date) continue;
      codes.add(other.code);
      batch.push(other);
    }
    return batch.length > 1 || room("byMovie") <= 0 ? batch : null;
  }

  async function askByMovies(batch) {
    const region = batch[0].group.region;
    const date = batch[0].date;
    const askedKeys = batch.map((task) => `${region.code}|${task.code}|${date}`);
    askedKeys.forEach((askedKey) => asked.add(askedKey));
    batch.forEach((task) => askedMovies.add(`${region.code}|${task.group.movieKey}`));
    const result = await spend("byMovie", () => client.getEventsShowtimes(batch.map((task) => task.code), region.code, date));
    if (stoppedBy) return;
    if (result.limited) {
      askedKeys.forEach((askedKey) => asked.delete(askedKey));
      return;
    }
    if (result.ok && result.value) {
      for (const task of batch) availability.recordEvent(region.code, task.group.movieKey, task.code, date, result.value.get(task.code), clock());
      byMovieHealth.failures = 0;
      return;
    }
    askedKeys.forEach((askedKey) => asked.delete(askedKey));
    if (result.ok) {
      byMovieHealth.batchingDisabledUntil = clock() + BY_MOVIE_COOLDOWN_MS;
      batching = false;
      logger.warn(TAG, `Batched by-movie answer in ${region.slug} on ${date} not understood, asking one code at a time for ${BY_MOVIE_COOLDOWN_MS / 60000} min`);
      return;
    }
    batch.forEach((task) => failedGroups.add(task.group.key));
    byMovieFailed(`Batched by-movie check failed in ${region.slug} on ${date}`, result.error.message);
  }

  function byMovieFailed(message, detail) {
    byMovieHealth.failures++;
    logger.warn(TAG, message, detail);
    if (byMovieHealth.failures >= BY_MOVIE_FAILURE_LIMIT) {
      byMovieHealth.disabledUntil = clock() + BY_MOVIE_COOLDOWN_MS;
      byMovieHealth.failures = 0;
      gating = false;
      batching = false;
      logger.warn(TAG, `By-movie checks keep failing, checking theatres directly for ${BY_MOVIE_COOLDOWN_MS / 60000} min`);
    }
  }

  async function askByMovie(task) {
    const { group, code, date } = task;
    const askedKey = `${group.region.code}|${code}|${date}`;
    asked.add(askedKey);
    askedWithShows.add(askedKey);
    askedMovies.add(`${group.region.code}|${group.movieKey}`);
    const marksBefore = new Map();
    if (task.reason === "movie:open-check" && room("venue") <= 0) {
      for (const { item } of group.tasks) {
        const before = lastRestingCheckAt.get(item.key);
        marksBefore.set(item.key, before);
        lastRestingCheckAt.set(item.key, { at: clock(), codes: new Set([...(before?.codes || []), code]) });
      }
    }
    const result = await spend("byMovie", () => client.getEventShowtimes(code, group.region.code, date));
    if (stoppedBy) return;
    if (result.limited) {
      asked.delete(askedKey);
      askedWithShows.delete(askedKey);
      for (const [itemKey, before] of marksBefore) {
        if (before) lastRestingCheckAt.set(itemKey, before);
        else lastRestingCheckAt.delete(itemKey);
      }
      return;
    }
    if (result.ok && result.value) {
      availability.recordEvent(group.region.code, group.movieKey, code, date, result.value, clock());
      byMovieHealth.failures = 0;
      return;
    }
    failedGroups.add(group.key);
    byMovieFailed(`By-movie check failed for ${code} in ${group.region.slug} on ${date}`, result.error?.message || "response not understood");
  }

  function openedSinceAnswered(item) {
    const before = openWhenAnswered.get(item.key);
    return Boolean(before) && [...item.openMovies].some((movieKey) => !before.has(movieKey));
  }

  function answerTheatre(item, answer, due) {
    checkedKeys.add(item.key);
    answeredKeys.add(item.key);
    openWhenAnswered.set(item.key, new Set(item.openMovies));
    lastAnsweredAt.set(item.key, answer.at);
    if (due) {
      lastFetchedAt.set(item.key, answer.at);
      moviesAtLastFetch.set(item.key, answer.movies);
    }
    for (const alert of item.alerts) {
      if (!notifiedIds.has(String(alert._id))) checkedAlertIds.add(alert._id);
    }
  }

  async function alertFromMovies(item, answer) {
    answeredKeys.add(item.key);
    for (const { alert, found } of answer.found) {
      if (notifiedIds.has(String(alert._id))) continue;
      notifiedIds.add(String(alert._id));
      checkedAlertIds.add(alert._id);
      matches += found.length;
      logger.warn(TAG, `Theatre requests are resting, alerting ${alert._id} for ${item.venue.name} from by-movie showtimes`);
      try {
        await sendNotification(alert, found);
      } catch (error) {
        logger.error(TAG, `Failed to notify alert ${alert._id}`, error.message);
      }
    }
  }

  async function checkTheatre(item, free) {
    if (free && !cachedItem(item)) return false;
    processed.add(item.key);
    const region = item.city.bms_region;
    const dateCode = dateCodeOf(item);
    const fetchShowtimes = () => venueShowtimes(item.venue.bms_venue_code, region.code, dateCode, client);
    let result;
    if (free) {
      try {
        result = { ok: true, value: await fetchShowtimes() };
      } catch (error) {
        if (error instanceof BmsBlockedError) stoppedBy = error.message;
        result = { ok: false, error };
      }
    } else {
      result = await spend("venues", fetchShowtimes);
    }
    if (!result.ok) {
      if (result.error instanceof BmsBlockedError || result.limited) return;
      logger.warn(TAG, `No showtimes for ${item.venue.name} on ${item.date}`, result.error.message);
      lastFetchedAt.set(item.key, clock());
      lastTheatreAt.set(item.key, clock());
      checkedKeys.add(item.key);
      return;
    }
    const showtimes = result.value;
    checkedKeys.add(item.key);
    lastFetchedAt.set(item.key, clock());
    lastTheatreAt.set(item.key, clock());
    availability.learnFromVenue(showtimes, clock());

    const moviesHere = new Set();
    moviesAtLastFetch.set(item.key, moviesHere);
    for (const alert of item.alerts) {
      if (notifiedIds.has(String(alert._id))) continue;
      checkedAlertIds.add(alert._id);
      const cinema = toCinema({ venue: item.venue, region, dateCode, movie: alert.movie, showtimes });
      if (!cinema) continue;
      moviesHere.add(titleKey(alert.movie?.name));
      const found = matchAlert(alert, [cinema]);
      if (found.length === 0) continue;
      notifiedIds.add(String(alert._id));
      matches += found.length;
      try {
        await sendNotification(alert, found);
      } catch (error) {
        logger.error(TAG, `Failed to notify alert ${alert._id}`, error.message);
      }
    }
  }

  for (;;) {
    const tasks = planTasks();
    const free = tasks.filter((task) => task.free);
    let freeChecked = 0;
    for (const task of free) {
      if (stoppedBy) break;
      if (task.kind === "answer") {
        answerTheatre(task.item, task.answer, task.due);
        freeChecked++;
      } else if (task.kind === "backup") {
        await alertFromMovies(task.item, task.answer);
        freeChecked++;
      } else if ((await checkTheatre(task.item, true)) !== false) freeChecked++;
    }
    if (stoppedBy) break;
    if (freeChecked > 0) continue;
    const paid = tasks.filter((task) => !task.free);
    if (paid.length === 0 || !canSpend()) break;
    paid.sort((a, b) => b.score - a.score || a.since - b.since || a.date.localeCompare(b.date));
    let task = null;
    let batch = null;
    for (const candidate of paid) {
      if (candidate.kind !== "byMovie") {
        if (room("venue") <= 0) continue;
        task = candidate;
        break;
      }
      batch = batchFor(candidate, paid);
      if (batch || room("byMovie") > 0) {
        task = candidate;
        break;
      }
    }
    if (!task) break;
    for (const counted of batch || [task]) reasons[counted.reason] = (reasons[counted.reason] || 0) + 1;
    if (batch) await askByMovies(batch);
    else if (task.kind === "byMovie") await askByMovie(task);
    else await checkTheatre(task.item, false);
    if (stoppedBy) break;
  }

  for (const item of items) {
    item.live.forEach((alert, i) => {
      const result = item.results[i];
      if (result.state === availability.CLOSED && clock() - result.checkedAt <= CLOSED_COUNTS_AS_CHECKED_MS) checkedAlertIds.add(alert._id);
    });
  }

  if (checkedAlertIds.size > 0) {
    await Alert.updateMany(
      { _id: { $in: [...checkedAlertIds] }, status: "ACTIVE" },
      { $set: { last_checked_at: new Date() } }
    ).catch((error) => logger.error(TAG, "Failed to update last_checked_at", error.message));
  }

  const pending = new Set(planTasks().filter((task) => task.kind === "venue").map((task) => task.item.key));
  const checked = checkedKeys.size;
  const answered = [...answeredKeys].filter((itemKey) => !processed.has(itemKey)).length;
  const skipped = items.filter((item) => !processed.has(item.key) && !answeredKeys.has(item.key) && !pending.has(item.key)).length;
  const deferred = pending.size;
  const usage = client.usage ? client.usage() : null;
  logger.info(
    TAG,
    `BookMyShow cycle in ${clock() - cycleStart}ms: ${requests}/${budget} requests ` +
      `(${counts.venues} theatres, ${counts.byMovie} by-movie, ${counts.lists} lists), ` +
      `${checked}/${items.length} theatre-days checked (${answered} from by-movie), ${skipped} not open yet, ${deferred} deferred, ${matches} matches` +
      (paced ? `, ${Math.round(client.interval() / 1000)} s apart` : "") +
      (usage ? `, today ${usage.sentToday}/${usage.dailyCap}` : "") +
      (room("venue") <= 0 ? ", theatre requests resting" : "") +
      (stoppedBy ? `, stopped: ${stoppedBy}` : "")
  );

  return {
    success: true,
    requests,
    items: items.length,
    checked,
    answered,
    skipped,
    deferred,
    matches,
    stoppedBy,
    venueRequests: counts.venues,
    byMovieRequests: counts.byMovie,
    listRequests: counts.lists,
    reasons,
  };
}

function resetScanState() {
  lastFetchedAt.clear();
  lastRestingCheckAt.clear();
  lastAnsweredAt.clear();
  lastTheatreAt.clear();
  moviesAtLastFetch.clear();
  firstSeenAt.clear();
  byMovieHealth.failures = 0;
  byMovieHealth.disabledUntil = 0;
  byMovieHealth.batchingDisabledUntil = 0;
  availability.reset();
}

module.exports = scanBmsAlerts;
module.exports.buildWorkItems = buildWorkItems;
module.exports.resetScanState = resetScanState;
module.exports.cycleWindowMs = cycleWindowMs;
module.exports.BMS_SCAN_BUDGET = BMS_SCAN_BUDGET;
module.exports.BMS_SCAN_MINUTES = BMS_SCAN_MINUTES;
module.exports.SAFETY_CHECK_MS = SAFETY_CHECK_MS;
module.exports.GATE_SHARE = GATE_SHARE;
