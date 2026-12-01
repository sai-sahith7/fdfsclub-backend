const Alert = require("../models/Alert");
const City = require("../models/City");
const Venue = require("../models/Venue");
const bmsClient = require("../clients/bmsClient");
const { BmsBlockedError } = require("../clients/bmsClient");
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

const BMS_SCAN_BUDGET = envInt("BMS_SCAN_BUDGET", 40);
const BMS_SCAN_MINUTES = [3, 9, 13, 19, 23, 29, 33, 39, 43, 49, 53, 59];
const CYCLE_MARGIN_MS = 30 * 1000;
const MIN_CYCLE_WINDOW_MS = 60 * 1000;
const GATE_SHARE = 0.7;
const SAFETY_CHECK_MS = 60 * 60 * 1000;
const BY_MOVIE_FAILURE_LIMIT = 3;
const BY_MOVIE_COOLDOWN_MS = 60 * 60 * 1000;
const MIN_RECHECK_MS = 4 * 60 * 1000;
const OPEN_RECHECK_MS = 15 * 60 * 1000;
// BookMyShow's CDN serves copies up to ~5 min old, so a fetch this soon after opening may predate it.
const CDN_MAX_AGE_MS = 5 * 60 * 1000;
const CLOSED_COUNTS_AS_CHECKED_MS = 15 * 60 * 1000;
const PICKED_BONUS = 5;
const AGE_SCORE_CAP = 40;
const VENUE_SCAN_PROJECTION = "_id name address city_name location bms_venue_code";

const lastFetchedAt = new Map();
const firstSeenAt = new Map();
const moviesAtLastFetch = new Map();
const byMovieHealth = { failures: 0, disabledUntil: 0 };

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
  const alerts = await Alert.find({ status: "ACTIVE", expires_at: { $gt: now }, alert_date: { $gte: today } })
    .select(Alert.SCAN_PROJECTION)
    .lean();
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
      return { ok: false, error };
    }
  }

  const seenKeys = new Set(items.map((item) => item.key));
  for (const map of [firstSeenAt, lastFetchedAt, moviesAtLastFetch]) {
    for (const itemKey of map.keys()) if (!seenKeys.has(itemKey)) map.delete(itemKey);
  }
  for (const item of items) if (!firstSeenAt.has(item.key)) firstSeenAt.set(item.key, cycleStart);
  availability.prune(cycleStart);

  let gating = typeof client.getEventShowtimes === "function" && clock() >= byMovieHealth.disabledUntil;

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
        if (counts.lists + counts.byMovie >= gateCap || !canSpend()) break;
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
  const askedMovies = new Set();
  const worthAsking = (count, directCost, group) =>
    count < directCost || (count === directCost && !askedMovies.has(`${group.region.code}|${group.movieKey}`));
  const failedGroups = new Set();
  let matches = 0;
  let checked = 0;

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
            now: clock(),
          })
        : { state: availability.UNKNOWN, needs: [], basis: [] }
    );
    item.state = item.results.reduce((best, result) => (RANK[result.state] > RANK[best] ? result.state : best), availability.CLOSED);
    const open = item.live.filter((alert, i) => item.results[i].state === availability.OPEN);
    item.openedAt = Math.max(0, ...item.results.filter((result) => result.state === availability.OPEN).map((result) => result.openedAt));
    item.openMovies = new Set(open.map((alert) => titleKey(alert.movie?.name)));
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

    for (const item of items) {
      if (item.live.length === 0 || processed.has(item.key)) continue;
      const last = lastFetchedAt.get(item.key) || 0;
      const fresh = cachedItem(item);
      const recent = now - last < MIN_RECHECK_MS;
      let score = null;
      let reason = "cached";
      if (item.state === availability.OPEN) {
        if (item.openedAt > last) [score, reason] = [100, "theatre:opened"];
        else if (
          [...item.openMovies].some((movieKey) => !moviesAtLastFetch.get(item.key)?.has(movieKey)) &&
          last < item.openedAt + CDN_MAX_AGE_MS &&
          now >= item.openedAt + CDN_MAX_AGE_MS
        ) {
          [score, reason] = [95, "theatre:opened-confirm"];
        }
        else if (now - last >= OPEN_RECHECK_MS) [score, reason] = [40 + ageMinutes(last), "theatre:open-recheck"];
      } else if (item.state === availability.UNKNOWN) {
        if (!last) [score, reason] = [85, "theatre:first"];
        else if (!recent) [score, reason] = [40 + ageMinutes(last), "theatre:unknown-recheck"];
      } else if (forced.has(item) && !recent) {
        [score, reason] = [forced.get(item), "theatre:instead-of-movie"];
      } else if (now - (last || firstSeenAt.get(item.key)) >= SAFETY_CHECK_MS) {
        [score, reason] = [20 + ageMinutes(last || firstSeenAt.get(item.key)), "theatre:safety"];
      }
      if (score == null && !fresh) continue;
      tasks.push({ kind: "venue", reason, item, date: dateCodeOf(item), since: last || firstSeenAt.get(item.key), free: fresh, score: (score ?? 0) + bonus(item) });
    }
    return tasks;
  }

  async function askByMovie(task) {
    const { group, code, date } = task;
    asked.add(`${group.region.code}|${code}|${date}`);
    askedMovies.add(`${group.region.code}|${group.movieKey}`);
    const result = await spend("byMovie", () => client.getEventShowtimes(code, group.region.code, date));
    if (stoppedBy) return;
    if (result.ok && result.value) {
      availability.recordEvent(group.region.code, group.movieKey, code, date, result.value, clock());
      byMovieHealth.failures = 0;
      return;
    }
    failedGroups.add(group.key);
    byMovieHealth.failures++;
    logger.warn(TAG, `By-movie check failed for ${code} in ${group.region.slug} on ${date}`, result.error?.message || "response not understood");
    if (byMovieHealth.failures >= BY_MOVIE_FAILURE_LIMIT) {
      byMovieHealth.disabledUntil = clock() + BY_MOVIE_COOLDOWN_MS;
      byMovieHealth.failures = 0;
      gating = false;
      logger.warn(TAG, `By-movie checks keep failing, checking theatres directly for ${BY_MOVIE_COOLDOWN_MS / 60000} min`);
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
      if (result.error instanceof BmsBlockedError) return;
      logger.warn(TAG, `No showtimes for ${item.venue.name} on ${item.date}`, result.error.message);
      lastFetchedAt.set(item.key, clock());
      checked++;
      return;
    }
    const showtimes = result.value;
    checked++;
    lastFetchedAt.set(item.key, clock());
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
    const free = tasks.filter((task) => task.kind === "venue" && task.free);
    let freeChecked = 0;
    for (const task of free) {
      if (stoppedBy) break;
      if ((await checkTheatre(task.item, true)) !== false) freeChecked++;
    }
    if (stoppedBy) break;
    if (freeChecked > 0) continue;
    const paid = tasks.filter((task) => !(task.kind === "venue" && task.free));
    if (paid.length === 0 || !canSpend()) break;
    paid.sort((a, b) => b.score - a.score || a.since - b.since || a.date.localeCompare(b.date));
    const task = paid[0];
    reasons[task.reason] = (reasons[task.reason] || 0) + 1;
    if (task.kind === "byMovie") await askByMovie(task);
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
  const skipped = items.filter((item) => !processed.has(item.key) && !pending.has(item.key)).length;
  const deferred = pending.size;
  const usage = client.usage ? client.usage() : null;
  logger.info(
    TAG,
    `BookMyShow cycle in ${clock() - cycleStart}ms: ${requests}/${budget} requests ` +
      `(${counts.venues} theatres, ${counts.byMovie} by-movie, ${counts.lists} lists), ` +
      `${checked}/${items.length} theatre-days checked, ${skipped} not open yet, ${deferred} deferred, ${matches} matches` +
      (paced ? `, ${Math.round(client.interval() / 1000)} s apart` : "") +
      (usage ? `, today ${usage.sentToday}/${usage.dailyCap}` : "") +
      (stoppedBy ? `, stopped: ${stoppedBy}` : "")
  );

  return {
    success: true,
    requests,
    items: items.length,
    checked,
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
  moviesAtLastFetch.clear();
  firstSeenAt.clear();
  byMovieHealth.failures = 0;
  byMovieHealth.disabledUntil = 0;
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
