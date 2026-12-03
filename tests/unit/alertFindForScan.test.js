const { setupTestDB, clearTestDB, teardownTestDB } = require("../setup");
const Alert = require("../../models/Alert");

beforeAll(async () => await setupTestDB());
afterEach(async () => await clearTestDB());
afterAll(async () => await teardownTestDB());

const NOW = new Date("2026-12-03T10:00:00Z");
const TODAY = new Date("2026-12-03T00:00:00Z");
const LATER = new Date("2026-12-20T00:00:00Z");

const alert = (overrides = {}) => ({
  user_email: "fan@example.com",
  movie: { id: 1, name: "The Paradise" },
  city: { id: 1, name: "Hyderabad" },
  alert_date: new Date("2026-12-05T00:00:00Z"),
  expires_at: LATER,
  status: "ACTIVE",
  ...overrides,
});

describe("Alert.findForScan", () => {
  test("reads every active alert across many batches", async () => {
    await Alert.insertMany(Array.from({ length: 10050 }, (_, i) => alert({ movie: { id: i, name: `Movie ${i}` } })));
    const found = await Alert.findForScan(NOW, TODAY);
    expect(found).toHaveLength(10050);
    expect(new Set(found.map((item) => String(item._id))).size).toBe(10050);
  }, 120000);

  test("leaves out alerts that are not active, expired or for a past day", async () => {
    const [keep] = await Alert.insertMany([
      alert(),
      alert({ status: "ALERTED" }),
      alert({ status: "CANCELLED" }),
      alert({ expires_at: new Date("2026-12-03T09:00:00Z") }),
      alert({ alert_date: new Date("2026-12-02T00:00:00Z") }),
    ]);
    const found = await Alert.findForScan(NOW, TODAY);
    expect(found.map((item) => String(item._id))).toEqual([String(keep._id)]);
  });

  test("returns plain alerts with only the fields the scanners use", async () => {
    await Alert.create(alert({ filters: { languages: ["Telugu"] } }));
    const [found] = await Alert.findForScan(NOW, TODAY);
    expect(found.constructor).toBe(Object);
    expect(Object.keys(found).sort()).toEqual(["_id", "alert_date", "city", "filters", "movie", "user_email", "venues"]);
  });
});
