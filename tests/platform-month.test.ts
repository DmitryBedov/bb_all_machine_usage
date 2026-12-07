// platformMonth: месяц платформы DeepSeek ведётся в UTC+8.
import { describe, expect, it } from "vitest";
import { platformMonth } from "../dsh.js";

describe("platformMonth", () => {
  it("середина месяца", () => {
    expect(platformMonth(new Date("2026-11-18T12:00:00Z"))).toEqual({
      year: 2026,
      month: 11,
      label: "2026-11",
      resetsAt: "2026-11-30T16:00:00.000Z",
    });
  });

  it("2026-11-30T16:30Z — в UTC+8 уже декабрь", () => {
    expect(platformMonth(new Date("2026-11-30T16:30:00Z"))).toEqual({
      year: 2026,
      month: 12,
      label: "2026-12",
      resetsAt: "2026-12-31T16:00:00.000Z",
    });
  });

  it("за минуту до границы — ещё ноябрь", () => {
    expect(platformMonth(new Date("2026-11-30T15:59:59.999Z")).label).toBe("2026-11");
  });

  it("ровно на границе (00:00 UTC+8) — уже следующий месяц", () => {
    expect(platformMonth(new Date("2026-11-30T16:00:00.000Z")).label).toBe("2026-12");
  });

  it("декабрь -> январь следующего года", () => {
    expect(platformMonth(new Date("2026-12-15T00:00:00Z"))).toMatchObject({
      year: 2026,
      month: 12,
      resetsAt: "2026-12-31T16:00:00.000Z",
    });
    expect(platformMonth(new Date("2026-12-31T16:00:00Z"))).toEqual({
      year: 2027,
      month: 1,
      label: "2027-01",
      resetsAt: "2027-01-31T16:00:00.000Z",
    });
  });

  it("февраль високосного года", () => {
    expect(platformMonth(new Date("2028-02-10T00:00:00Z")).resetsAt).toBe(
      "2028-02-29T16:00:00.000Z",
    );
  });

  it("resetsAt всегда в будущем относительно now", () => {
    for (const iso of [
      "2026-01-31T15:59:59Z",
      "2026-01-31T16:00:00Z",
      "2026-06-30T23:59:59Z",
      "2026-12-31T23:59:59Z",
    ]) {
      const now = new Date(iso);
      expect(Date.parse(platformMonth(now).resetsAt)).toBeGreaterThan(now.getTime());
    }
  });
});
