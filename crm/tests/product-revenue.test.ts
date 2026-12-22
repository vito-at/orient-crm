import { describe, expect, it } from "vitest";
import { revenueByProduct, visaDealCountry, type RevenueDeal } from "@/lib/reports/products";

const m = { currency: "USD" as const, rate: 12_500 };
const deal = (managerId: string | null, serviceType: RevenueDeal["serviceType"], amount: number, o: Partial<RevenueDeal> = {}): RevenueDeal => ({
  amount,
  cost: 0,
  currency: "USD",
  paidAt: new Date("2026-12-01T10:00:00Z"),
  managerId,
  serviceType,
  country: null,
  ...o,
});

describe("выручка менеджеров по продуктам", () => {
  const r = revenueByProduct(
    [
      deal("m1", "TOUR", 1000, { cost: 1200 }),
      deal("m2", "TOUR", 500),
      deal("m1", "VISA", 100, { country: "Таиланд", quantity: 6 }),
      deal("m2", "VISA", 300, { country: "Таиланд" }),
      deal("m2", "VISA", 50, { country: null }),
      deal("m2", "VISA", 700, { country: "ОАЭ" }),
      deal(null, null, 5000),
    ],
    m,
  );
  const row = (product: string, country?: string | null) => r.rows.find((x) => x.product === product && x.country === country)!;

  it("сумма продаж по менеджеру и продукту: себестоимость не вычитается, количество не умножает", () => {
    expect(row("TOUR")).toMatchObject({ byManager: { m1: 1000, m2: 500 }, total: 1500 });
    expect(row("VISA")).toMatchObject({ byManager: { m1: 100, m2: 1050 }, total: 1150 });
    expect(row("none")).toMatchObject({ byManager: { none: 5000 }, total: 5000 });
  });

  it("визы расписаны по странам сразу после строки «Визы», без страны — последними", () => {
    expect(r.rows.map((x) => [x.product, x.country])).toEqual([
      ["TOUR", undefined],
      ["VISA", undefined],
      ["VISA", "ОАЭ"],
      ["VISA", "Таиланд"],
      ["VISA", null],
      ["none", undefined],
    ]);
    expect(row("VISA", "Таиланд").byManager).toEqual({ m1: 100, m2: 300 });
  });

  it("страны не удваивают итог; сделки без менеджера — последней колонкой", () => {
    expect(r.totals).toEqual({ m1: 1100, m2: 1550, none: 5000 });
    expect(r.total).toBe(7650);
    expect(r.managers).toEqual(["m2", "m1", "none"]);
  });

  it("сумы пересчитываются в валюту отчёта", () => {
    const x = revenueByProduct([deal("m1", "TOUR", 1_250_000, { currency: "UZS" }), deal("m1", "TOUR", 10)], m);
    expect(x.total).toBe(110);
  });
});

describe("страна визы в сделке", () => {
  it("сначала из названия продукта, потом из направления визового лида", () => {
    expect(visaDealCountry("Виза: Таиланд, 2 заявл.", { serviceType: "VISA", destination: "ОАЭ" })).toBe("Таиланд");
    expect(visaDealCountry("Виза", { serviceType: "VISA", destination: " Атлантида " })).toBe("Атлантида");
    expect(visaDealCountry("Виза", { serviceType: "VISA", destination: null })).toBeNull();
  });
  it("вторая виза клиента в страну не из списка не попадает в страну лида", () => {
    const lead = { serviceType: "VISA" as const, destination: "Таиланд" };
    expect(visaDealCountry("Визовая поддержка: Египет, 2 заявл.", lead)).toBe("Египет");
    expect(visaDealCountry("Viza ko‘magi: Misr, 2 ariza", lead)).toBe("Misr");
    expect(visaDealCountry("Визовая поддержка: Египет, 1 заявл., срочно", { serviceType: "TOUR", destination: "Дубай" })).toBe("Египет");
    // страна не выбрана: только число заявлений — берём направление лида; непонятный текст — «не указана»
    expect(visaDealCountry("Визовая поддержка: 2 заявл.", lead)).toBe("Таиланд");
    expect(visaDealCountry("Визовая поддержка: Египет", lead)).toBeNull();
    expect(visaDealCountry("Визовая поддержка: Египет", { serviceType: "VISA", destination: "Египет" })).toBe("Египет");
    // старые названия: страна перед двоеточием
    expect(visaDealCountry("Италия: 4 чел.", { serviceType: "VISA", destination: "Италия" })).toBe("Италия");
  });
  it("направление тура не считается страной визы", () => {
    expect(visaDealCountry("Виза", { serviceType: "TOUR", destination: "Турция" })).toBeNull();
  });
});
