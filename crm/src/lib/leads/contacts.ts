/** Кому открыты контакты клиента: менеджер видит номер только у лидов, которые взял в работу */
import type { Prisma } from "@prisma/client";
import { maskContacts, normalizePhone } from "@/lib/phone";
import type { CurrentUser } from "@/lib/session";

type LeadOwner = { managerId: string | null; takenAt: Date | null };

/** Лид, который менеджер взял в работу: контакты открыты, в общий список сам не возвращается */
export const takenBy = (userId: string) => ({ managerId: userId, takenAt: { not: null } }) satisfies Prisma.LeadWhereInput;

/** Номер и другие контакты клиента менеджер видит только у лидов, которые взял в работу (решение владельца 22.12.2026). */
export function contactsHidden(user: Pick<CurrentUser, "id" | "role">, lead: LeadOwner): boolean {
  return user.role === "MANAGER" && !(lead.managerId === user.id && lead.takenAt);
}

/** Имя и номер лида для показа пользователю: у невзятого лида номера нет, а в имени он скрыт */
export function leadContacts(user: Pick<CurrentUser, "id" | "role">, lead: LeadOwner & { name: string; phone: string | null; phoneRaw: string | null }) {
  const hidden = contactsHidden(user, lead);
  return { hidden, name: hidden ? maskContacts(lead.name) : lead.name, phone: hidden ? null : (lead.phone ?? lead.phoneRaw) };
}

/** Скрывать ли контакты в переписке. Личный Telegram сотрудника (accountId) менеджер видит только свой — там скрывать нечего. */
export function chatContactsHidden(user: Pick<CurrentUser, "id" | "role">, conv: { accountId: string | null; lead: LeadOwner | null }): boolean {
  if (user.role !== "MANAGER" || conv.accountId) return false;
  return !conv.lead || contactsHidden(user, conv.lead);
}

/**
 * Поиск лидов по номеру. По части номера менеджер ищет только среди взятых им лидов — иначе скрытый номер можно подобрать
 * по цифрам; по полному номеру (клиент сам позвонил) — среди всех видимых.
 */
export function phoneSearch(user: Pick<CurrentUser, "id" | "role">, q: string): Prisma.LeadWhereInput[] {
  const digits = q.replace(/\D/g, "");
  if (digits.length < 3) return [];
  const part: Prisma.LeadWhereInput = { phone: { contains: digits } };
  if (user.role !== "MANAGER") return [part];
  const full = normalizePhone(q);
  return [{ AND: [takenBy(user.id), part] }, ...(full ? [{ phone: full }] : [])];
}

/** Поиск лидов по имени или номеру. Цифры в имени (клиент вписал туда номер) у невзятых лидов тоже не подбираются. */
export function leadSearch(user: Pick<CurrentUser, "id" | "role">, q: string): Prisma.LeadWhereInput {
  const name: Prisma.LeadWhereInput = { name: { contains: q, mode: "insensitive" } };
  const guess = user.role === "MANAGER" && /\d/.test(q);
  return { OR: [guess ? { AND: [takenBy(user.id), name] } : name, ...phoneSearch(user, q)] };
}
