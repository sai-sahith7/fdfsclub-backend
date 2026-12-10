const City = require("../models/City");
const Movie = require("../models/Movie");
const MovieFormat = require("../models/MovieFormat");
const MovieLanguage = require("../models/MovieLanguage");
const districtClient = require("../clients/districtClient");
const logger = require("../utils/logger");
const { dedupeIgnoreCase } = require("../utils/normalize");

const TAG = "SyncMovies";

function catalogUpsert(field, name) {
  return { updateOne: { filter: { [field]: name }, update: { $set: { [field]: name } }, upsert: true } };
}

function writeErrorsOf(error) {
  if (Array.isArray(error.writeErrors)) return error.writeErrors;
  return error.writeErrors ? [error.writeErrors] : [];
}

const landed = (result) => (result ? result.matchedCount + result.upsertedCount : 0);

async function upsertAll(Model, ops, describe) {
  if (ops.length === 0) return 0;
  try {
    return landed(await Model.bulkWrite(ops, { ordered: false, throwOnValidationError: true }));
  } catch (error) {
    // Some entries failed validation; the valid ones were still written.
    if (error.name === "MongooseBulkWriteError") {
      (error.results || []).forEach((result, i) => {
        if (result instanceof Error) logger.error(TAG, `Failed to upsert ${describe(i)}`, result.message);
      });
      return landed(error.rawResult);
    }
    for (const validationError of error.mongoose?.validationErrors || []) {
      logger.error(TAG, "Failed to upsert an entry", validationError.message);
    }
    const writeErrors = writeErrorsOf(error);
    if (writeErrors.length === 0) {
      logger.error(TAG, `Failed to upsert ${describe(null)}`, error.message);
      return 0;
    }
    // A duplicate key means a parallel sync inserted the same row first.
    const real = writeErrors.filter((writeError) => writeError.code !== 11000);
    for (const writeError of real) {
      logger.error(TAG, `Failed to upsert ${describe(null)}`, writeError.errmsg || error.message);
    }
    return error.result ? landed(error.result) : ops.length - writeErrors.length;
  }
}

async function syncMoviesForCity(city) {
  logger.info(TAG, `Syncing movies for ${city.name} (ID: ${city._id})...`);

  let groupedMovies;
  try {
    groupedMovies = await districtClient.getGroupedMovies(city.name);
  } catch (error) {
    logger.error(TAG, `Failed to fetch movies for ${city.name}`, error.message);
    return { success: false, error: error.message };
  }

  if (!groupedMovies || groupedMovies.length === 0) {
    logger.warn(TAG, `No movies returned for ${city.name}`);
    return { success: true, movies: 0 };
  }

  logger.info(TAG, `Fetched ${groupedMovies.length} grouped movies for ${city.name}`);

  const movies = groupedMovies.filter((gm) => gm.contentId > 0);
  let existingById;
  try {
    const contentIds = [...new Set(movies.map((gm) => Number(gm.contentId)))];
    const rows = await Movie.find({ contentId: { $in: contentIds } })
      .select("contentId frmtids extras.language_variants extras.screen_formats language_format_map release_date_locked")
      .lean();
    existingById = new Map(rows.map((row) => [row.contentId, row]));
  } catch (error) {
    logger.error(TAG, `Failed to load existing movies for ${city.name}`, error.message);
    return { success: false, error: error.message };
  }

  const movieOps = new Map();
  const formatNames = new Set();
  const languageNames = new Set();

  for (const gm of movies) {
    const allFrmtids = new Set();
    const allLanguages = new Set();
    const allFormatNames = new Set();

    for (const lg of gm.languageGroups || []) {
      if (lg.language) allLanguages.add(lg.language);
      if (lg.fmtGrpId) allFrmtids.add(lg.fmtGrpId);

      for (const sf of lg.screenFormats || []) {
        if (sf.movieCode) allFrmtids.add(sf.movieCode);
        if (sf.screenFormat) allFormatNames.add(sf.screenFormat);
      }
    }

    for (const screenFormat of gm.allScreenFormats || []) {
      if (screenFormat) allFormatNames.add(screenFormat);
    }

    const screenFormats = dedupeIgnoreCase(Array.from(allFormatNames));
    const languages = dedupeIgnoreCase(Array.from(allLanguages));
    screenFormats.forEach((name) => formatNames.add(name));
    languages.forEach((name) => languageNames.add(name));

    const langFormatMap = {};
    for (const lg of gm.languageGroups || []) {
      for (const sf of lg.screenFormats || []) {
        if (sf.movieCode && lg.language) {
          langFormatMap[sf.movieCode] = lg.language;
        }
      }
    }

    // Merge onto what is stored, and onto earlier entries for the same movie in this response.
    const key = Number(gm.contentId);
    const existing = existingById.get(key);
    const merged = {
      contentId: key,
      release_date_locked: Boolean(existing?.release_date_locked),
      frmtids: [...new Set([...(existing?.frmtids || []), ...allFrmtids])],
      extras: {
        language_variants: dedupeIgnoreCase([...(existing?.extras?.language_variants || []), ...languages]),
        screen_formats: dedupeIgnoreCase([...(existing?.extras?.screen_formats || []), ...screenFormats]),
      },
      language_format_map: { ...(existing?.language_format_map || {}), ...langFormatMap },
    };
    existingById.set(key, merged);

    movieOps.set(key, {
      updateOne: {
        filter: { contentId: gm.contentId },
        update: {
          $set: {
            name: gm.name,
            image_url: gm.posterUrl || null,
            runtime_minutes: gm.duration || null,
            censor: gm.censor || null,
            frmtids: merged.frmtids,
            ...(merged.release_date_locked ? {} : { release_date: gm.releaseDate || null }),
            booking_status: gm.bookingStatus || null,
            "extras.genres": gm.genres || [],
            "extras.language_variants": merged.extras.language_variants,
            "extras.screen_formats": merged.extras.screen_formats,
            language_format_map: merged.language_format_map,
            last_seen_active_at: new Date(),
          },
          $setOnInsert: { contentId: gm.contentId },
        },
        upsert: true,
      },
    });
  }

  const ops = [...movieOps.values()];
  const movieCount = await upsertAll(Movie, ops, (i) => {
    if (i == null) return `movies for ${city.name}`;
    const { filter, update } = ops[i].updateOne;
    return `movie ${update.$set.name} (${filter.contentId})`;
  });
  const formatList = [...formatNames];
  const formatCount = await upsertAll(
    MovieFormat,
    formatList.map((name) => catalogUpsert("format_name", name)),
    (i) => (i == null ? "formats" : `format ${formatList[i]}`)
  );
  const languageList = [...languageNames];
  const languageCount = await upsertAll(
    MovieLanguage,
    languageList.map((name) => catalogUpsert("language_name", name)),
    (i) => (i == null ? "languages" : `language ${languageList[i]}`)
  );

  try {
    await City.findOneAndUpdate(
      { _id: city._id },
      { $set: { last_movie_sync_at: new Date() } }
    );
  } catch (error) {
    logger.error(TAG, `Failed to update last_movie_sync_at for ${city.name}`, error.message);
  }

  logger.info(
    TAG,
    `${city.name}: ${movieCount} movies, ${formatCount} formats, ${languageCount} languages`
  );
  return { success: true, movies: movieCount, formats: formatCount };
}

async function syncMovies() {
  logger.info(TAG, "Starting movie sync for all active cities...");

  const cities = await City.find({ is_active: true });
  logger.info(TAG, `Found ${cities.length} active cities`);

  let totalMovies = 0;

  for (const city of cities) {
    try {
      const result = await syncMoviesForCity(city);
      if (result.success) totalMovies += result.movies;

      await new Promise((r) => setTimeout(r, 200));
    } catch (error) {
      logger.error(TAG, `Unexpected error syncing ${city.name}`, error.message);
    }
  }

  logger.info(TAG, `Movie sync complete. ${totalMovies} movies processed across ${cities.length} cities.`);
  return { success: true, totalMovies, cities: cities.length };
}

module.exports = syncMovies;
module.exports.syncMoviesForCity = syncMoviesForCity;
