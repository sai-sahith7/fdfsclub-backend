const nodemailer = require("nodemailer");
const AlertNotification = require("../models/AlertNotification");
const { getRedis } = require("../config/redis");
const logger = require("../utils/logger");
const { APP_NAME } = require("../constants/appConstants");

const TAG = "Mailer";
const REDIS_TIMEOUT_MS = 1500;
const FAILURE_COOLDOWN_MS = 10 * 60 * 1000;
const DAY_TTL_SECONDS = 2 * 24 * 3600;
const MONTH_TTL_SECONDS = 32 * 24 * 3600;

const RESERVE_SCRIPT = `
local day = redis.call("INCR", KEYS[1])
local month = redis.call("INCR", KEYS[2])
if redis.call("TTL", KEYS[1]) < 0 then redis.call("EXPIRE", KEYS[1], ARGV[3]) end
if redis.call("TTL", KEYS[2]) < 0 then redis.call("EXPIRE", KEYS[2], ARGV[4]) end
local dailyLimit = tonumber(ARGV[1])
local monthlyLimit = tonumber(ARGV[2])
if (dailyLimit > 0 and day > dailyLimit) or (monthlyLimit > 0 and month > monthlyLimit) then
  redis.call("DECR", KEYS[1])
  redis.call("DECR", KEYS[2])
  return 0
end
return day
`;

let providers = null;
const transports = new Map();
const cooldownUntil = new Map();
const inFlight = new Map();

function limitFrom(name) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function loadProviders() {
  const defaultFrom = process.env.MAIL_FROM || process.env.EMAIL_FROM || `"${APP_NAME} Alerts" <alerts@localhost>`;
  const names = String(process.env.MAIL_PROVIDERS || "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  if (names.length === 0) {
    return [{
      name: "smtp",
      host: process.env.SMTP_HOST || "localhost",
      port: Number(process.env.SMTP_PORT) || 1025,
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
      from: defaultFrom,
      dailyLimit: 0,
      monthlyLimit: 0,
    }];
  }
  const loaded = [];
  for (const name of [...new Set(names)]) {
    const prefix = `MAIL_${name.toUpperCase()}_`;
    if (!process.env[`${prefix}HOST`]) {
      logger.warn(TAG, `${prefix}HOST is not set, ${name} will not be used`);
      continue;
    }
    loaded.push({
      name,
      host: process.env[`${prefix}HOST`],
      port: Number(process.env[`${prefix}PORT`]) || 587,
      user: process.env[`${prefix}USER`],
      pass: process.env[`${prefix}PASS`],
      from: process.env[`${prefix}FROM`] || defaultFrom,
      dailyLimit: limitFrom(`${prefix}DAILY_LIMIT`),
      monthlyLimit: limitFrom(`${prefix}MONTHLY_LIMIT`),
    });
  }
  if (loaded.length === 0) throw new Error("MAIL_PROVIDERS lists no provider with a host");
  return loaded;
}

function mailProviders() {
  if (!providers) {
    providers = loadProviders();
    const limits = (provider) => [provider.dailyLimit && `${provider.dailyLimit}/day`, provider.monthlyLimit && `${provider.monthlyLimit}/month`].filter(Boolean).join(", ") || "no limit";
    logger.info(TAG, `Mail providers in order: ${providers.map((provider) => `${provider.name} (${limits(provider)})`).join(", ")}`);
  }
  return providers;
}

function transportFor(provider) {
  if (!transports.has(provider.name)) {
    transports.set(provider.name, nodemailer.createTransport({
      host: provider.host,
      port: provider.port,
      secure: provider.port === 465,
      auth: provider.user ? { user: provider.user, pass: provider.pass } : undefined,
    }));
  }
  return transports.get(provider.name);
}

function periods(now) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  return {
    dayKey: now.toISOString().slice(0, 10),
    monthKey: now.toISOString().slice(0, 7),
    dayStart: new Date(Date.UTC(year, month, day)),
    dayEnd: new Date(Date.UTC(year, month, day + 1)),
    monthStart: new Date(Date.UTC(year, month, 1)),
    monthEnd: new Date(Date.UTC(year, month + 1, 1)),
  };
}

function sentByProvider(provider, from, to) {
  const unattributed = Boolean(process.env.SMTP_HOST) && provider.host === process.env.SMTP_HOST;
  return AlertNotification.countDocuments({
    channel: "email",
    status: "sent",
    sent_at: { $gte: from, $lt: to },
    provider: unattributed ? { $in: [provider.name, null] } : provider.name,
  });
}

async function withTimeout(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Redis timed out")), REDIS_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function reserveInRedis(redis, provider, now) {
  const period = periods(now);
  const keys = [`mail:sent:${provider.name}:${period.dayKey}`, `mail:sent:${provider.name}:${period.monthKey}`];
  const [day, month] = await withTimeout(redis.mget(...keys));
  if (day == null) {
    const count = await sentByProvider(provider, period.dayStart, period.dayEnd);
    await withTimeout(redis.set(keys[0], count, { nx: true, ex: DAY_TTL_SECONDS }));
    logger.info(TAG, `${provider.name} count for ${period.dayKey} was not in Redis, restored ${count} from notifications`);
  }
  if (month == null) {
    const count = await sentByProvider(provider, period.monthStart, period.monthEnd);
    await withTimeout(redis.set(keys[1], count, { nx: true, ex: MONTH_TTL_SECONDS }));
    logger.info(TAG, `${provider.name} count for ${period.monthKey} was not in Redis, restored ${count} from notifications`);
  }
  const sentToday = Number(await withTimeout(redis.eval(
    RESERVE_SCRIPT,
    keys,
    [String(provider.dailyLimit), String(provider.monthlyLimit), String(DAY_TTL_SECONDS), String(MONTH_TTL_SECONDS)]
  )));
  if (sentToday === 0) return null;
  return {
    sentToday,
    release: () => withTimeout(Promise.all(keys.map((key) => redis.decr(key)))).catch((error) =>
      logger.warn(TAG, `Could not give back a ${provider.name} mail count`, error.message)
    ),
  };
}

async function reserveFromNotifications(provider, now) {
  const period = periods(now);
  const pending = inFlight.get(provider.name) || 0;
  inFlight.set(provider.name, pending + 1);
  let released = false;
  const done = () => {
    if (released) return;
    released = true;
    inFlight.set(provider.name, Math.max(0, (inFlight.get(provider.name) || 1) - 1));
  };
  let day;
  let month;
  try {
    [day, month] = await Promise.all([
      sentByProvider(provider, period.dayStart, period.dayEnd),
      sentByProvider(provider, period.monthStart, period.monthEnd),
    ]);
  } catch (error) {
    done();
    throw error;
  }
  if ((provider.dailyLimit > 0 && day + pending >= provider.dailyLimit) || (provider.monthlyLimit > 0 && month + pending >= provider.monthlyLimit)) {
    done();
    return null;
  }
  return { sentToday: day + pending + 1, release: async () => done(), settle: done };
}

async function reserve(provider, now) {
  if (!provider.dailyLimit && !provider.monthlyLimit) return { sentToday: null, release: async () => {} };
  const redis = getRedis();
  if (redis) {
    try {
      return await reserveInRedis(redis, provider, now);
    } catch (error) {
      logger.warn(TAG, `Mail counts unavailable in Redis, counting ${provider.name} from notifications`, error.message);
    }
  }
  return reserveFromNotifications(provider, now);
}

function inPriorityOrder() {
  const now = Date.now();
  const all = mailProviders();
  const ready = all.filter((provider) => (cooldownUntil.get(provider.name) || 0) <= now);
  return [...ready, ...all.filter((provider) => !ready.includes(provider))];
}

async function sendMail(message) {
  const now = new Date();
  const failures = [];
  for (const provider of inPriorityOrder()) {
    let slot;
    try {
      slot = await reserve(provider, now);
    } catch (error) {
      failures.push(`${provider.name}: could not count sent mails, ${error.message}`);
      logger.warn(TAG, `Could not count mails sent through ${provider.name}, trying the next provider`, error.message);
      continue;
    }
    if (!slot) continue;
    try {
      await transportFor(provider).sendMail({ from: provider.from, ...message });
      cooldownUntil.delete(provider.name);
      if (slot.settle) setTimeout(slot.settle, 60 * 1000).unref();
      const usage = slot.sentToday == null ? "" : ` (${slot.sentToday}/${provider.dailyLimit || "∞"} today)`;
      logger.info(TAG, `Sent mail to ${message.to} via ${provider.name}${usage}`);
      return { provider: provider.name };
    } catch (error) {
      await slot.release();
      if (error.code !== "EENVELOPE") cooldownUntil.set(provider.name, Date.now() + FAILURE_COOLDOWN_MS);
      failures.push(`${provider.name}: ${error.message}`);
      logger.warn(TAG, `${provider.name} could not send mail to ${message.to}, trying the next provider`, error.message);
    }
  }
  const reason = failures.length > 0 ? `every mail provider failed (${failures.join("; ")})` : "every mail provider has reached its limit";
  logger.error(TAG, `Mail to ${message.to} not sent: ${reason}`);
  throw new Error(`Mail not sent: ${reason}`);
}

function resetMailer() {
  providers = null;
  transports.clear();
  cooldownUntil.clear();
  inFlight.clear();
}

module.exports = { sendMail, mailProviders, resetMailer };
