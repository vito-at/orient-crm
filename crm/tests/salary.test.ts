import { describe, expect, it } from "vitest";
import { payDayIn, payDayUpdate, calcPayout, flightShare, flightShares, inProfitPool, monthRange, payPeriod, shiftMonth, soloFlight } from "@/lib/salary";

const fact = { leads: 40, sales: 12, profitUsd: 5000, profitSalary: 60_000_000, revenueUsd: 20_000, revenueSalary: 240_000_000, flightProfitSalary: 0, flightCommission: 0 };

describe("зарплата и план", () => {
  it("оклад + процент от прибыли; надбавка при выполнении плана по прибыли", () => {
    const terms = { base: 3_000_000, currency: "UZS" as const, pct: 8, bonusPct: 2, from: "PROFIT" as const };
    const met = calcPayout(terms, { leads: 50, sales: 10, profit: 4000 }, fact);
    expect(met.planMet).toBe(true);
    expect(met.ratePct).toBe(10);
    expect(met.commission).toBe(6_000_000);
    expect(met.total).toBe(9_000_000);
    expect(met.done).toEqual({ leads: 0.8, sales: 1.2, profit: 1.25 });
    const notMet = calcPayout(terms, { leads: null, sales: null, profit: 6000 }, fact);
    expect(notMet.planMet).toBe(false);
    expect(notMet.commission).toBe(4_800_000);
    expect(notMet.done.leads).toBeNull();
  });
  it("по умолчанию: 1 500 000 сум + 5% от суммы продаж (не от прибыли)", () => {
    const r = calcPayout({ base: 1_500_000, currency: "UZS", pct: 5, bonusPct: 0, from: "REVENUE" }, { leads: null, sales: null, profit: null }, fact);
    expect(r.commission).toBe(12_000_000);
    expect(r.total).toBe(13_500_000);
  });
  it("авиабилеты: 30% прибыли каждого билета делится на продавшую и тех, кто в работе в день продажи", () => {
    const workers = new Map([
      ["2026-10-21", new Set(["a", "b"])],
      ["2026-10-22", new Set(["a"])],
    ]);
    const shares = flightShares(
      [
        { sellerId: "a", day: "2026-10-21", profit: 1_000_000 }, // двое в работе → по 15%: a 150 000, b 150 000
        { sellerId: "a", day: "2026-10-22", profit: 1_000_000 }, // одна → 30%: a 300 000
        { sellerId: "b", day: "2026-10-21", profit: 2_000_000 }, // двое → по 15%: a 300 000, b 300 000
        { sellerId: "b", day: "2026-10-23", profit: 500_000 }, // переключатель не включала, но продала — считается одна → 30%: b 150 000
      ],
      workers,
      30,
    );
    expect(shares.get("a")).toBe(750_000);
    expect(shares.get("b")).toBe(600_000);
    // доля с билетов добавляется к комиссии от остальных продаж
    const r = calcPayout({ base: 1_500_000, currency: "UZS", pct: 5, bonusPct: 0, from: "REVENUE" }, { leads: null, sales: null, profit: null }, { ...fact, revenueSalary: 10_000_000, flightCommission: 450_000 });
    expect(r.commission).toBe(950_000);
    expect(r.total).toBe(2_450_000);
  });
  it("туры с 07.11.2026 (по Ташкенту) — как авиабилеты, раньше — обычный процент", () => {
    expect(inProfitPool({ serviceType: "TOUR", paidAt: new Date("2026-11-06T18:59:00Z") })).toBe(false); // 06.11 23:59 по Ташкенту
    expect(inProfitPool({ serviceType: "TOUR", paidAt: new Date("2026-11-06T19:00:00Z") })).toBe(true); // 07.11 00:00
    expect(inProfitPool({ serviceType: "FLIGHTS", paidAt: new Date("2026-01-01T00:00:00Z") })).toBe(true);
    expect(inProfitPool({ serviceType: "VISA", paidAt: new Date("2026-11-10T00:00:00Z") })).toBe(false);
  });
  it("последний рабочий день уволенной: её билет делят те, кто в работе; никого нет — доля никому", () => {
    const workers = new Map([["2026-11-19", new Set(["b"])]]);
    const s = flightShare({ sellerId: "a", day: "2026-11-19", profit: 1_000_000, sellerOut: true }, workers, 30);
    expect([...s.members]).toEqual(["b"]);
    expect(s.share).toBe(300_000);
    expect(flightShare({ sellerId: "a", day: "2026-11-19", profit: 1_000_000, sellerOut: true }, new Map(), 30).share).toBe(0);
  });
  it("билет в убыток даёт 0, а не минус: убыток не вычитается из доли с других билетов", () => {
    const workers = new Map([["2026-10-23", new Set(["a", "b"])]]);
    const shares = flightShares(
      [
        { sellerId: "a", day: "2026-10-23", profit: -17_999 },
        { sellerId: "a", day: "2026-10-23", profit: 1_000_000 },
      ],
      workers,
      30,
    );
    expect(shares.get("a")).toBe(150_000);
  });
  it("убыточный месяц — только оклад", () => {
    const r = calcPayout({ base: 500, currency: "USD", pct: 10, bonusPct: 0, from: "PROFIT" }, { leads: null, sales: null, profit: null }, { ...fact, profitUsd: -100, profitSalary: -100 });
    expect(r.commission).toBe(0);
    expect(r.total).toBe(500);
  });
  it("границы месяца по Ташкенту", () => {
    const r = monthRange("2026-12");
    expect(r.from.toISOString()).toBe("2026-11-30T19:00:00.000Z");
    expect(r.to.toISOString()).toBe("2026-12-31T19:00:00.000Z");
    expect(monthRange("bad", new Date("2026-10-17T12:00:00Z")).ym).toBe("2026-10");
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
  });
  it("период зарплаты по дню выплаты: 20-го — с 21-го прошлого месяца по 20-е включительно; без дня — календарный месяц", () => {
    const p = payPeriod("2026-11", 20);
    expect(p.from.toISOString()).toBe("2026-10-20T19:00:00.000Z"); // 21.10 00:00 по Ташкенту
    expect(p.to.toISOString()).toBe("2026-11-20T19:00:00.000Z"); // до 21.11 00:00
    const jan = payPeriod("2027-01", 20);
    expect(jan.from.toISOString()).toBe("2026-12-20T19:00:00.000Z");
    expect(payPeriod("2026-11", null)).toEqual({ from: monthRange("2026-11").from, to: monthRange("2026-11").to });
    expect(payPeriod("2026-11", 31)).toEqual({ from: monthRange("2026-11").from, to: monthRange("2026-11").to });
    // 28 февраля → период марта с 1 марта
    expect(payPeriod("2027-03", 28).from.toISOString()).toBe("2027-02-28T19:00:00.000Z");
  });
});

import { monthGrid } from "@/lib/calendar";
describe("сетка календаря", () => {
  it("недели с понедельника, октябрь 2026 начинается в четверг", () => {
    const g = monthGrid("2026-10");
    expect(g[0][0]).toBe("2026-09-28");
    expect(g[0][3]).toBe("2026-10-01");
    expect(g.at(-1)!.includes("2026-10-31")).toBe(true);
    expect(g.length).toBe(5);
  });
});

describe("авиабилеты и туры с 22.12.2026 — весь процент продавшему", () => {
  it("без деления с работавшими в тот день, в том числе в последний рабочий день; убыток — 0", () => {
    const workers = new Map([["2026-12-22", new Set(["a", "b", "c"])]]);
    const s = flightShare({ sellerId: "a", day: "2026-12-22", profit: 1_000_000, solo: true }, workers, 30);
    expect(s.share).toBe(300_000);
    expect([...s.members]).toEqual(["a"]);
    expect(flightShare({ sellerId: "a", day: "2026-12-22", profit: 1_000_000, solo: true, sellerOut: true }, new Map(), 30).share).toBe(300_000);
    expect(flightShare({ sellerId: "a", day: "2026-12-22", profit: -50, solo: true }, workers, 30).share).toBe(0);
    // без solo — как раньше, на троих
    expect(flightShare({ sellerId: "a", day: "2026-12-22", profit: 900, solo: false }, workers, 30).share).toBe(90);
  });

  it("граница 22.12 по Ташкенту; туры — так же", () => {
    // 22.12 по Ташкенту начинается 21.12 в 19:00 UTC
    expect(soloFlight({ serviceType: "FLIGHTS", paidAt: new Date("2026-12-21T18:30:00Z") })).toBe(false);
    expect(soloFlight({ serviceType: "FLIGHTS", paidAt: new Date("2026-12-21T19:30:00Z") })).toBe(true);
    expect(soloFlight({ serviceType: "TOUR", paidAt: new Date("2026-12-25T08:00:00Z") })).toBe(true);
    expect(soloFlight({ serviceType: "TOUR", paidAt: new Date("2026-12-21T08:00:00Z") })).toBe(false);
    expect(soloFlight({ serviceType: "VISA", paidAt: new Date("2026-12-25T08:00:00Z") })).toBe(false);
  });
});

describe("переход на выплату 20-го с декабря 2026", () => {
  it("месяцы до перехода — календарные, первый месяц — с 1-го по 20-е, дальше — с 21-го по 20-е; ни дня дважды и ни дня мимо", () => {
    const nov = payPeriod("2026-11", 20, "2026-12");
    const dec = payPeriod("2026-12", 20, "2026-12");
    const jan = payPeriod("2027-01", 20, "2026-12");
    expect(nov).toEqual({ from: monthRange("2026-11").from, to: monthRange("2026-11").to });
    expect(dec.from).toEqual(nov.to); // 01.12 00:00 по Ташкенту
    expect(dec.to.toISOString()).toBe("2026-12-20T19:00:00.000Z"); // до 21.12
    expect(jan.from).toEqual(dec.to);
    expect(jan.to.toISOString()).toBe("2027-01-20T19:00:00.000Z");
    // без даты перехода (Сабина) — как раньше
    expect(payPeriod("2026-12", 20, null).from.toISOString()).toBe("2026-11-20T19:00:00.000Z");
    expect(payDayIn("2026-11", 20, "2026-12")).toBeNull();
    expect(payDayIn("2026-12", 20, "2026-12")).toBe(20);
  });

  it("правка дня выплаты в «Планах»: переход с конца месяца — с редактируемого месяца, без изменений — ничего", () => {
    expect(payDayUpdate("2027-02", null, null, 20)).toEqual({ payDay: 20, since: "2027-02" });
    expect(payDayUpdate("2026-11", 20, "2026-12", null)).toBeNull(); // ноябрь показан как «конец месяца» — сохранение ничего не меняет
    expect(payDayUpdate("2027-01", 20, "2026-12", 20)).toBeNull();
    expect(payDayUpdate("2027-01", 20, "2026-12", 25)).toEqual({ payDay: 25, since: "2026-12" });
    expect(payDayUpdate("2027-01", 20, "2026-12", null)).toEqual({ payDay: null, since: null });
  });
});
