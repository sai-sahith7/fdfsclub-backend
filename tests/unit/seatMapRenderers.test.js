jest.mock("satori-html", () => ({ html: (markup) => markup }));

const { renderAlertEmail, generateSeatMapHTML } = require("../../renderers/emailTemplate");
const { renderSatoriSeatMap } = require("../../renderers/satoriTemplate");
const { renderTelegramCaption } = require("../../renderers/telegramTemplate");

const SEAT_LAYOUT = [
  {
    areaName: "Executive",
    areaCode: "EXE",
    rows: {
      A: [
        { displayNumber: "1", status: "0" },
        { displayNumber: "2", status: "1" },
      ],
      B: [{ displayNumber: "1", status: "0" }],
    },
  },
];

const MATCH = {
  venue: "PVR Nexus",
  showtime: "2026-07-26T14:30:00",
  screen: "Audi 3",
  screen_format: "IMAX 2D",
  language: "English",
  seats_available: 42,
  price: 350,
  areas: [{ code: "EXE", label: "Executive", price: 350 }],
  booking_url: "https://www.district.in/movies/alpha-movie-tickets-in-pune-MV1",
};

const PAYLOAD = {
  movie: "Alpha",
  matches: [MATCH],
  seat_layout: SEAT_LAYOUT,
  booking_url: "https://www.district.in/movies/alpha-movie-tickets-in-pune-MV1",
};

const CARD_BORDER = "border: 1px solid #1c1c28";

describe("renderAlertEmail: seat map", () => {
  test("session details and the seat grid live in one card, not two", () => {
    const seatMapHtml = generateSeatMapHTML(SEAT_LAYOUT, MATCH);

    expect((seatMapHtml.match(new RegExp(CARD_BORDER, "g")) || []).length).toBe(1);
  });

  test("the seat map header sits above the availability grid in the same block", () => {
    const seatMapHtml = generateSeatMapHTML(SEAT_LAYOUT, MATCH);

    const cardIndex = seatMapHtml.indexOf(CARD_BORDER);
    const seatMapIndex = seatMapHtml.indexOf("Seat Map");
    const venueIndex = seatMapHtml.indexOf("PVR Nexus");
    const availabilityIndex = seatMapHtml.indexOf("Seat Availability");

    expect(cardIndex).toBeGreaterThan(-1);
    expect(seatMapIndex).toBeGreaterThan(cardIndex);
    expect(venueIndex).toBeGreaterThan(seatMapIndex);
    expect(availabilityIndex).toBeGreaterThan(venueIndex);
  });

  test("keeps a divider between the details and the grid", () => {
    const seatMapHtml = generateSeatMapHTML(SEAT_LAYOUT, MATCH);
    expect(seatMapHtml).toContain("border-bottom: 1px solid #1c1c28");
  });

  test("shows the session details next to the seats", () => {
    const html = renderAlertEmail(PAYLOAD);
    expect(html).toContain("PVR Nexus");
    expect(html).toContain("Audi 3");
    expect(html).toContain("IMAX 2D");
    expect(html).toContain("English");
  });

  test("renders one cell per seat, coloured by availability", () => {
    const html = renderAlertEmail(PAYLOAD);
    expect((html.match(/class="seat-cell"/g) || []).length).toBe(3);
    expect(html).toContain("Available");
    expect(html).toContain("Booked");
  });

  test("still renders the availability header when there is no match context", () => {
    const html = renderAlertEmail({ movie: "Alpha", matches: [], seat_layout: SEAT_LAYOUT });
    expect(html).toContain("Seat Availability");
    expect(html).not.toContain("PVR Nexus");
  });

  test("omits the seat map entirely when no layout was fetched", () => {
    const html = renderAlertEmail({ movie: "Alpha", matches: [MATCH], seat_layout: [] });
    expect(html).not.toContain("Seat Availability");
  });

  test("uses the payload booking url for the CTA", () => {
    const html = renderAlertEmail(PAYLOAD);
    expect(html).toContain("https://www.district.in/movies/alpha-movie-tickets-in-pune-MV1");
  });

  test("falls back to the first match's booking url", () => {
    const html = renderAlertEmail({ ...PAYLOAD, booking_url: undefined });
    expect(html).toContain("https://www.district.in/movies/alpha-movie-tickets-in-pune-MV1");
  });
});

describe("renderSatoriSeatMap: telegram image", () => {
  test("renders a single bordered card, so the details are attached to the grid", () => {
    const markup = renderSatoriSeatMap(PAYLOAD);
    expect((markup.match(new RegExp(CARD_BORDER, "g")) || []).length).toBe(1);
  });

  test("puts the seat map header above the availability grid in that one card", () => {
    const markup = renderSatoriSeatMap(PAYLOAD);
    const headerIndex = markup.indexOf("SEAT MAP");
    const venueIndex = markup.indexOf("PVR Nexus");
    const availabilityIndex = markup.indexOf("SEAT AVAILABILITY");
    const areaIndex = markup.indexOf("Executive");

    expect(headerIndex).toBeGreaterThan(-1);
    expect(venueIndex).toBeGreaterThan(headerIndex);
    expect(availabilityIndex).toBeGreaterThan(venueIndex);
    expect(areaIndex).toBeGreaterThan(availabilityIndex);
  });

  test("includes venue, screen and session meta in the image", () => {
    const markup = renderSatoriSeatMap(PAYLOAD);
    expect(markup).toContain("PVR Nexus");
    expect(markup).toContain("Audi 3");
    expect(markup).toContain("IMAX 2D");
    expect(markup).toContain("English");
    expect(markup).toContain("8:00 PM");
  });

  test("returns null when there is no seat layout to draw", () => {
    expect(renderSatoriSeatMap({ movie: "Alpha", matches: [MATCH], seat_layout: [] })).toBeNull();
    expect(renderSatoriSeatMap({ movie: "Alpha", matches: [MATCH] })).toBeNull();
  });
});

describe("renderTelegramCaption", () => {
  test("links to the district booking url from the payload", () => {
    const caption = renderTelegramCaption(PAYLOAD);
    expect(caption).toContain(
      "[Book on District](https://www.district.in/movies/alpha-movie-tickets-in-pune-MV1)"
    );
  });

  test("falls back to the first match's url", () => {
    const caption = renderTelegramCaption({ ...PAYLOAD, booking_url: undefined });
    expect(caption).toContain("alpha-movie-tickets-in-pune-MV1");
  });

  test("groups showtimes by venue", () => {
    const caption = renderTelegramCaption({
      ...PAYLOAD,
      matches: [MATCH, { ...MATCH, showtime: "2026-07-26T18:30:00" }],
    });
    expect(caption.match(/PVR Nexus/g)).toHaveLength(1);
    expect(caption).toContain(", ");
  });

  test("escapes names for legacy Markdown without printing stray backslashes", () => {
    const caption = renderTelegramCaption({
      ...PAYLOAD,
      movie: "Spider-Man: No_Way (2.0)",
      matches: [{ ...MATCH, venue: "INOX - Garuda Mall" }],
    });
    expect(caption).toContain("*Spider-Man: No\\_Way (2.0)*");
    expect(caption).toContain("*INOX - Garuda Mall*");
    expect(caption).not.toContain("\\-");
  });

  test("stays within Telegram's photo caption limit when many venues match", () => {
    const matches = Array.from({ length: 80 }, (_, i) => ({ ...MATCH, venue: `Cinema Number ${i} Mall Road` }));
    const caption = renderTelegramCaption({ ...PAYLOAD, matches });
    expect(caption.length).toBeLessThanOrEqual(1024);
    expect(caption).toMatch(/and \d+ more theatres/);
    expect(caption).toContain("[Book on District]");
  });
});

describe("matches whose screen is not known", () => {
  const BMS_URL = "https://in.bookmyshow.com/cinemas/hyderabad/prasads-multiplex-hyderabad/buytickets/PRHN/20260928";
  const bmsMatch = {
    venue: "Prasads Multiplex: Hyderabad", showtime: "2026-09-28T13:35", screen: "SCREEN 6", screen_format: "2D",
    language: "Telugu", seats_available: null, price: 390, source: "bookmyshow", booking_url: BMS_URL,
  };
  const unnamed = { ...bmsMatch, screen: "" };
  const seatLayout = [{ areaName: "GOLD", areaCode: "0001", rows: { A: [{ row: "A", seatNumber: "1", displayNumber: "1", status: "0" }] }, availableCount: 1, totalCount: 1 }];

  test("the email leaves out the empty screen and its separator", () => {
    const html = renderAlertEmail({ movie: "The Paradise", matches: [unnamed], seat_layout: seatLayout, booking_url: BMS_URL });
    const named = renderAlertEmail({ movie: "The Paradise", matches: [bmsMatch], seat_layout: seatLayout, booking_url: BMS_URL });
    expect((named.match(/&bull;/g) || []).length - (html.match(/&bull;/g) || []).length).toBe(2);
    expect(named).toContain("SCREEN 6");
  });

  test("the Telegram seat map leaves out the empty screen and its separator", () => {
    const count = (payload) => (renderSatoriSeatMap(payload).match(/•/g) || []).length;
    expect(count({ movie: "The Paradise", matches: [bmsMatch], seat_layout: seatLayout }) - count({ movie: "The Paradise", matches: [unnamed], seat_layout: seatLayout })).toBe(1);
  });
});

describe("seat maps with wide rows", () => {
  const layoutWith = (seatsPerRow) => [{
    areaName: "GOLD", areaCode: "1", availableCount: seatsPerRow, totalCount: seatsPerRow,
    rows: { A: Array.from({ length: seatsPerRow }, (_, i) => ({ row: "A", seatNumber: String(i + 1), displayNumber: String(i + 1), status: "0" })) },
  }];
  const payload = (seatsPerRow) => ({ movie: "The Paradise", matches: [{ venue: "Hall", showtime: "2026-09-28T13:35", screen: "", screen_format: "2D", language: "Telugu" }], seat_layout: layoutWith(seatsPerRow) });

  test("rows that fit keep the usual seat size", () => {
    expect(renderSatoriSeatMap(payload(24))).toContain("width: 14px; height: 14px;");
    expect(generateSeatMapHTML(layoutWith(27), null)).toContain("width: 12px; height: 12px;");
  });

  test("seats shrink so the widest row still fits the Telegram image and the email card", () => {
    const telegram = renderSatoriSeatMap(payload(32));
    const size = Number(telegram.match(/width: (\d+)px; height: \1px;/)[1]);
    const gap = Number(telegram.match(/flex-direction: row; gap: (\d+)px;/)[1]);
    expect(32 * (size + 2 + gap)).toBeLessThanOrEqual(496);

    const email = generateSeatMapHTML(layoutWith(32), null);
    const emailSize = Number(email.match(/width: (\d+)px; height: \1px; background-color/)[1]);
    expect(32 * (emailSize + 5)).toBeLessThanOrEqual(466);
  });

  test("even very wide halls fit the Telegram image", () => {
    for (const seats of [72, 80, 99]) {
      const telegram = renderSatoriSeatMap(payload(seats));
      const size = Number(telegram.match(/width: (\d+)px; height: \1px;/)[1]);
      const gap = Number(telegram.match(/flex-direction: row; gap: (\d+)px;/)[1]);
      expect(seats * (size + 2 + gap) - gap).toBeLessThanOrEqual(496);
    }
  });

  test("on phones, seats shrunk for a wide hall are not enlarged again by the mobile style", () => {
    expect(generateSeatMapHTML(layoutWith(24), null)).toContain('class="seat-cell"');
    const wide = generateSeatMapHTML(layoutWith(40), null);
    expect(wide).toContain('class="seat-cell-small"');
    expect(wide).not.toContain('class="seat-cell"');
  });
});
