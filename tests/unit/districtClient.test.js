const { DistrictClient } = require("../../clients/districtClient");

describe("DistrictClient", () => {
  let client;

  beforeEach(() => {
    client = new DistrictClient();
  });

  describe("token generation", () => {
    test("generates a guest token with correct format", () => {
      const parts = client.guestToken.split("_");
      expect(parts.length).toBe(3);
      expect(Number(parts[0])).toBeGreaterThan(0);
      expect(parts[2].length).toBe(32);
    });

    test("generates unique guest tokens", () => {
      const client2 = new DistrictClient();
      expect(client.guestToken).not.toBe(client2.guestToken);
    });

    test("generates valid UUID device IDs", () => {
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      expect(client.deviceId).toMatch(uuidRegex);
    });

    test("generates unique device IDs", () => {
      const client2 = new DistrictClient();
      expect(client.deviceId).not.toBe(client2.deviceId);
    });
  });

  describe("http client setup", () => {
    test("sets correct base URL", () => {
      expect(client.http.defaults.baseURL).toBe("https://www.district.in");
    });

    test("sets required headers", () => {
      const headers = client.http.defaults.headers;
      expect(headers["x-guest-token"]).toBe(client.guestToken);
      expect(headers["api_source"]).toBe("district");
      expect(headers["x-app-type"]).toBe("ed_web");
      expect(headers["Content-Type"]).toBe("application/json");
    });

    test("sets device ID cookie", () => {
      expect(client.http.defaults.headers.Cookie).toContain(client.deviceId);
    });
  });

  describe("showtimes", () => {
    const query = { contentId: 241183, cityName: "Hyderabad", date: "2026-12-03", lat: 17.38, lng: 78.48 };
    const httpError = (status, data) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });

    test("a movie District does not list in the city yet has no shows", async () => {
      client.http.get = jest.fn().mockRejectedValue(httpError(400, { errors: [], msg: "Content not found", code: 32 }));
      await expect(client.getShowtimes(query)).resolves.toEqual({ cinemas: [], dates: [] });
    });

    test("any other bad request still fails", async () => {
      client.http.get = jest.fn().mockRejectedValue(httpError(400, { msg: "Invalid params", code: 1 }));
      await expect(client.getShowtimes(query)).rejects.toThrow("400");
    });

    test("server errors still fail", async () => {
      client.http.get = jest.fn().mockRejectedValue(httpError(500, { code: 32 }));
      await expect(client.getShowtimes(query)).rejects.toThrow("500");
    });
  });
});
