import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/** Кому принадлежит лид — на настоящей PostgreSQL. Решение владельца 22.12.2026: взятый лид остаётся за менеджером до продажи или отказа. */
if (!/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(process.env.DATABASE_URL ?? "")) throw new Error("test:db запускается только на тестовой базе на localhost");

const { prisma } = await import("@/lib/db");
const { assignManager, changeStatus, createLead, takeLead } = await import("@/lib/leads/service");
const { setOnShift } = await import("@/lib/shift");
const { getClientAggregates } = await import("@/lib/clients");

const tag = crypto.randomBytes(4).toString("hex");
let a: { id: string; role: string };
let b: { id: string; role: string };
let clientId = "";
let status: Record<string, string> = {};
let saved: { distributionMode: "MANUAL" | "ROUND_ROBIN"; leadLimit: number };
const ids: string[] = [];

const make = async (data: { managerId?: string; takenAt?: Date } = {}) => {
  const l = await prisma.lead.create({ data: { source: "OTHER", name: `Лид ${tag}`, clientId, statusId: status.NEW, ...data } });
  ids.push(l.id);
  return l.id;
};
const get = (id: string) => prisma.lead.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  const s = await prisma.appSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  saved = { distributionMode: s.distributionMode, leadLimit: s.leadLimit };
  // прочие менеджеры не должны получать тестовые лиды
  await prisma.user.updateMany({ data: { onShift: false } });
  const user = (n: string) => prisma.user.create({ data: { login: `${n}-${tag}`, name: n, role: "MANAGER", passwordHash: "x" } });
  a = await user("a");
  b = await user("b");
  clientId = (await prisma.client.create({ data: { name: `Клиент ${tag}`, phone: `+99890${String(Date.now()).slice(-7)}` } })).id;
  status = Object.fromEntries((await prisma.leadStatus.findMany()).map((x) => [x.kind === "OTHER" ? x.name : x.kind, x.id]));
});
beforeEach(async () => {
  await prisma.appSettings.update({ where: { id: 1 }, data: { distributionMode: "MANUAL", leadLimit: 5 } });
});
afterAll(async () => {
  await prisma.lead.deleteMany({ where: { OR: [{ id: { in: ids } }, { clientId }] } });
  await prisma.client.deleteMany({ where: { id: clientId } });
  await prisma.user.deleteMany({ where: { id: { in: [a.id, b.id] } } });
  await prisma.appSettings.update({ where: { id: 1 }, data: saved });
  await prisma.$disconnect();
});

describe("взятый лид", () => {
  it("«Взять» закрепляет лид, второй менеджер его не заберёт", async () => {
    const id = await make();
    await takeLead(id, a);
    expect(await get(id)).toMatchObject({ managerId: a.id, takenAt: expect.any(Date) });
    await expect(takeLead(id, b)).rejects.toThrow("err.leadTaken");
    expect((await get(id)).managerId).toBe(a.id);
  });

  it("одновременное «Взять»: лид достаётся одному", async () => {
    const id = await make();
    const r = await Promise.allSettled([takeLead(id, a), takeLead(id, b)]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect((await get(id)).takenAt).not.toBeNull();
  });

  it("«Не дозвонились» оставляет лид за менеджером, а невзятый — закрепляет", async () => {
    const id = await make();
    await changeStatus(id, { statusId: status["Не дозвонились"] }, a);
    expect(await get(id)).toMatchObject({ managerId: a.id, takenAt: expect.any(Date) });
    await changeStatus(id, { statusId: status.NEW }, a);
    await changeStatus(id, { statusId: status["Не дозвонились"] }, a);
    expect((await get(id)).managerId).toBe(a.id);
  });

  it("без продажи закрывается только с причиной", async () => {
    const id = await make({ managerId: a.id, takenAt: new Date() });
    await expect(changeStatus(id, { statusId: status.LOST }, a)).rejects.toThrow("err.lossReasonRequired");
  });

  it("выключил «В работе»: невзятый лид уходит в очередь, взятый остаётся", async () => {
    const taken = await make({ managerId: a.id, takenAt: new Date() });
    const given = await make({ managerId: a.id });
    await prisma.appSettings.update({ where: { id: 1 }, data: { distributionMode: "ROUND_ROBIN" } });
    await prisma.user.update({ where: { id: a.id }, data: { onShift: true, lastSeenAt: new Date() } });
    await setOnShift(a.id, false);
    expect(await get(taken)).toMatchObject({ managerId: a.id, takenAt: expect.any(Date) });
    expect((await get(given)).managerId).toBeNull();
  });

  it("выданный автоматически лид открывается после «Взять»", async () => {
    const id = await make({ managerId: a.id });
    await expect(takeLead(id, b)).rejects.toThrow("err.leadTaken");
    await takeLead(id, a);
    expect((await get(id)).takenAt).not.toBeNull();
  });

  it("администратор может передать лид другому и вернуть в общий список", async () => {
    const id = await make({ managerId: a.id, takenAt: new Date() });
    await assignManager([id], b.id, a.id);
    expect(await get(id)).toMatchObject({ managerId: b.id, takenAt: expect.any(Date) });
    await assignManager([id], null, a.id);
    expect(await get(id)).toMatchObject({ managerId: null, takenAt: null });
  });

  it("лид, созданный на менеджера, сразу его; повторный клиент выдаётся прежнему, но не взят", async () => {
    const phone = (await prisma.client.findUniqueOrThrow({ where: { id: clientId } })).phone;
    const own = await createLead({ source: "OTHER", name: "x", phone, managerId: a.id }, a.id);
    expect(own!.takenAt).not.toBeNull();
    const repeat = await createLead({ source: "OTHER", name: "x", phone }, null);
    expect(repeat).toMatchObject({ managerId: a.id, takenAt: null });
  });

  it("клиент невзятого лида не попадает в список клиентов менеджера", async () => {
    await prisma.lead.deleteMany({ where: { clientId } });
    const id = await make({ managerId: b.id });
    const list = () => getClientAggregates({ currency: "USD", usdRate: 12000, managerId: b.id });
    expect((await list()).total).toBe(0);
    await takeLead(id, b);
    expect((await list()).total).toBe(1);
  });
});
