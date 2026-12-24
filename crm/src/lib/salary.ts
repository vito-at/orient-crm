/**
 * Планы менеджеров и зарплата за месяц.
 * Факт: лиды, назначенные менеджеру и созданные в месяце; продажи — количество в сделках, оплаченных в месяце;
 * сумма продаж и прибыль — по этим сделкам (по курсам дня оплаты).
 * Зарплата = оклад + сумма продаж (или прибыль — задаётся у менеджера) × (процент + надбавка, если план по прибыли выполнен).
 * По умолчанию: 1 500 000 сум + 5% от суммы продаж.
 * Авиабилеты — отдельно: процент от чистой прибыли (flightPoolPct, 30%) каждого билета делится поровну между продавшей
 * и менеджерами, работавшими в день продажи (двое — по 15%, одна — 30%): работавшая получает долю и с чужих билетов
 * этого дня (решение владельца 07.11.2026, с начала учёта; раньше — только со своих).
 * Работала в день — с 26.10.2026 была «В работе» не меньше 4 часов за день (FLIGHT_MIN_ACTIVE_SEC, время копится, пока
 * переключатель включён и менеджер действует в CRM — см. lib/shift.ts). Раньше переключателя какое-то время не было:
 * за дни до 26.10.2026 считается по-старому — включала «В работе» или что-то делала в CRM (activityDays).
 * С 22.12.2026 (FLIGHT_SOLO_FROM) весь процент с прибыли авиабилета и тура получает продавший, без деления (решение владельца).
 * Туры с 07.11.2026 (TOUR_POOL_FROM) — так же, как авиабилеты (решение владельца); долю с тура считаем, когда
 * администратор указал себестоимость, до этого — 0.
 * Остальные услуги — оклад + процент от продаж/прибыли, как выше; авиабилеты и туры в эту базу не входят.
 * Страховки — всем 10% от суммы продажи, с 21.12.2026 — 15% от прибыли; тайская виза «только оплата» — 3% от суммы продажи
 * (сделка помечается при закрытии; «под ключ» — как остальные визы). См. COMMON_RULES и VISA_PAYMENT_ONLY_RULE.
 * Период расчёта у каждого менеджера свой — по дню выплаты (User.payDay, см. payPeriod): выплата в конце месяца —
 * календарный месяц, выплата 20-го — с 21-го числа прошлого месяца по 20-е этого (зарплата за ноябрь — с 21.10 по 20.11).
 * Лиды, продажи и доля с авиабилетов считаются за этот период; план, условия и выплаты — по месяцу выплаты.
 * Увольнение (User.leftAt — последний рабочий день): продажи по этот день включительно идут в зарплату, оклад — за
 * отработанные дни периода, в последний день доли с авиабилетов и туров нет (её билеты делят те, кто был в работе),
 * после него зарплата не начисляется (решение владельца 20.11.2026, Диора — 19.11.2026).
 * Учёт зарплаты в CRM начинается с «salaryStartAt» (настройки): учитываются только сделки, оплаченные с этого момента,
 * а месяцы целиком до него не считаются (расчёты за них вели вне CRM). Выплаты — частями, «Осталось» = к выплате − выплачено.
 */
import { Prisma, type CommissionBase, type Currency, type ServiceType } from "@prisma/client";
import { prisma } from "@/lib/db";
import { parseInputDate } from "@/lib/format";
import { convertCost, convertRevenue, dealProfitInSale, round2, toNum, type DealMoney } from "@/lib/money";
import { ratesOn } from "@/lib/rate-book";
import { getSettings } from "@/lib/refs";
import { loadRateBook } from "@/lib/rate-history";
import { dealRevenue } from "@/lib/reports/calc";
import { UZS_DEAL_MIN, USD_DEAL_MAX } from "@/lib/deals";
import { toInputDate } from "@/lib/format";
import { FLIGHT_MIN_ACTIVE_SEC } from "@/lib/shift";
import { dealCountry } from "@/lib/constants";

export { dealCountry };

export interface MonthRange {
  ym: string;
  from: Date;
  to: Date;
}

/** «2026-10» → границы месяца по Ташкенту; неверное значение — текущий месяц */
export function monthRange(ym: string | null | undefined, now = new Date()): MonthRange {
  const cur = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tashkent", year: "numeric", month: "2-digit" }).format(now).slice(0, 7);
  const v = ym && /^\d{4}-(0[1-9]|1[0-2])$/.test(ym) ? ym : cur;
  const [y, m] = v.split("-").map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  return { ym: v, from: parseInputDate(`${v}-01`)!, to: parseInputDate(`${next}-01`)! };
}

export const PAY_DAY_MAX = 28;

/** День выплаты зарплаты для новых менеджеров: всем 20-го (решение владельца 24.12.2026) */
export const DEFAULT_PAY_DAY = 20;

/**
 * Период зарплаты за месяц ym при выплате payDay-го числа: со дня после выплаты в прошлом месяце по день выплаты
 * включительно (по Ташкенту). Нет дня выплаты — календарный месяц.
 * since («2027-01») — с какого месяца действует день выплаты (переход с выплаты в конце месяца): месяцы раньше — календарные,
 * первый месяц — с 1-го числа по день выплаты (продажи прошлого месяца уже вошли в его зарплату и второй раз не считаются).
 */
export function payPeriod(ym: string, payDay: number | null | undefined, since?: string | null): { from: Date; to: Date } {
  const month = monthRange(ym);
  if (!payDay || payDay < 1 || payDay > PAY_DAY_MAX || (since && month.ym < since)) return { from: month.from, to: month.to };
  const day = String(payDay).padStart(2, "0");
  const after = (s: string) => new Date(parseInputDate(s)!.getTime() + 86_400_000);
  const from = after(`${shiftMonth(month.ym, -1)}-${day}`);
  return { from: since && month.ym === since && from < month.from ? month.from : from, to: after(`${month.ym}-${day}`) };
}

/**
 * Что записать сотруднику, когда в месяце ym указали день выплаты value (null — конец месяца); null — ничего не менять.
 * С конца месяца на число — с этого месяца (since = ym): прошлые месяцы остаются календарными и не пересчитываются.
 * Смена числа на другое число — с прежней даты начала; на «конец месяца» — для всех месяцев, как раньше.
 */
export function payDayUpdate(ym: string, payDay: number | null, since: string | null, value: number | null): { payDay: number | null; since: string | null } | null {
  if (value === payDayIn(ym, payDay, since)) return null;
  if (value === null) return { payDay: null, since: null };
  if (payDay === null) return { payDay: value, since: ym };
  // месяц до перехода: перенести начало на этот месяц
  if (since && ym < since) return { payDay: value, since: ym };
  return { payDay: value, since };
}

/** День выплаты, действующий в месяце ym: до payDaySince — конец месяца (null) */
export function payDayIn(ym: string, payDay: number | null | undefined, since: string | null | undefined): number | null {
  return payDay && !(since && ym < since) ? payDay : null;
}

/** Ключ месяца для колонки @db.Date: первое число по UTC (Prisma сохраняет дату по UTC) */
export const monthKey = (ym: string) => new Date(`${ym}-01T00:00:00Z`);

export function shiftMonth(ym: string, delta: number): string {
  const [y, m] = ym.split("-").map(Number);
  const i = y * 12 + (m - 1) + delta;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
}

export interface SalaryTerms {
  base: number;
  currency: Currency;
  pct: number;
  bonusPct: number;
  /** процент — от суммы продаж или от прибыли */
  from: CommissionBase;
}

export interface PlanValues {
  leads: number | null;
  sales: number | null;
  /** в долларах */
  profit: number | null;
}

export interface PlanFact {
  leads: number;
  sales: number;
  /** прибыль в долларах — для сравнения с планом */
  profitUsd: number;
  /** прибыль в валюте зарплаты без авиабилетов — для комиссии от прибыли */
  profitSalary: number;
  /** сумма продаж в долларах — для показа */
  revenueUsd: number;
  /** сумма продаж в валюте зарплаты без авиабилетов — для комиссии от продаж */
  revenueSalary: number;
  /** прибыль с проданных авиабилетов (валюта зарплаты) */
  flightProfitSalary: number;
  /** доля с прибыли авиабилетов (валюта зарплаты) — см. flightShares */
  flightCommission: number;
  /** начислено по особым процентам (SalaryRule) — эти сделки не входят в revenueSalary/profitSalary */
  ruleCommission?: number;
  /** фиксированная оплата за проданные единицы (SalesBonus, например 5 $ за визу в ОАЭ) — вместо процента с этих сделок, в валюте зарплаты */
  bonusSalary?: number;
  /** сделки, у которых администратор ещё не указал себестоимость: их прибыль не идёт в план и комиссию от прибыли */
  pendingCost?: number;
}

export interface PayoutRow {
  plan: PlanValues;
  fact: PlanFact;
  /** выполнение плана 0..1+ (null — план не задан) */
  done: { leads: number | null; sales: number | null; profit: number | null };
  planMet: boolean;
  ratePct: number;
  commission: number;
  base: number;
  total: number;
  currency: Currency;
}

const ratio = (fact: number, plan: number | null) => (plan && plan > 0 ? fact / plan : null);

/** Чистая функция расчёта — покрыта тестом */
export function calcPayout(terms: SalaryTerms, plan: PlanValues, fact: PlanFact): PayoutRow {
  const done = { leads: ratio(fact.leads, plan.leads), sales: ratio(fact.sales, plan.sales), profit: ratio(fact.profitUsd, plan.profit) };
  const planMet = done.profit !== null && done.profit >= 1;
  const ratePct = terms.pct + (planMet ? terms.bonusPct : 0);
  // убыточный месяц не уменьшает оклад
  const basis = terms.from === "PROFIT" ? fact.profitSalary : fact.revenueSalary;
  const commission = round2((Math.max(0, basis) * ratePct) / 100 + Math.max(0, fact.flightCommission) + Math.max(0, fact.ruleCommission ?? 0) + Math.max(0, fact.bonusSalary ?? 0));
  return { plan, fact, done, planMet, ratePct, commission, base: terms.base, total: round2(terms.base + commission), currency: terms.currency };
}

/**
 * Доли с авиабилетов: прибыль каждого билета × (процент / число менеджеров «В работе» в день продажи) — каждому из них.
 * Продавшая считается работавшей в этот день, даже если не включила переключатель. Билет в убыток даёт 0 — из зарплаты
 * менеджера убыток не вычитается (решение владельца 06.11.2026).
 */
export function flightShares(deals: { sellerId: string; day: string; profit: number }[], workers: Map<string, Set<string>>, poolPct: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const d of deals) {
    const s = flightShare(d, workers, poolPct);
    for (const id of s.members) out.set(id, (out.get(id) ?? 0) + s.share);
  }
  for (const [k, v] of out) out.set(k, round2(v));
  return out;
}

/** С этого дня оплаты (по Ташкенту) весь процент с прибыли авиабилета и тура получает продавший — без деления с работавшими в тот день (решение владельца 22.12.2026) */
export const FLIGHT_SOLO_FROM = "2026-12-22";

/** Авиабилет или тур, проданный с FLIGHT_SOLO_FROM: процент с прибыли целиком продавшему */
export const soloFlight = (d: { serviceType: ServiceType | null; paidAt: Date }) => (d.serviceType === "FLIGHTS" || d.serviceType === "TOUR") && toInputDate(d.paidAt) >= FLIGHT_SOLO_FROM;

/**
 * Доля каждого из делящих один билет, кто делит (продавшая и работавшие в тот день) и сколько их.
 * solo — весь процент продавшему (авиабилеты и туры с FLIGHT_SOLO_FROM), в том числе в его последний рабочий день.
 */
export function flightShare(d: { sellerId: string; day: string; profit: number; sellerOut?: boolean; solo?: boolean }, workers: Map<string, Set<string>>, poolPct: number) {
  if (d.solo) return { share: Math.max(0, (d.profit * poolPct) / 100), team: 1, pct: poolPct, members: new Set([d.sellerId]) };
  const team = new Set(workers.get(d.day) ?? []);
  // продавшая в свой последний рабочий день (увольнение) в деление не входит
  if (d.sellerOut) team.delete(d.sellerId);
  else team.add(d.sellerId);
  if (!team.size) return { share: 0, team: 0, pct: 0, members: team };
  return { share: Math.max(0, (d.profit * poolPct) / 100 / team.size), team: team.size, pct: poolPct / team.size, members: team };
}

export interface SalaryRuleView {
  id: string;
  serviceType: ServiceType;
  /** русское название страны визы; null — любые сделки услуги */
  country: string | null;
  pct: number;
  from: CommissionBase;
  /** «2026-10-25» — с этого дня оплаты включительно */
  fromDate: string;
}

/** Особый процент для сделки: правило той же услуги (и страны), действующее на день оплаты; из нескольких — самое позднее */
export function ruleForDeal(deal: { serviceType: ServiceType | null; product: string; paidAt: Date }, rules: SalaryRuleView[]): SalaryRuleView | null {
  if (!deal.serviceType || !rules.length) return null;
  const day = toInputDate(deal.paidAt);
  const country = deal.serviceType === "VISA" ? dealCountry(deal.product) : null;
  const fit = rules.filter((r) => r.serviceType === deal.serviceType && r.fromDate <= day && (r.country === null || r.country === country));
  // правило для конкретной страны важнее общего; среди равных — начавшееся позже
  return fit.sort((a, b) => Number(b.country !== null) - Number(a.country !== null) || b.fromDate.localeCompare(a.fromDate))[0] ?? null;
}

export interface SalesBonusView {
  id: string;
  serviceType: ServiceType;
  country: string | null;
  amount: number;
  currency: Currency;
  fromDate: string;
}

/**
 * Фиксированная оплата за сделку (вместо процента): правило той же услуги (и страны), действующее на день оплаты;
 * из нескольких — для страны важнее общего, среди равных — начавшееся позже. Сумма — за каждую единицу
 * (для визы — за каждое заявление, по количеству в сделке).
 */
export function bonusForDeal(deal: { serviceType: ServiceType | null; product: string; paidAt: Date; quantity: number }, bonuses: SalesBonusView[]): { amount: number; currency: Currency } | null {
  const b = ruleForDeal(deal, bonuses.map((x) => ({ ...x, pct: 0, from: "REVENUE" as const })));
  if (!b) return null;
  const found = bonuses.find((x) => x.id === b.id)!;
  return { amount: round2(found.amount * Math.max(1, deal.quantity)), currency: found.currency };
}

/** С этого дня оплаты (по Ташкенту) туры считаются как авиабилеты: доля с 30% прибыли вместо процента с продаж */
export const TOUR_POOL_FROM = "2026-11-07";

/** Сделка идёт в деление процента с прибыли (авиабилеты; туры — с TOUR_POOL_FROM), а не в процент с продаж */
export const inProfitPool = (d: { serviceType: ServiceType | null; paidAt: Date }) =>
  d.serviceType === "FLIGHTS" || (d.serviceType === "TOUR" && toInputDate(d.paidAt) >= TOUR_POOL_FROM);

/** С этого дня оплаты (по Ташкенту) со страховок — 15% от прибыли вместо 10% от суммы продажи (решение владельца 19.12.2026) */
export const INSURANCE_PROFIT_FROM = "2026-12-21";

/**
 * Общие проценты для всех менеджеров вместо обычного: со страховок — 10% от суммы продажи (решение владельца 07.11.2026),
 * с INSURANCE_PROFIT_FROM — 15% от прибыли (себестоимость страховки менеджер указывает сам при закрытии сделки).
 */
export const COMMON_RULES: SalaryRuleView[] = [
  { id: "common-insurance", serviceType: "INSURANCE", country: null, pct: 10, from: "REVENUE", fromDate: "2000-01-01" },
  { id: "common-insurance-profit", serviceType: "INSURANCE", country: null, pct: 15, from: "PROFIT", fromDate: INSURANCE_PROFIT_FROM },
];

/**
 * Тайская виза «только оплата» (клиент сам заполнил анкеты, мы только оплачиваем визу) — 3% от суммы продажи всем
 * менеджерам вместо обычного процента и особых правил (решение владельца 19.12.2026). «Под ключ» — как раньше.
 */
export const VISA_PAYMENT_ONLY_RULE: SalaryRuleView = { id: "common-visa-payment-only", serviceType: "VISA", country: null, pct: 3, from: "REVENUE", fromDate: "2000-01-01" };

/**
 * Особый процент сделки: «только оплата» визы — 3%; иначе из своих правил менеджера (только продажи до
 * PERSONAL_RULES_UNTIL) и общих (страховки) — начавшееся позже (свой — при равной дате).
 */
export function dealRule(deal: { serviceType: ServiceType | null; product: string; paidAt: Date; visaPaymentOnly?: boolean }, rules: SalaryRuleView[]): SalaryRuleView | null {
  if (deal.serviceType === "VISA" && deal.visaPaymentOnly) return VISA_PAYMENT_ONLY_RULE;
  // особые проценты менеджеров отменены с PERSONAL_RULES_UNTIL — у всех одинаковые условия
  const personal = toInputDate(deal.paidAt) < PERSONAL_RULES_UNTIL ? rules : [];
  return ruleForDeal(deal, [...personal, ...COMMON_RULES]);
}

/** Особые проценты менеджеров (SalaryRule) действуют только для сделок, оплаченных до этого дня (по Ташкенту): с него у всех одинаковые условия (решение владельца 22.12.2026) */
export const PERSONAL_RULES_UNTIL = "2026-12-22";

/** С этого дня (по Ташкенту) в деление авиабилетов входят только те, кто был «В работе» не меньше 4 часов */
export const SHIFT_RULE_FROM = "2026-10-26";

/**
 * Кто работал в какой день (для деления процента с авиабилетов): с SHIFT_RULE_FROM — «В работе» не меньше 4 часов,
 * раньше — включал «В работе» или что-то делал в CRM (activity).
 */
export function flightWorkers(shiftDays: { userId: string; day: string; activeSec: number }[], activity: { userId: string; day: string }[]): Map<string, Set<string>> {
  const workers = new Map<string, Set<string>>();
  const add = (day: string, userId: string) => workers.set(day, (workers.get(day) ?? new Set()).add(userId));
  for (const s of shiftDays) if (s.day < SHIFT_RULE_FROM || s.activeSec >= FLIGHT_MIN_ACTIVE_SEC) add(s.day, s.userId);
  for (const a of activity) if (a.day < SHIFT_RULE_FROM) add(a.day, a.userId);
  return workers;
}

/**
 * Строка расшифровки зарплаты — сделка и что за неё начислено:
 * PCT — обычный процент (с надбавкой за план), RULE — особый процент, BONUS — фиксированная оплата за единицы,
 * FLIGHT — доля с прибыли авиабилета. Суммы base и earned — в валюте зарплаты.
 */
export interface SalaryLine {
  dealId: string;
  leadId: string;
  leadName: string;
  paidAt: string;
  product: string;
  quantity: number;
  kind: "PCT" | "RULE" | "BONUS" | "FLIGHT";
  /** FLIGHT: кто продал, если не сам менеджер (доля с чужого билета в день, когда менеджер был в работе) */
  seller: string | null;
  /** сумма сделки в её валюте */
  amount: number;
  currency: Currency;
  /** от чего считается: сумма продажи или прибыль (валюта зарплаты); null — себестоимость не указана, от прибыли пока 0 */
  base: number | null;
  from: CommissionBase | null;
  /** процент; для FLIGHT — доля менеджера в процентах от прибыли; для BONUS — null */
  pct: number | null;
  /** FLIGHT: сколько менеджеров были «В работе» в день продажи */
  team: number | null;
  /** BONUS: оплата за единицу и её валюта */
  unit: { amount: number; currency: Currency } | null;
  earned: number;
}

export interface ManagerMonth extends PayoutRow {
  userId: string;
  name: string;
  /** false — менеджер отключён (уволен), показывается, пока у него есть продажи, лиды или выплаты за месяц */
  isActive: boolean;
  terms: SalaryTerms;
  /** с какого месяца действуют условия («2026-10»); null — с самого начала */
  termsSince: string | null;
  /** особые проценты с отдельных услуг */
  rules: SalaryRuleView[];
  /** месяц входит в учёт зарплаты CRM (не целиком до даты начала учёта) */
  tracked: boolean;
  /** продажи считаются не с начала периода, а с даты начала учёта (ISO) */
  countedFrom: string | null;
  /** день выплаты зарплаты; null — в конце месяца */
  payDay: number | null;
  /** последний рабочий день (YYYY-MM-DD), если уволен */
  leftAt: string | null;
  /** оклад за отработанные дни: сколько дней из скольких (только при увольнении в этом периоде) */
  baseDays: { worked: number; total: number } | null;
  /** период расчёта: с from (ISO) до to (ISO, не включая) */
  period: { from: string; to: string };
  paid: number;
  /** к выплате − выплачено (отрицательное — переплата) */
  left: number;
  payouts: { id: string; amount: number; currency: Currency; paidAt: string; note: string | null }[];
  /** расшифровка: что начислено за каждую сделку периода */
  lines: SalaryLine[];
}

/** Условия до этой даты считаем «с самого начала» (запись миграции) */
const TERMS_EPOCH = "2000-01";

/** Планы, факт и зарплата менеджеров за месяц (managerId — только один) */
export async function loadManagerMonths(range: MonthRange, managerId: string | null): Promise<ManagerMonth[]> {
  const settings = await getSettings();
  const book = await loadRateBook(settings);
  const rate = toNum(settings.usdRate);
  const costRate = toNum(settings.usdRateCost);
  // у менеджеров с выплатой не в конце месяца период сдвинут — выбираем данные сразу за все возможные периоды
  const wide = { from: payPeriod(range.ym, 1).from, to: range.to };
  const users = await prisma.user.findMany({
    // отключённый (уволенный) менеджер остаётся в месяцах, где у него есть продажи, лиды или выплаты: его зарплату нужно закрыть
    where: managerId
      ? { role: "MANAGER", id: managerId }
      : {
          role: "MANAGER",
          OR: [
            { isActive: true },
            { deals: { some: { paidAt: { gte: wide.from, lt: wide.to } } } },
            { leads: { some: { createdAt: { gte: wide.from, lt: wide.to } } } },
            { salaryPaid: { some: { month: monthKey(range.ym) } } },
          ],
        },
    orderBy: { name: "asc" },
    include: {
      plans: { where: { month: monthKey(range.ym) } },
      // условия, действующие в этом месяце: последняя запись, начавшаяся не позже него
      salaryTerms: { where: { fromMonth: { lte: monthKey(range.ym) } }, orderBy: { fromMonth: "desc" }, take: 1 },
      salaryRules: { orderBy: { fromDate: "asc" } },
    },
  });
  const ids = users.map((u) => u.id);
  const start = settings.salaryStartAt;
  const dayKeyOf = (d: Date) => new Date(`${toInputDate(d)}T00:00:00Z`);
  const dealSelect = {
    id: true,
    leadId: true,
    lead: { select: { name: true } },
    manager: { select: { name: true } },
    managerId: true,
    amount: true,
    cost: true,
    currency: true,
    costCurrency: true,
    paidAt: true,
    quantity: true,
    serviceType: true,
    costConfirmed: true,
    product: true,
    visaPaymentOnly: true,
  } as const;
  const [leads, deals, poolDeals, shiftDays, payouts, bonusRows] = await Promise.all([
    prisma.lead.findMany({ where: { managerId: { in: ids }, createdAt: { gte: wide.from, lt: wide.to } }, select: { managerId: true, createdAt: true } }),
    prisma.deal.findMany({
      where: { managerId: { in: ids }, paidAt: { gte: wide.from, lt: wide.to } },
      select: dealSelect,
      orderBy: { paidAt: "asc" },
    }),
    // авиабилеты и туры всех менеджеров по продажам: доля с них идёт и тем, кто был в работе в день продажи
    prisma.deal.findMany({
      where: { serviceType: { in: ["FLIGHTS", "TOUR"] }, manager: { role: "MANAGER" }, paidAt: { gte: wide.from, lt: wide.to } },
      select: dealSelect,
      orderBy: { paidAt: "asc" },
    }),
    // кто был «В работе» в дни месяца и сколько — все менеджеры по продажам, а не только показанные (делим процент с авиабилетов);
    // администраторы и визовики в деление не входят, даже если раньше были менеджерами
    prisma.shiftDay.findMany({ where: { day: { gte: dayKeyOf(wide.from), lt: dayKeyOf(wide.to) }, user: { role: "MANAGER" } } }),
    prisma.salaryPayout.findMany({ where: { userId: { in: ids }, month: monthKey(range.ym) }, orderBy: { paidAt: "asc" } }),
    prisma.salesBonus.findMany({ orderBy: { fromDate: "asc" } }),
  ]);
  const bonuses: SalesBonusView[] = bonusRows.map((b) => ({ id: b.id, serviceType: b.serviceType, country: b.country, amount: toNum(b.amount), currency: b.currency, fromDate: b.fromDate.toISOString().slice(0, 10) }));
  // уволенные: последний рабочий день по всем менеджерам — в этот день и позже они не делят авиабилеты и туры
  const leftRows = await prisma.user.findMany({ where: { role: "MANAGER", leftAt: { not: null } }, select: { id: true, leftAt: true } });
  const leftDay = new Map(leftRows.map((r) => [r.id, r.leftAt!.toISOString().slice(0, 10)]));
  const workersAll = flightWorkers(
    shiftDays.map((s) => ({ userId: s.userId, day: s.day.toISOString().slice(0, 10), activeSec: s.activeSec })),
    range.ym <= SHIFT_RULE_FROM.slice(0, 7) ? await activityDays(wide) : [],
  );
  const workers = new Map([...workersAll].map(([day, ids]) => [day, new Set([...ids].filter((id) => !(leftDay.get(id) && day >= leftDay.get(id)!)))]));
  const poolPct = toNum(settings.flightPoolPct);
  const rows = users.map((u) => {
    const paySince = u.payDaySince ? u.payDaySince.toISOString().slice(0, 7) : null;
    const full = payPeriod(range.ym, u.payDay, paySince);
    // уволен — период заканчивается последним рабочим днём (включительно); после него — пустой
    const leftEnd = u.leftAt ? new Date(parseInputDate(u.leftAt.toISOString().slice(0, 10))!.getTime() + 86_400_000) : null;
    const period = leftEnd && leftEnd < full.to ? { from: full.from, to: leftEnd > full.from ? leftEnd : full.from } : full;
    const dayMs = 86_400_000;
    const baseDays =
      period.to < full.to ? { worked: Math.round((period.to.getTime() - period.from.getTime()) / dayMs), total: Math.round((full.to.getTime() - full.from.getTime()) / dayMs) } : null;
    // период, последний день которого (день выплаты) уже до начала учёта, — «до учёта»: зарплату за него выдали вне CRM
    // (Сабине выплата 20-го, учёт с 20.10 — её октябрь 21.09–20.10 закрыт вне CRM)
    const tracked = !start || full.to.getTime() - 86_400_000 > start.getTime();
    // в периоде начала учёта комиссия — только с даты начала; периоды до учёта показывают продажи как есть, без начислений
    const dealsFrom = tracked && start && start > period.from ? start : period.from;
    const own = deals
      .filter((d) => d.managerId === u.id && d.paidAt >= dealsFrom && d.paidAt < period.to)
      .map((d) => ({ ...d, amount: toNum(d.amount), cost: toNum(d.cost) }));
    const rules: SalaryRuleView[] = u.salaryRules.map((r) => ({
      id: r.id,
      serviceType: r.serviceType,
      country: r.country,
      pct: toNum(r.pct),
      from: r.commissionFrom,
      fromDate: r.fromDate.toISOString().slice(0, 10),
    }));
    // авиабилеты и туры (с 07.11.2026) — доля с прибыли; тур без себестоимости пока даёт 0
    const flights = own.filter(inProfitPool);
    // сделки с особым процентом (например, 9% с виз в Таиланд) — вместо обычного процента
    // фиксированная оплата за единицу (например, 5 $ за визу в ОАЭ) — тоже вместо процента; особый процент менеджера важнее
    const special = own
      .filter((d) => !inProfitPool(d))
      .map((d) => {
        // «только оплата» визы — 3%; свой особый процент менеджера или общий (страховка — всем), см. dealRule
        const rule = dealRule(d, rules);
        return { d, rule, bonus: rule ? null : bonusForDeal(d, bonuses) };
      });
    const other = special.filter((x) => !x.rule && !x.bonus).map((x) => x.d);
    // пока себестоимость не указана, прибыль сделки неизвестна (себестоимость 0 завысила бы план, надбавку и комиссию от прибыли)
    const confirmed = own.filter((d) => d.costConfirmed);
    const st = u.salaryTerms[0];
    const terms: SalaryTerms = st
      ? { base: toNum(st.base), currency: st.currency, pct: toNum(st.pct), bonusPct: toNum(st.bonusPct), from: st.commissionFrom }
      : { base: toNum(u.salaryBase), currency: u.salaryCurrency, pct: toNum(u.commissionPct), bonusPct: toNum(u.planBonusPct), from: u.commissionFrom };
    const since = st ? st.fromMonth.toISOString().slice(0, 7) : null;
    const termsSince = since && since > TERMS_EPOCH ? since : null;
    const money = (currency: Currency) => ({ currency, rate, costRate, book });
    // прибыль — как в карточке сделки: в валюте продажи, затем одним курсом дня в валюту зарплаты.
    // Иначе продажа и себестоимость в долларах шли бы в сумы по разным курсам и билет с прибылью $3 давал бы минус.
    const salaryProfit = (d: DealMoney & { paidAt: Date }, currency: Currency) => {
      const r = ratesOn(book, d.paidAt);
      const p = dealProfitInSale(d, r);
      return p >= 0 ? convertRevenue(p, d.currency, currency, r) : convertCost(p, d.currency, currency, r);
    };
    const poolProfit = (d: (typeof own)[number]) => (d.costConfirmed ? salaryProfit(d, terms.currency) : 0);
    const profitIn = (currency: Currency, list = own) => round2(list.reduce((s, d) => s + salaryProfit(d, currency), 0));
    const revenueIn = (currency: Currency, list = own) => round2(list.reduce((s, d) => s + dealRevenue(d, money(currency)), 0));
    // доля с каждого билета и тура периода, который делит этот менеджер: свой — всегда, чужой — если был в работе в тот день
    const pool = poolDeals
      .map((d) => ({ ...d, amount: toNum(d.amount), cost: toNum(d.cost) }))
      .filter((d) => d.managerId && inProfitPool(d) && d.paidAt >= dealsFrom && d.paidAt < period.to)
      .map((d) => {
        const day = toInputDate(d.paidAt);
        const out = leftDay.get(d.managerId!);
        return { d, s: flightShare({ sellerId: d.managerId!, day, profit: poolProfit(d), sellerOut: !!out && day >= out, solo: soloFlight(d) }, workers, poolPct) };
      })
      .filter((x) => x.s.members.has(u.id));
    const flightCommission = round2(pool.reduce((sum, x) => sum + x.s.share, 0));
    const fact: PlanFact = {
      leads: leads.filter((l) => l.managerId === u.id && l.createdAt >= period.from && l.createdAt < period.to).length,
      sales: own.reduce((s, d) => s + d.quantity, 0),
      profitUsd: profitIn("USD", confirmed),
      // сделка в убыток в процент от прибыли идёт как 0: убыток не уменьшает начисления с других сделок
      profitSalary: round2(other.filter((d) => d.costConfirmed).reduce((s, d) => s + Math.max(0, salaryProfit(d, terms.currency)), 0)),
      revenueUsd: revenueIn("USD"),
      revenueSalary: revenueIn(terms.currency, other),
      flightProfitSalary: profitIn(terms.currency, flights),
      flightCommission,
      ruleCommission: round2(
        special.reduce((sum, { d, rule }) => {
          if (!rule) return sum;
          // от прибыли — только когда себестоимость известна
          const base = rule.from === "PROFIT" ? (d.costConfirmed ? salaryProfit(d, terms.currency) : 0) : dealRevenue(d, money(terms.currency));
          return sum + (Math.max(0, base) * rule.pct) / 100;
        }, 0),
      ),
      // фиксированная оплата за проданные единицы — по курсу дня оплаты сделки
      bonusSalary: round2(
        special.reduce((sum, { d, bonus }) => (bonus ? sum + convertCost(bonus.amount, bonus.currency, terms.currency, ratesOn(book, d.paidAt)) : sum), 0),
      ),
      pendingCost: own.length - confirmed.length,
    };
    const p = u.plans[0];
    const plan: PlanValues = { leads: p?.leads ?? null, sales: p?.sales ?? null, profit: p?.profit === null || p?.profit === undefined ? null : toNum(p.profit) };
    // уволен в этом периоде — оклад за отработанные дни (1 500 000 ÷ 30 × 19)
    const pay = calcPayout(baseDays ? { ...terms, base: round2((terms.base * baseDays.worked) / baseDays.total) } : terms, plan, fact);
    // месяц до начала учёта: зарплату за него платили вне CRM
    if (!tracked) Object.assign(pay, { commission: 0, base: 0, total: 0 });
    const line = (d: (typeof own)[number] | (typeof pool)[number]["d"], x: Pick<SalaryLine, "kind" | "base" | "from" | "pct" | "team" | "unit" | "earned">): SalaryLine => ({
      dealId: d.id,
      leadId: d.leadId,
      leadName: d.lead.name,
      paidAt: d.paidAt.toISOString(),
      product: d.product,
      quantity: d.quantity,
      amount: toNum(d.amount),
      currency: d.currency,
      seller: null,
      ...x,
      earned: round2(x.earned),
    });
    const salaryBase = (d: (typeof own)[number], from: CommissionBase) =>
      from === "PROFIT" ? (d.costConfirmed ? salaryProfit(d, terms.currency) : null) : dealRevenue(d, money(terms.currency));
    const poolLines = pool.map(({ d, s }) => ({
      ...line(d, { kind: "FLIGHT", base: d.costConfirmed ? poolProfit(d) : null, from: "PROFIT", pct: round2(s.pct), team: s.team, unit: null, earned: s.share }),
      seller: d.managerId === u.id ? null : (d.manager?.name ?? null),
    }));
    const lines: SalaryLine[] = tracked
      ? own
          .filter((d) => !inProfitPool(d))
          .map((d) => {
          const x = special.find((y) => y.d === d)!;
          if (x.rule) {
            const base = salaryBase(d, x.rule.from);
            return line(d, { kind: "RULE", base, from: x.rule.from, pct: x.rule.pct, team: null, unit: null, earned: (Math.max(0, base ?? 0) * x.rule.pct) / 100 });
          }
          if (x.bonus) {
            const earned = convertCost(x.bonus.amount, x.bonus.currency, terms.currency, ratesOn(book, d.paidAt));
            const unit = { amount: round2(x.bonus.amount / Math.max(1, d.quantity)), currency: x.bonus.currency };
            return line(d, { kind: "BONUS", base: null, from: null, pct: null, team: null, unit, earned });
          }
          const base = salaryBase(d, terms.from);
          return line(d, { kind: "PCT", base, from: terms.from, pct: pay.ratePct, team: null, unit: null, earned: (Math.max(0, base ?? 0) * pay.ratePct) / 100 });
          })
          .concat(poolLines)
          .sort((a, b) => a.paidAt.localeCompare(b.paidAt))
      : [];
    const mine = payouts.filter((p) => p.userId === u.id);
    // выплата могла быть в другой валюте (валюту условий сменили) — пересчёт по курсу дня выплаты
    const inTerms = (p: (typeof mine)[number]) => convertCost(toNum(p.amount), p.currency, terms.currency, ratesOn(book, p.paidAt));
    const paid = round2(mine.reduce((s, p) => s + inTerms(p), 0));
    return {
      userId: u.id,
      name: u.name,
      isActive: u.isActive,
      terms,
      termsSince,
      rules,
      ...pay,
      tracked,
      countedFrom: tracked && dealsFrom > period.from ? dealsFrom.toISOString() : null,
      payDay: payDayIn(range.ym, u.payDay, paySince),
      leftAt: u.leftAt ? u.leftAt.toISOString().slice(0, 10) : null,
      baseDays,
      period: { from: period.from.toISOString(), to: period.to.toISOString() },
      paid,
      left: round2(pay.total - paid),
      payouts: mine.map((p) => ({ id: p.id, amount: toNum(p.amount), currency: p.currency, paidAt: p.paidAt.toISOString(), note: p.note })),
      lines,
    };
  });
  // после последнего рабочего дня уволенный в зарплате не показывается (если за период нет выплат)
  return rows.filter((r) => !(r.baseDays && r.baseDays.worked === 0 && !r.payouts.length));
}

/**
 * Дни (по Ташкенту), в которые менеджер работал в CRM: менял лиды (история), писал комментарии, отвечал клиентам в чатах,
 * закрывал сделки. Нужны только для дней до SHIFT_RULE_FROM, когда переключателя «В работе» не было.
 */
export async function activityDays(range: { from: Date; to: Date }): Promise<{ userId: string; day: string }[]> {
  const day = (col: Prisma.Sql) => Prisma.sql`to_char(${col} + interval '5 hours', 'YYYY-MM-DD')`;
  return prisma.$queryRaw<{ userId: string; day: string }[]>`
    SELECT DISTINCT a."userId", a.day FROM (
      SELECT h."userId" AS "userId", ${day(Prisma.sql`h."createdAt"`)} AS day FROM "LeadHistory" h
        WHERE h."userId" IS NOT NULL AND h."createdAt" >= ${range.from} AND h."createdAt" < ${range.to}
      UNION SELECT c."authorId", ${day(Prisma.sql`c."createdAt"`)} FROM "Comment" c
        WHERE c."createdAt" >= ${range.from} AND c."createdAt" < ${range.to}
      UNION SELECT m."senderId", ${day(Prisma.sql`m."createdAt"`)} FROM "ChatMessage" m
        WHERE m."senderId" IS NOT NULL AND m."createdAt" >= ${range.from} AND m."createdAt" < ${range.to}
      UNION SELECT d."managerId", ${day(Prisma.sql`d."createdAt"`)} FROM "Deal" d
        WHERE d."managerId" IS NOT NULL AND d."createdAt" >= ${range.from} AND d."createdAt" < ${range.to}
    ) a JOIN "User" u ON u.id = a."userId" WHERE u.role = 'MANAGER'`;
}

export interface CurrencyIssue {
  dealId: string;
  leadId: string;
  leadName: string;
  manager: string | null;
  product: string;
  paidAt: string;
  amount: number;
  currency: Currency;
  cost: number;
  costCurrency: Currency;
}

/**
 * Сделки, где сумма не похожа на валюту (см. currencyMismatch): сумы, сохранённые как доллары, и наоборот.
 * Из-за них в тысячи раз завышаются продажи и зарплата — администратор исправляет такие сделки в карточке лида.
 */
export async function loadCurrencyIssues(): Promise<CurrencyIssue[]> {
  const rows = await prisma.deal.findMany({
    where: {
      OR: [
        { currency: "USD", amount: { gte: USD_DEAL_MAX } },
        { currency: "UZS", amount: { gt: 0, lt: UZS_DEAL_MIN } },
        { costCurrency: "USD", cost: { gte: USD_DEAL_MAX } },
        { costCurrency: "UZS", cost: { gt: 0, lt: UZS_DEAL_MIN } },
      ],
    },
    orderBy: { paidAt: "desc" },
    take: 50,
    select: { id: true, leadId: true, product: true, paidAt: true, amount: true, currency: true, cost: true, costCurrency: true, lead: { select: { name: true } }, manager: { select: { name: true } } },
  });
  return rows.map((d) => ({
    dealId: d.id,
    leadId: d.leadId,
    leadName: d.lead.name,
    manager: d.manager?.name ?? null,
    product: d.product,
    paidAt: d.paidAt.toISOString(),
    amount: toNum(d.amount),
    currency: d.currency,
    cost: toNum(d.cost),
    costCurrency: d.costCurrency,
  }));
}
