const { titleKey } = require("./bmsShowtimes");

const OPEN = "open";
const CLOSED = "closed";
const UNKNOWN = "unknown";

const EVENT_REFRESH_MS = 5 * 60 * 1000;
const EVENT_MAX_AGE_MS = 2 * 3600 * 1000;
const LIST_REFRESH_MS = 30 * 60 * 1000;
const CODE_TTL_MS = 7 * 24 * 3600 * 1000;
const SESSIONS_MAX_AGE_MS = 3 * 60 * 1000;

const codesByTitle = new Map();
const codeLanguages = new Map();
const codeInfo = new Map();
const variantSets = new Map();
const regionVariants = new Map();
const eventStates = new Map();
const presence = new Map();
const listsFetchedAt = new Map();

const key = (...parts) => parts.join("|");

function learnCode(title, eventCode, now, language = null) {
  const movieKey = titleKey(title);
  if (!movieKey || !/^ET\d+$/.test(String(eventCode || ""))) return;
  if (!codesByTitle.has(movieKey)) codesByTitle.set(movieKey, new Map());
  codesByTitle.get(movieKey).set(String(eventCode), now);
  if (language) codeLanguages.set(String(eventCode), String(language));
}

function learnFromList(movies, now) {
  for (const movie of movies || []) learnCode(movie.title, movie.eventCode, now);
}

function learnFromVenue(showtimes, now) {
  for (const event of showtimes?.events || []) {
    for (const { child } of event.variants || []) {
      learnCode(event.title, child?.EventCode, now, child?.EventLanguage);
      if (/^ET\d+$/.test(String(child?.EventCode || ""))) {
        codeInfo.set(String(child.EventCode), { EventCode: child.EventCode, EventLanguage: child.EventLanguage, EventDimension: child.EventDimension });
      }
    }
  }
}

function listDue(region, kind, now) {
  return now - (listsFetchedAt.get(key(region, kind)) || 0) >= LIST_REFRESH_MS;
}

function markListFetched(region, kind, now) {
  listsFetchedAt.set(key(region, kind), now);
}

function recordEvent(region, movieKey, eventCode, requestedDate, parsed, now) {
  if (!parsed) return;
  eventStates.set(key(region, eventCode), { at: now, noShows: parsed.noShows, dates: parsed.dates });
  if (parsed.noShows) return;

  if (parsed.title) learnCode(parsed.title, eventCode, now);
  if (movieKey) learnCode(movieKey, eventCode, now);
  if (parsed.variants.length > 0) {
    const codes = new Set(parsed.variants.map((variant) => variant.eventCode));
    codes.add(eventCode);
    for (const variant of parsed.variants) {
      if (movieKey) learnCode(movieKey, variant.eventCode, now);
      if (parsed.title) learnCode(parsed.title, variant.eventCode, now);
    }
    if (movieKey) regionVariants.set(key(region, movieKey), { at: now, codes });
  }

  if (parsed.date) {
    setPresence(key(region, eventCode, parsed.date), parsed.venues, now, parsed.shows);
    if (movieKey) {
      const codes = parsed.variants.length > 0 ? parsed.variants.map((variant) => variant.eventCode) : [eventCode];
      variantSets.set(key(region, movieKey, parsed.date), { at: now, codes: new Set([...codes, eventCode]) });
    }
  }
  // BookMyShow answers with its earliest open date when the asked date has no shows for this variant.
  if (requestedDate && parsed.date && parsed.date !== requestedDate && dateState(parsed.dates, requestedDate) !== OPEN) {
    setPresence(key(region, eventCode, requestedDate), [], now, {});
  }
}

function setPresence(presenceKey, venueCodes, now, shows = null) {
  const previous = presence.get(presenceKey);
  const venues = new Map();
  for (const venueCode of venueCodes) venues.set(venueCode, previous?.venues.get(venueCode) ?? now);
  presence.set(presenceKey, { at: now, venues, shows });
}

function notShowingYet(region, movieKey, now) {
  const codes = codesFor(region, movieKey, now);
  return codes.length > 0 && codes.every((code) => {
    const event = eventStates.get(key(region, code));
    return event && now - event.at <= EVENT_MAX_AGE_MS && event.noShows;
  });
}

function codesFor(region, movieKey, now) {
  const codes = new Set();
  for (const [code, seenAt] of codesByTitle.get(movieKey) || []) {
    if (now - seenAt <= CODE_TTL_MS) codes.add(code);
  }
  const variants = regionVariants.get(key(region, movieKey));
  if (variants && now - variants.at <= EVENT_MAX_AGE_MS) variants.codes.forEach((code) => codes.add(code));
  return [...codes].sort();
}

function dateState(dates, date) {
  if (!dates || dates.length === 0) return UNKNOWN;
  const day = dates.find((entry) => entry.code === date);
  if (day) return day.open ? OPEN : CLOSED;
  if (date < dates[0].code && dates[0].open) return CLOSED;
  return UNKNOWN;
}

function evaluate({ region, movieName, venueCode, date, languages = [], now }) {
  const movieKey = titleKey(movieName);
  if (!movieKey) return { state: UNKNOWN, needs: [], basis: [], reason: "no title" };
  const codes = codesFor(region, movieKey, now);
  if (codes.length === 0) return { state: UNKNOWN, needs: [], basis: [], reason: "movie code unknown" };

  const wanted = (languages || []).map((language) => String(language).toLowerCase());
  const accepts = (code) => {
    const language = codeLanguages.get(code);
    return wanted.length === 0 || !language || wanted.includes(language.toLowerCase());
  };

  const needs = [];
  const basis = [];
  let reason = "not at this theatre";
  let discovery = null;
  for (const code of codes) {
    const event = eventStates.get(key(region, code));
    const eventFresh = event && now - event.at <= EVENT_MAX_AGE_MS;
    if (!accepts(code)) {
      if (eventFresh) basis.push({ code, date: null, at: event.at });
      else discovery = discovery || code;
      continue;
    }
    const answer = presence.get(key(region, code, date));
    if (answer && now - answer.at <= EVENT_MAX_AGE_MS) {
      if (answer.venues.has(venueCode)) return { state: OPEN, needs: [], basis: [], openedAt: answer.venues.get(venueCode) };
      basis.push({ code, date, at: answer.at });
      continue;
    }
    if (eventFresh && event.noShows) {
      basis.push({ code, date: null, at: event.at });
      reason = "no shows in the region yet";
      continue;
    }
    if (eventFresh && dateState(event.dates, date) === CLOSED) {
      basis.push({ code, date: null, at: event.at });
      reason = "date not open yet";
      continue;
    }
    needs.push(code);
  }
  if (needs.length > 0) return { state: UNKNOWN, needs, basis, reason: "needs a by-movie check" };
  if (basis.length === 0 || discovery) {
    return { state: UNKNOWN, needs: discovery ? [discovery] : [], basis, reason: "language not open yet" };
  }
  return { state: CLOSED, needs: [], basis, checkedAt: Math.min(...basis.map((entry) => entry.at)), reason };
}

function byMovieView({ region, movieName, venueCode, date, languages = [], now, newerThan = 0 }) {
  const movieKey = titleKey(movieName);
  if (!movieKey) return null;
  const listed = variantSets.get(key(region, movieKey, date));
  if (!listed || now - listed.at > EVENT_MAX_AGE_MS) return null;
  const fresh = (at) => at > newerThan && now - at <= SESSIONS_MAX_AGE_MS;

  const wanted = (languages || []).map((language) => String(language).toLowerCase());
  const missing = [];
  const variants = [];
  let latest = listed.at;
  for (const code of [...new Set([...listed.codes, ...codesFor(region, movieKey, now)])].sort()) {
    const info = codeInfo.get(code);
    if (wanted.length > 0 && info?.EventLanguage && !wanted.includes(String(info.EventLanguage).toLowerCase())) continue;
    const answer = presence.get(key(region, code, date));
    if (answer && now - answer.at <= EVENT_MAX_AGE_MS) {
      if (!answer.shows) return null;
      if (answer.venues.has(venueCode) && !info) return null;
    }
    if (answer && fresh(answer.at)) {
      latest = Math.max(latest, answer.at);
      if (!answer.venues.has(venueCode)) continue;
      const shows = answer.shows[venueCode];
      if (!shows || shows.length === 0) return null;
      variants.push({ child: info, shows });
      continue;
    }
    const event = eventStates.get(key(region, code));
    if (event && fresh(event.at) && (event.noShows || dateState(event.dates, date) === CLOSED)) {
      latest = Math.max(latest, event.at);
      continue;
    }
    missing.push(code);
  }
  if (missing.length === 0 && !fresh(listed.at)) missing.push([...listed.codes].sort()[0]);
  return {
    missing,
    at: latest,
    event: missing.length === 0 && variants.length > 0 ? { title: movieName, eventGroup: null, variants } : null,
  };
}

function isStale(result, now) {
  return result.state === CLOSED && now - result.checkedAt >= EVENT_REFRESH_MS;
}

function prune(now) {
  for (const [movieKey, codes] of codesByTitle) {
    for (const [code, seenAt] of codes) if (now - seenAt > CODE_TTL_MS) codes.delete(code);
    if (codes.size === 0) codesByTitle.delete(movieKey);
  }
  const liveCodes = new Set([...codesByTitle.values()].flatMap((codes) => [...codes.keys()]));
  for (const map of [codeLanguages, codeInfo]) {
    for (const code of map.keys()) if (!liveCodes.has(code)) map.delete(code);
  }
  for (const map of [regionVariants, eventStates, presence, variantSets]) {
    for (const [entryKey, entry] of map) if (now - entry.at > EVENT_MAX_AGE_MS) map.delete(entryKey);
  }
  for (const [entryKey, at] of listsFetchedAt) if (now - at > LIST_REFRESH_MS * 4) listsFetchedAt.delete(entryKey);
}

function reset() {
  for (const map of [codesByTitle, codeLanguages, codeInfo, regionVariants, eventStates, presence, variantSets, listsFetchedAt]) map.clear();
}

module.exports = {
  OPEN, CLOSED, UNKNOWN,
  EVENT_REFRESH_MS, EVENT_MAX_AGE_MS, LIST_REFRESH_MS, CODE_TTL_MS, SESSIONS_MAX_AGE_MS,
  learnCode, learnFromList, learnFromVenue, listDue, markListFetched,
  recordEvent, codesFor, notShowingYet, dateState, evaluate, byMovieView, isStale, prune, reset,
};
