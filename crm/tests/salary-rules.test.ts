import { describe, expect, it } from "vitest";
import { COMMON_RULES, bonusForDeal, calcPayout, dealCountry, dealRule, ruleForDeal, type SalaryRuleView } from "@/lib/salary";
import { isThaiVisaProduct } from "@/lib/constants";

const thai: SalaryRuleView = { id: "r1", serviceType: "VISA", country: "Таиланд", pct: 9, from: "REVENUE", fromDate: "2026-10-25" };
// 25.10 по Ташкенту начинается 24.10 в 19:00 UTC
const at = (iso: string) => new Date(iso);

describe("особые проценты", () => {
  it("страховка с 21.12.2026 — 15% от прибыли; до этого 10% от суммы продажи", () => {
    const ins = (iso: string) => ({ serviceType: "INSURANCE" as const, product: "Страховка", paidAt: at(iso) });
    // 21.12 по Ташкенту начинается 20.12 в 19:00 UTC
    expect(dealRule(ins("2026-12-20T18:30:00Z"), [])).toMatchObject({ pct: 10, from: "REVENUE" });
    expect(dealRule(ins("2026-12-20T19:30:00Z"), [])).toMatchObject({ pct: 15, from: "PROFIT" });
    // своё правило менеджера, начавшееся раньше, заменяется новым общим; начавшееся позже — важнее
    const own = (fromDate: string): SalaryRuleView => ({ id: "o", serviceType: "INSURANCE", country: null, pct: 12, from: "REVENUE", fromDate });
    expect(dealRule(ins("2026-12-10T08:00:00Z"), [own("2026-11-01")])).toMatchObject({ pct: 12 });
    expect(dealRule(ins("2026-12-25T08:00:00Z"), [own("2026-11-01")])).toMatchObject({ pct: 15, from: "PROFIT" });
    // своё правило, начавшееся 21.12, действует только на продажи 21.12 — с 22.12 особых процентов нет
    expect(dealRule(ins("2026-12-21T08:00:00Z"), [own("2026-12-21")])).toMatchObject({ id: "o" });
    expect(dealRule(ins("2026-12-25T08:00:00Z"), [own("2026-12-21")])).toMatchObject({ id: "common-insurance-profit" });
  });

  it("особые проценты менеджеров действуют только для продаж до 22.12.2026", () => {
    const visa = (iso: string) => ({ serviceType: "VISA" as const, product: "Виза: Таиланд", paidAt: at(iso) });
    // 22.12 по Ташкенту начинается 21.12 в 19:00 UTC
    expect(dealRule(visa("2026-12-21T18:30:00Z"), [thai])).toMatchObject({ id: "r1", pct: 9 });
    expect(dealRule(visa("2026-12-21T19:30:00Z"), [thai])).toBeNull();
    expect(dealRule({ ...visa("2026-12-25T08:00:00Z"), visaPaymentOnly: true }, [thai])).toMatchObject({ pct: 3 });
  });

  it("тайская виза «только оплата» — 3% от суммы продажи вместо любого процента; «под ключ» — как раньше", () => {
    const visa = { serviceType: "VISA" as const, product: "Виза: Таиланд, 2 заявл.", paidAt: at("2026-12-19T08:00:00Z") };
    expect(dealRule({ ...visa, visaPaymentOnly: true }, [thai])).toMatchObject({ pct: 3, from: "REVENUE" });
    // до 22.12 «под ключ» — своё правило менеджера (9%)
    expect(dealRule({ ...visa, visaPaymentOnly: false }, [thai])).toMatchObject({ id: "r1", pct: 9 });
    expect(dealRule({ ...visa, visaPaymentOnly: false }, [])).toBeNull();
    expect(dealRule({ ...visa, serviceType: "TOUR", visaPaymentOnly: true }, [])).toBeNull();
    expect(isThaiVisaProduct("Viza ko‘magi: Tailand, 1 ariza")).toBe(true);
    expect(isThaiVisaProduct("Виза: Вьетнам")).toBe(false);
  });

  it("страховка — 10% от суммы продажи всем менеджерам; свой особый процент менеджера важнее", () => {
    const deal = { serviceType: "INSURANCE" as const, product: "Страховка: Турция", paidAt: at("2026-11-07T08:00:00Z") };
    expect(ruleForDeal(deal, COMMON_RULES)).toMatchObject({ pct: 10, from: "REVENUE" });
    expect(ruleForDeal({ ...deal, serviceType: "TOUR" }, COMMON_RULES)).toBeNull();
    const own: SalaryRuleView = { id: "r2", serviceType: "INSURANCE", country: null, pct: 12, from: "REVENUE", fromDate: "2026-11-01" };
    expect(ruleForDeal(deal, [own]) ?? ruleForDeal(deal, COMMON_RULES)).toMatchObject({ pct: 12 });
  });

  it("страна визы из названия продукта на любом языке", () => {
    expect(dealCountry("Виза: Таиланд, 2 заявл.")).toBe("Таиланд");
    expect(dealCountry("Viza ko‘magi: Tailand, 1 ariza")).toBe("Таиланд");
    expect(dealCountry("Visa support: Thailand")).toBe("Таиланд");
    expect(dealCountry("Viza ko‘magi: Bahrayn, 2 ariza")).toBe("Бахрейн");
    expect(dealCountry("Виза: Саудовская Аравия")).toBe("Саудовская Аравия");
    expect(dealCountry("Виза: Вьетнам")).toBe("Вьетнам");
    expect(dealCountry("Тур: Дубай")).toBe("ОАЭ");
    expect(dealCountry("Авиабилеты: Москва")).toBeNull();
  });

  it("правило действует с 25.10 включительно (по Ташкенту) и только для своей страны", () => {
    const deal = (product: string, paidAt: string) => ({ serviceType: "VISA" as const, product, paidAt: at(paidAt) });
    expect(ruleForDeal(deal("Виза: Таиланд", "2026-10-24T19:30:00Z"), [thai])?.id).toBe("r1");
    expect(ruleForDeal(deal("Виза: Таиланд", "2026-10-24T18:30:00Z"), [thai])).toBeNull();
    expect(ruleForDeal(deal("Виза: Вьетнам", "2026-10-26T10:00:00Z"), [thai])).toBeNull();
    expect(ruleForDeal({ serviceType: "TOUR", product: "Тур: Таиланд", paidAt: at("2026-10-26T10:00:00Z") }, [thai])).toBeNull();
  });

  it("правило для страны важнее общего правила услуги", () => {
    const any: SalaryRuleView = { ...thai, id: "r2", country: null, pct: 5, fromDate: "2026-10-26" };
    const d = { serviceType: "VISA" as const, product: "Виза: Таиланд", paidAt: at("2026-10-27T10:00:00Z") };
    expect(ruleForDeal(d, [thai, any])?.id).toBe("r1");
    expect(ruleForDeal({ ...d, product: "Виза: Вьетнам" }, [thai, any])?.id).toBe("r2");
  });

  it("особый процент прибавляется к начислению, надбавка за план на него не действует", () => {
    const terms = { base: 0, currency: "USD" as const, pct: 5, bonusPct: 2, from: "REVENUE" as const };
    const fact = { leads: 0, sales: 0, profitUsd: 100, profitSalary: 0, revenueUsd: 0, revenueSalary: 1000, flightProfitSalary: 0, flightCommission: 0, ruleCommission: 18 };
    const pay = calcPayout(terms, { leads: null, sales: null, profit: 50 }, fact);
    expect(pay.commission).toBe(1000 * 0.07 + 18);
  });
});

describe("фиксированная оплата за продажи", () => {
  const uae = { id: "b1", serviceType: "VISA" as const, country: "ОАЭ", amount: 5, currency: "USD" as const, fromDate: "2026-10-29" };
  const sg = { ...uae, id: "b2", country: "Сингапур" };
  it("5 $ за каждую визу в ОАЭ и Сингапур с 29.10, по числу заявлений", () => {
    const d = (product: string, paidAt: string, quantity = 1) => ({ serviceType: "VISA" as const, product, paidAt: new Date(paidAt), quantity });
    expect(bonusForDeal(d("Виза: ОАЭ, 2 заявл.", "2026-10-29T06:00:00Z", 2), [uae, sg])).toEqual({ amount: 10, currency: "USD" });
    expect(bonusForDeal(d("Viza ko‘magi: BAA", "2026-10-30T06:00:00Z"), [uae, sg])?.amount).toBe(5);
    expect(bonusForDeal(d("Виза: Дубай", "2026-10-30T06:00:00Z"), [uae, sg])?.amount).toBe(5);
    expect(bonusForDeal(d("Виза: Сингапур", "2026-10-30T06:00:00Z"), [uae, sg])?.amount).toBe(5);
    expect(bonusForDeal(d("Виза: ОАЭ", "2026-10-28T06:00:00Z"), [uae, sg])).toBeNull();
    expect(bonusForDeal(d("Виза: Таиланд", "2026-10-30T06:00:00Z"), [uae, sg])).toBeNull();
    expect(bonusForDeal({ serviceType: "TOUR", product: "Тур: ОАЭ", paidAt: new Date("2026-10-30T06:00:00Z"), quantity: 1 }, [uae, sg])).toBeNull();
  });
  it("фиксированная оплата входит в начисление", () => {
    const terms = { base: 0, currency: "USD" as const, pct: 5, bonusPct: 0, from: "REVENUE" as const };
    const fact = { leads: 0, sales: 0, profitUsd: 0, profitSalary: 0, revenueUsd: 0, revenueSalary: 300, flightProfitSalary: 0, flightCommission: 0, bonusSalary: 15 };
    expect(calcPayout(terms, { leads: null, sales: null, profit: null }, fact).commission).toBe(30);
  });
});

describe("фиксированная оплата: виза в Саудовскую Аравию — 2 $ за заявление с 29.12.2026", () => {
  const sa = { id: "sb_sa", serviceType: "VISA" as const, country: "Саудовская Аравия", amount: 2, currency: "USD" as const, fromDate: "2026-12-29" };
  it("за каждое заявление, на любом языке; до 29.12 — нет", () => {
    for (const product of ["Виза: Саудовская Аравия, 3 заявл.", "Viza ko‘magi: Saudiya Arabistoni", "Visa support: Saudi Arabia"]) {
      // 29.12 по Ташкенту начинается 28.12 в 19:00 UTC
      const d = { serviceType: "VISA" as const, product, paidAt: at("2026-12-28T19:30:00Z"), quantity: 3 };
      expect(dealRule(d, [])).toBeNull();
      expect(bonusForDeal(d, [sa])).toEqual({ amount: 6, currency: "USD" });
      expect(bonusForDeal({ ...d, paidAt: at("2026-12-28T18:30:00Z") }, [sa])).toBeNull();
    }
  });
});

