const { setupTestDB, clearTestDB, teardownTestDB } = require("../setup");

const mockSendByHost = {};
jest.mock("nodemailer", () => ({
  createTransport: jest.fn((options) => ({
    sendMail: jest.fn((message) => {
      const handler = mockSendByHost[options.host];
      return handler ? handler(message) : Promise.resolve({ messageId: "ok" });
    }),
  })),
}));

let mockRedis = null;
jest.mock("../../config/redis", () => ({ getRedis: () => mockRedis }));

const AlertNotification = require("../../models/AlertNotification");
const { sendMail, mailProviders, resetMailer } = require("../../services/mailer");

const PROVIDER_ENV = {
  MAIL_PROVIDERS: "first,second,third",
  MAIL_FROM: "Alerts <alerts@example.com>",
  MAIL_FIRST_HOST: "first.test",
  MAIL_FIRST_DAILY_LIMIT: "3",
  MAIL_FIRST_MONTHLY_LIMIT: "50",
  MAIL_SECOND_HOST: "second.test",
  MAIL_SECOND_DAILY_LIMIT: "2",
  MAIL_THIRD_HOST: "third.test",
  MAIL_THIRD_MONTHLY_LIMIT: "100",
};
const MESSAGE = { to: "fan@example.com", subject: "Tickets open", html: "<p>hi</p>", text: "hi" };
const NOW = new Date("2026-12-03T12:00:00Z");
const HOUR = 3600 * 1000;
const send = (now = NOW) => sendMail(MESSAGE, { now });

function memoryRedis() {
  const store = new Map();
  const value = (key) => (store.has(key) ? store.get(key) : null);
  return {
    store,
    mget: jest.fn(async (...keys) => keys.map(value)),
    set: jest.fn(async (key, count, options) => {
      if (options?.nx && store.has(key)) return null;
      store.set(key, Number(count));
      return "OK";
    }),
    decr: jest.fn(async (key) => {
      store.set(key, (store.get(key) || 0) - 1);
      return store.get(key);
    }),
    eval: jest.fn(async (script, keys, args) => {
      if (args.length === 0) {
        keys.filter((key) => store.has(key)).forEach((key) => store.set(key, store.get(key) + 1));
        return 1;
      }
      const day = (store.get(keys[0]) || 0) + 1;
      const month = (store.get(keys[1]) || 0) + 1;
      store.set(keys[0], day);
      store.set(keys[1], month);
      const [dailyLimit, monthlyLimit] = args.map(Number);
      const previous = args[4] === "1" ? store.get(keys[2]) || 0 : 0;
      if ((dailyLimit > 0 && day + previous > dailyLimit) || (monthlyLimit > 0 && month > monthlyLimit)) {
        store.set(keys[0], day - 1);
        store.set(keys[1], month - 1);
        return 0;
      }
      return day;
    }),
  };
}

const today = () => NOW.toISOString().slice(0, 10);

async function sentEmail(provider, sentAt = new Date(NOW.getTime() - HOUR)) {
  await AlertNotification.create({ alert_id: "alert", channel: "email", status: "sent", sent_at: sentAt, provider });
}

beforeAll(async () => await setupTestDB());
beforeEach(() => {
  Object.assign(process.env, PROVIDER_ENV);
  Object.keys(mockSendByHost).forEach((host) => delete mockSendByHost[host]);
  mockRedis = memoryRedis();
  resetMailer();
});
afterEach(async () => {
  Object.keys(PROVIDER_ENV).forEach((name) => delete process.env[name]);
  await clearTestDB();
});
afterAll(async () => await teardownTestDB());

describe("mail providers", () => {
  test("are read in priority order with their limits", () => {
    expect(mailProviders().map(({ name, host, port, dailyLimit, monthlyLimit }) => ({ name, host, port, dailyLimit, monthlyLimit }))).toEqual([
      { name: "first", host: "first.test", port: 587, dailyLimit: 3, monthlyLimit: 50 },
      { name: "second", host: "second.test", port: 587, dailyLimit: 2, monthlyLimit: 0 },
      { name: "third", host: "third.test", port: 587, dailyLimit: 0, monthlyLimit: 100 },
    ]);
  });

  test("a provider without a host is left out", () => {
    delete process.env.MAIL_SECOND_HOST;
    expect(mailProviders().map((provider) => provider.name)).toEqual(["first", "third"]);
  });

  test("without MAIL_PROVIDERS the old SMTP settings are used with no limit", () => {
    delete process.env.MAIL_PROVIDERS;
    expect(mailProviders()).toEqual([expect.objectContaining({ name: "smtp", host: "localhost", port: 1025, dailyLimit: 0, monthlyLimit: 0 })]);
  });
});

describe("sendMail", () => {
  test("uses the first provider until its daily limit, then the next", async () => {
    const used = [];
    for (let i = 0; i < 6; i++) used.push((await send()).provider);
    expect(used).toEqual(["first", "first", "first", "second", "second", "third"]);
    expect(mockRedis.store.get(`mail:sent:first:${today()}`)).toBe(3);
    expect(mockRedis.store.get(`mail:sent:second:${today()}`)).toBe(2);
  });

  test("the monthly limit is enforced too", async () => {
    await sentEmail("first");
    process.env.MAIL_FIRST_MONTHLY_LIMIT = "1";
    resetMailer();
    expect((await send()).provider).toBe("second");
  });

  test("when Redis has lost the count, today's sent emails are counted from notifications in UTC", async () => {
    await sentEmail("first");
    await sentEmail("first");
    await sentEmail("second");
    await sentEmail("first", new Date(NOW.getTime() - 48 * HOUR));
    await AlertNotification.create({ alert_id: "alert", channel: "email", status: "failed", provider: "first" });
    await AlertNotification.create({ alert_id: "alert", channel: "telegram", status: "sent", sent_at: NOW });

    expect((await send()).provider).toBe("first");
    expect((await send()).provider).toBe("second");
    expect(mockRedis.store.get(`mail:sent:first:${today()}`)).toBe(3);
    expect(mockRedis.store.get(`mail:sent:second:${today()}`)).toBe(2);
  });

  test("emails sent before providers were recorded count against the provider of the old SMTP settings", async () => {
    process.env.SMTP_HOST = "second.test";
    try {
      await sentEmail(null);
      await sentEmail(null);
      await sentEmail(null);
      const used = [];
      for (let i = 0; i < 4; i++) used.push((await send()).provider);
      expect(used).toEqual(["first", "first", "first", "third"]);
    } finally {
      delete process.env.SMTP_HOST;
    }
  });

  test("without old SMTP settings, emails with no provider are not counted", async () => {
    await sentEmail(null);
    await sentEmail(null);
    await sentEmail(null);
    expect((await send()).provider).toBe("first");
  });

  test("a count already in Redis is trusted over the notifications", async () => {
    mockRedis.store.set(`mail:sent:first:${today()}`, 3);
    mockRedis.store.set(`mail:sent:first:${today().slice(0, 7)}`, 3);
    expect((await send()).provider).toBe("second");
  });

  test("without Redis the limits are still enforced from notifications", async () => {
    mockRedis = null;
    await sentEmail("first");
    await sentEmail("first");
    expect((await send()).provider).toBe("first");
  });

  test("when Redis fails, the notifications are counted instead", async () => {
    mockRedis.mget.mockRejectedValue(new Error("connection reset"));
    await sentEmail("first");
    await sentEmail("first");
    await sentEmail("first");
    expect((await send()).provider).toBe("second");
  });

  test("a mail sent while Redis was failing is still added to the Redis count", async () => {
    mockRedis.store.set(`mail:sent:first:${today()}`, 1);
    mockRedis.store.set(`mail:sent:first:${today().slice(0, 7)}`, 1);
    mockRedis.mget.mockRejectedValueOnce(new Error("Redis timed out"));
    await sentEmail("first");
    expect((await send()).provider).toBe("first");
    expect(mockRedis.store.get(`mail:sent:first:${today()}`)).toBe(2);
    expect(mockRedis.store.get(`mail:sent:first:${today().slice(0, 7)}`)).toBe(2);
  });

  test("a mail sent while Redis was failing does not create a count that was never restored", async () => {
    mockRedis.mget.mockRejectedValueOnce(new Error("Redis timed out"));
    expect((await send()).provider).toBe("first");
    expect(mockRedis.store.has(`mail:sent:first:${today()}`)).toBe(false);
  });

  test("without Redis, sends still in flight count toward the limit", async () => {
    mockRedis = null;
    await sentEmail("first");
    await sentEmail("first");
    const used = await Promise.all([send(), send()]);
    expect(used.map((delivery) => delivery.provider).sort()).toEqual(["first", "second"]);
  });

  test("a provider that fails hands the mail to the next one and gets its count back", async () => {
    mockSendByHost["first.test"] = () => Promise.reject(new Error("421 try later"));
    expect((await send()).provider).toBe("second");
    expect(mockRedis.store.get(`mail:sent:first:${today()}`)).toBe(0);
    expect(mockRedis.store.get(`mail:sent:second:${today()}`)).toBe(1);
  });

  test("a provider that failed is tried last for a while, but still tried", async () => {
    mockSendByHost["first.test"] = () => Promise.reject(new Error("timeout"));
    await send();
    delete mockSendByHost["first.test"];
    expect((await send()).provider).toBe("second");

    mockSendByHost["second.test"] = () => Promise.reject(new Error("down"));
    mockSendByHost["third.test"] = () => Promise.reject(new Error("down"));
    expect((await send()).provider).toBe("first");
  });

  test("a rejected recipient does not push the provider down the order", async () => {
    mockSendByHost["first.test"] = () => Promise.reject(Object.assign(new Error("550 no such user"), { code: "EENVELOPE" }));
    await expect(send()).resolves.toEqual({ provider: "second" });
    delete mockSendByHost["first.test"];
    expect((await send()).provider).toBe("first");
  });

  test("the message is sent from the configured address", async () => {
    const nodemailer = require("nodemailer");
    await send();
    const transport = nodemailer.createTransport.mock.results.at(-1).value;
    expect(transport.sendMail).toHaveBeenCalledWith({ from: "Alerts <alerts@example.com>", ...MESSAGE });
  });

  test("when every provider is at its limit the send fails loudly", async () => {
    process.env.MAIL_PROVIDERS = "first,second";
    resetMailer();
    for (let i = 0; i < 5; i++) await send();
    await expect(send()).rejects.toThrow("every mail provider has reached its limit");
  });

  test("when every provider fails the errors are reported", async () => {
    for (const host of ["first.test", "second.test", "third.test"]) mockSendByHost[host] = () => Promise.reject(new Error(`${host} down`));
    await expect(send()).rejects.toThrow(/first: first.test down; second: second.test down; third: third.test down/);
  });

  describe("in the first 5 hours of a UTC day, a provider may not have reset yet", () => {
    const EARLY = new Date("2026-12-03T03:00:00Z");
    const LATE_YESTERDAY = new Date("2026-12-02T22:00:00Z");

    test("yesterday's sends still count toward the daily limit", async () => {
      await sentEmail("first", LATE_YESTERDAY);
      await sentEmail("first", LATE_YESTERDAY);
      const used = [];
      for (let i = 0; i < 3; i++) used.push((await send(EARLY)).provider);
      expect(used).toEqual(["first", "second", "second"]);
    });

    test("after 5 hours only today's sends count", async () => {
      await sentEmail("first", LATE_YESTERDAY);
      await sentEmail("first", LATE_YESTERDAY);
      const used = [];
      for (let i = 0; i < 4; i++) used.push((await send(new Date("2026-12-03T05:00:00Z"))).provider);
      expect(used).toEqual(["first", "first", "first", "second"]);
    });

    test("the count shown and stored is still today's UTC count", async () => {
      await sentEmail("first", LATE_YESTERDAY);
      await send(EARLY);
      expect(mockRedis.store.get("mail:sent:first:2026-12-03")).toBe(1);
      expect(mockRedis.store.get("mail:sent:first:2026-12-02")).toBe(1);
    });

    test("without Redis, yesterday's sends are counted from notifications", async () => {
      mockRedis = null;
      await sentEmail("first", LATE_YESTERDAY);
      await sentEmail("first", LATE_YESTERDAY);
      await sentEmail("first", new Date("2026-12-03T01:00:00Z"));
      expect((await send(EARLY)).provider).toBe("second");
    });

    test("a provider with only a monthly limit is not held back", async () => {
      process.env.MAIL_PROVIDERS = "third";
      resetMailer();
      await sentEmail("third", LATE_YESTERDAY);
      expect((await send(EARLY)).provider).toBe("third");
    });
  });
});
