import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/session", () => ({ AccessError: class extends Error {} }));
vi.mock("@/lib/db", () => ({ prisma: {} }));

const { clientScope } = await import("@/lib/access");
const { chatContactsHidden, contactsHidden, leadContacts, leadSearch, phoneSearch } = await import("@/lib/leads/contacts");
const { maskContacts } = await import("@/lib/phone");
const { answerForUntaken } = await import("@/lib/meta/parse");

/** Решение владельца 22.12.2026: номер менеджер видит только после того, как взял лид */
const as = (role: "ADMIN" | "MANAGER", id = "m1") => ({ id, name: id, login: id, role });
const lead = (managerId: string | null, taken: boolean) => ({ managerId, takenAt: taken ? new Date() : null, name: "Али 90 123 45 67", phone: "+998901234567", phoneRaw: "901234567" });

describe("контакты лида", () => {
  it("менеджеру открыты только у взятого им лида, администратору — всегда", () => {
    expect(contactsHidden(as("MANAGER"), lead(null, false))).toBe(true);
    expect(contactsHidden(as("MANAGER"), lead("m1", false))).toBe(true); // выдан автоматически, ещё не взят
    expect(contactsHidden(as("MANAGER"), lead("m2", true))).toBe(true);
    expect(contactsHidden(as("MANAGER"), lead("m1", true))).toBe(false);
    expect(contactsHidden(as("ADMIN"), lead(null, false))).toBe(false);
  });

  it("у невзятого лида нет номера ни в поле, ни в имени", () => {
    expect(leadContacts(as("MANAGER"), lead(null, false))).toEqual({ hidden: true, name: "Али •••", phone: null });
    expect(leadContacts(as("MANAGER"), lead("m1", true)).phone).toBe("+998901234567");
  });

  it("переписка: личный Telegram менеджера не скрывается, общая без лида или с невзятым лидом — скрывается", () => {
    expect(chatContactsHidden(as("MANAGER"), { accountId: "a", lead: null })).toBe(false);
    expect(chatContactsHidden(as("MANAGER"), { accountId: null, lead: null })).toBe(true);
    expect(chatContactsHidden(as("MANAGER"), { accountId: null, lead: lead("m1", false) })).toBe(true);
    expect(chatContactsHidden(as("MANAGER"), { accountId: null, lead: lead("m1", true) })).toBe(false);
    expect(chatContactsHidden(as("ADMIN"), { accountId: null, lead: null })).toBe(false);
  });

  it("по части номера менеджер ищет только среди взятых лидов, по полному — среди всех", () => {
    const mine = { AND: [{ managerId: "m1", takenAt: { not: null } }, { phone: { contains: "9012" } }] };
    expect(phoneSearch(as("MANAGER"), "90 12")).toEqual([mine]);
    expect(phoneSearch(as("MANAGER"), "90 123 45 67")[1]).toEqual({ phone: "+998901234567" });
    expect(phoneSearch(as("ADMIN"), "9012")).toEqual([{ phone: { contains: "9012" } }]);
    expect(phoneSearch(as("MANAGER"), "Али")).toEqual([]);
  });

  it("номер, вписанный в имя, у невзятого лида по цифрам не подбирается", () => {
    const name = (q: string) => ({ name: { contains: q, mode: "insensitive" } });
    expect(leadSearch(as("MANAGER"), "90").OR).toEqual([{ AND: [{ managerId: "m1", takenAt: { not: null } }, name("90")] }]);
    expect(leadSearch(as("MANAGER"), "Али").OR).toEqual([name("Али")]);
  });

  it("страница клиента открывается только по взятому лиду или своей продаже", () => {
    expect(clientScope(as("MANAGER"))).toEqual({ OR: [{ leads: { some: { managerId: "m1", takenAt: { not: null } } } }, { deals: { some: { managerId: "m1" } } }] });
  });
});

describe("скрытие номеров в тексте", () => {
  it.each(["+998 90 123-45-67", "998901234567", "(90) 123.45.67", "8 90 123 45 67", "+7 (999) 123-45-67", "123-45-67", "901 234 567", "ali@mail.uz"])("скрывает %s", (p) => {
    expect(maskContacts(`Пишите ${p}, жду`)).toBe("Пишите •••, жду");
  });

  it.each(["вылет 01.12.2026 - 10.12.2026", "2026-12-01", "бюджет 10 000 000 сум", "2 взрослых, 1 ребёнок", "до 1500$"])("не трогает «%s»", (s) => {
    expect(maskContacts(s)).toBe(s);
  });

  it("ответ на вопрос о номере заменяется целиком", () => {
    expect(answerForUntaken({ key: "phone_number", value: "901 23" }, "скрыт").value).toBe("скрыт");
    expect(answerForUntaken({ key: "q", label: "Когда летите?", value: "в ноябре" }, "скрыт").value).toBe("в ноябре");
  });
});
