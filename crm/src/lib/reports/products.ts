/**
 * «Продажи по продуктам»: сколько и каких продуктов продал каждый менеджер за период.
 * Продукт — тип услуги сделки (как в зарплате), а если он не указан (старые сделки) — тип услуги лида;
 * сделка относится к менеджеру сделки.
 * Продажи считаются по количеству в сделке: виза на 6 человек — 6 продаж.
 */
import type { ServiceType } from "@prisma/client";
import { prisma } from "@/lib/db";
import { round2, toNum } from "@/lib/money";
import { serviceLabel } from "@/i18n/labels";
import { dealCountry, matchVisaCountry, VISA_COUNTRIES } from "@/lib/constants";
import { getAllStaff } from "@/lib/refs";
import { dealProfit, dealRevenue, type Money, type RDeal } from "./calc";
import { money, type ReportFilters } from "./data";
import type { Column, Table } from "./tables";

import { PRODUCT_KEYS, type ProductKey } from "./products-keys";
export { PRODUCT_KEYS, type ProductKey };

export interface ProductDeal extends RDeal {
  serviceType: ServiceType | null;
  /** количество продаж в сделке (виза на 6 человек — 6); по умолчанию 1 */
  quantity?: number;
}

export interface ManagerProducts {
  id: string | null; // null — сделки без менеджера
  counts: Record<ProductKey, number>;
  sales: number;
  revenue: number;
  profit: number;
}

const emptyCounts = () => Object.fromEntries(PRODUCT_KEYS.map((k) => [k, 0])) as Record<ProductKey, number>;

/** Сводка по менеджерам: количество сделок по каждому продукту, всего, выручка и прибыль (в валюте отчёта) */
export function productsByManager(deals: ProductDeal[], m: Money): ManagerProducts[] {
  const map = new Map<string | null, ManagerProducts>();
  for (const d of deals) {
    const row = map.get(d.managerId) ?? { id: d.managerId, counts: emptyCounts(), sales: 0, revenue: 0, profit: 0 };
    const q = d.quantity ?? 1;
    row.counts[d.serviceType ?? "none"] += q;
    row.sales += q;
    row.revenue = round2(row.revenue + dealRevenue(d, m));
    row.profit = round2(row.profit + dealProfit(d, m));
    map.set(d.managerId, row);
  }
  return [...map.values()].sort((a, b) => b.sales - a.sales || b.revenue - a.revenue);
}

export async function productsByManagerTable(f: ReportFilters): Promise<Table> {
  const { t } = f;
  const [rows, users] = await Promise.all([
    prisma.deal.findMany({
      where: { paidAt: { gte: f.period.from, lt: f.period.to }, ...(f.managerId ? { managerId: f.managerId === "none" ? null : f.managerId } : {}) },
      select: { amount: true, cost: true, currency: true, costCurrency: true, paidAt: true, managerId: true, quantity: true, serviceType: true, lead: { select: { serviceType: true } } },
    }),
    // и отключённые: их продажи за период остаются в отчёте
    getAllStaff(),
  ]);
  const deals: ProductDeal[] = rows.map((d) => ({ ...d, amount: toNum(d.amount), cost: toNum(d.cost), serviceType: d.serviceType ?? d.lead.serviceType }));
  const data = productsByManager(deals, money(f));
  const names = new Map(users.map((u) => [u.id, u.name]));
  // колонку «Не указан» показываем, только если такие сделки есть
  const keys = PRODUCT_KEYS.filter((k) => k !== "none" || data.some((r) => r.counts.none > 0));
  const label = (k: ProductKey) => (k === "none" ? t("rt.services.noService") : serviceLabel(t, k));
  const columns: Column[] = [
    { key: "name", label: t("rt.managers.manager"), type: "text" },
    ...keys.map((k): Column => ({ key: k, label: label(k), type: "int" })),
    { key: "sales", label: t("rt.products.total"), type: "int" },
    { key: "revenue", label: t("rt.col.revenue"), type: "money" },
    { key: "profit", label: t("rt.col.profit"), type: "money" },
  ];
  const sum = (pick: (r: ManagerProducts) => number) => round2(data.reduce((s, r) => s + pick(r), 0));
  return {
    title: t("rt.products.title"),
    note: t("rt.products.note"),
    columns,
    rows: data.map((r) => ({
      // id менеджера (не колонка) — чтобы администратор мог открыть сделки ячейки
      mid: r.id ?? "none",
      name: r.id ? names.get(r.id) ?? "—" : t("rt.losses.unassigned"),
      ...Object.fromEntries(keys.map((k) => [k, r.counts[k]])),
      sales: r.sales,
      revenue: r.revenue,
      profit: r.profit,
    })),
    totals:
      data.length > 1
        ? { name: t("rt.total"), ...Object.fromEntries(keys.map((k) => [k, sum((r) => r.counts[k])])), sales: sum((r) => r.sales), revenue: sum((r) => r.revenue), profit: sum((r) => r.profit) }
        : undefined,
  };
}

// ——— Выручка: продукт × менеджер ———

export interface RevenueDeal extends ProductDeal {
  /** страна визы; у остальных продуктов и если страна неизвестна — null */
  country: string | null;
}

export interface ProductRevenueRow {
  product: ProductKey;
  /** undefined — весь продукт; иначе расшифровка виз по стране (null — страна не указана), в итог не входит */
  country?: string | null;
  /** выручка по менеджерам (ключ — id, у сделок без менеджера — "none") */
  byManager: Record<string, number>;
  total: number;
}

/** Число заявлений в названии сделки («2 заявл.», «2 ariza», «2 appl.») — его пишет окно сделки сразу после страны */
const APPLICATIONS = /^\d+ (заявл\.|ariza|appl\.)$/;

/**
 * Страна визы. Сначала — из названия продукта сделки, как в зарплате; страна не из списка стоит там перед числом
 * заявлений («Визовая поддержка: Египет, 2 заявл.»). Направление визового лида — только если в сделке страны нет:
 * у второй визы того же клиента страна может быть другой. Если по тексту сделки страну не понять — null.
 */
export function visaDealCountry(product: string, lead: { serviceType: ServiceType | null; destination: string | null }): string | null {
  const fromProduct = dealCountry(product);
  if (fromProduct) return fromProduct;
  const colon = product.indexOf(":");
  const details = colon < 0 ? [] : product.slice(colon + 1).split(",").map((p) => p.trim()).filter(Boolean);
  const n = details.findIndex((p) => APPLICATIONS.test(p));
  if (n > 0) return details.slice(0, n).join(", ");
  // направление лида другой услуги (например, тура) — не обязательно страна визы
  const dest = lead.serviceType === "VISA" ? lead.destination?.trim() || null : null;
  // подробности есть, но страны лида в них нет — это может быть другая страна («Италия: 4 чел.» — страна лида названа)
  if (n < 0 && details.length && dest && !product.toLowerCase().includes(dest.toLowerCase())) return null;
  return matchVisaCountry(dest) ?? dest;
}

/** Выручка каждого менеджера по каждому продукту (в валюте отчёта); визы дополнительно расписаны по странам */
export function revenueByProduct(deals: RevenueDeal[], m: Money): { managers: string[]; rows: ProductRevenueRow[]; totals: Record<string, number>; total: number } {
  const products = new Map<ProductKey, ProductRevenueRow>();
  const countries = new Map<string, ProductRevenueRow>();
  const totals: Record<string, number> = {};
  let total = 0;
  const add = (row: ProductRevenueRow, mid: string, v: number) => {
    row.byManager[mid] = round2((row.byManager[mid] ?? 0) + v);
    row.total = round2(row.total + v);
  };
  for (const d of deals) {
    const mid = d.managerId ?? "none";
    const product = d.serviceType ?? "none";
    const v = dealRevenue(d, m);
    const row = products.get(product) ?? { product, byManager: {}, total: 0 };
    add(row, mid, v);
    products.set(product, row);
    if (product === "VISA") {
      const key = d.country?.toLowerCase() ?? "";
      const sub = countries.get(key) ?? { product, country: d.country, byManager: {}, total: 0 };
      add(sub, mid, v);
      countries.set(key, sub);
    }
    totals[mid] = round2((totals[mid] ?? 0) + v);
    total = round2(total + v);
  }
  // неуказанная страна — последней, остальные по убыванию выручки
  const byCountry = [...countries.values()].sort((a, b) => Number(a.country === null) - Number(b.country === null) || b.total - a.total);
  const rows = PRODUCT_KEYS.flatMap((k) => {
    const row = products.get(k);
    return row ? [row, ...(k === "VISA" ? byCountry : [])] : [];
  });
  // менеджеры — по убыванию выручки, сделки без менеджера — последними
  const managers = Object.keys(totals).sort((a, b) => Number(a === "none") - Number(b === "none") || totals[b] - totals[a]);
  return { managers, rows, totals, total };
}

/** «Выручка менеджеров по продуктам» — только для администратора */
export async function productRevenueTable(f: ReportFilters): Promise<Table> {
  const { t, locale } = f;
  const [rows, users] = await Promise.all([
    prisma.deal.findMany({
      where: { paidAt: { gte: f.period.from, lt: f.period.to }, ...(f.managerId ? { managerId: f.managerId === "none" ? null : f.managerId } : {}) },
      select: { amount: true, cost: true, currency: true, costCurrency: true, paidAt: true, managerId: true, product: true, serviceType: true, lead: { select: { serviceType: true, destination: true } } },
    }),
    getAllStaff(),
  ]);
  const deals: RevenueDeal[] = rows.map(({ product, lead, ...d }) => {
    const serviceType = d.serviceType ?? lead.serviceType;
    return { ...d, amount: toNum(d.amount), cost: toNum(d.cost), serviceType, country: serviceType === "VISA" ? visaDealCountry(product, lead) : null };
  });
  const data = revenueByProduct(deals, money(f));
  // отключённые — с пометкой, как в «Показателях менеджеров»
  const names = new Map(users.map((u) => [u.id, u.isActive ? u.name : `${u.name} (${t("plans.inactive")})`]));
  const countryName = (c: string | null) => (c === null ? t("rt.visas.noCountry") : (VISA_COUNTRIES.find((x) => x.ru === c)?.[locale] ?? c));
  const label = (r: ProductRevenueRow) => (r.country !== undefined ? `— ${countryName(r.country)}` : r.product === "none" ? t("rt.services.noService") : serviceLabel(t, r.product));
  const cells = (by: Record<string, number>) => Object.fromEntries(data.managers.map((id) => [`m_${id}`, by[id] ?? null]));
  // при одном менеджере колонка «Всего» повторяла бы его колонку
  const withTotal = data.managers.length > 1;
  return {
    title: t("rt.productRevenue.title"),
    note: t("rt.productRevenue.note"),
    columns: [
      { key: "name", label: t("rt.productRevenue.product"), type: "text" },
      ...data.managers.map((id): Column => ({ key: `m_${id}`, label: id === "none" ? t("rt.losses.unassigned") : (names.get(id) ?? "—"), type: "money" })),
      ...(withTotal ? [{ key: "total", label: t("rt.total"), type: "money" } satisfies Column] : []),
    ],
    rows: data.rows.map((r) => ({ name: label(r), ...cells(r.byManager), total: r.total })),
    totals: data.rows.length ? { name: t("rt.total"), ...cells(data.totals), total: data.total } : undefined,
  };
}
