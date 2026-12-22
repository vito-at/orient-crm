import type { LeadSource, Prisma, ServiceType, StatusKind } from "@prisma/client";
import { prisma } from "@/lib/db";
import { normalizePhone } from "@/lib/phone";
import { formatDate, formatDateTime } from "@/lib/format";
import { SERVICE_LABELS, SOURCE_LABELS } from "@/lib/constants";
import { canReceive, distributeSoon, isAutoDistribution, takeBlocked } from "./distribution";
import { notifyLeadAssigned, notifyPoolLead } from "@/lib/notify";
import { queueConversions } from "@/lib/meta/capi";
import type { TKey, TVars } from "@/i18n/core";

type Tx = Prisma.TransactionClient;

/**
 * Ожидаемая ошибка для пользователя. message — ключ перевода (err.*) или готовый текст;
 * переводится на язык пользователя в runAction.
 */
export class ValidationError extends Error {
  constructor(
    message: TKey | string,
    public vars?: TVars,
  ) {
    super(message);
  }
}

export interface NewLeadInput {
  source: LeadSource;
  name: string;
  phone?: string | null;
  email?: string | null;
  serviceType?: ServiceType | null;
  destination?: string | null;
  travelFrom?: Date | null;
  travelTo?: Date | null;
  travelers?: number | null;
  visaApplications?: number | null;
  formAnswers?: Prisma.InputJsonValue;
  leadgenId?: string | null;
  formId?: string | null;
  formName?: string | null;
  campaignId?: string | null;
  campaignName?: string | null;
  adsetId?: string | null;
  adsetName?: string | null;
  adId?: string | null;
  adName?: string | null;
  platform?: string | null;
  /** органический лид Meta — не из показа рекламы */
  isOrganic?: boolean | null;
  metaCreatedAt?: Date | null;
  managerId?: string | null;
  /** лид администратора: без ответственного не виден менеджерам */
  hiddenFromManagers?: boolean;
  comment?: string | null;
  /**
   * Выполнить в той же транзакции, что и создание лида (заявка с сайта создаёт визовую заявку): при ошибке не остаётся
   * лида без заявки, а повтор с сайта не создаёт второй лид
   */
  inTransaction?: (tx: Tx, lead: { id: string }) => Promise<void>;
}

/**
 * Создание лида: нормализация телефона, поиск клиента (повторное обращение),
 * начальный статус, автораспределение, запись в историю.
 * Возвращает null, если лид с таким leadgenId уже есть (дубль из Meta).
 */
export async function createLead(input: NewLeadInput, actorId: string | null) {
  if (input.leadgenId) {
    const [dup, deleted] = await Promise.all([
      prisma.lead.findUnique({ where: { leadgenId: input.leadgenId }, select: { id: true } }),
      prisma.deletedLeadgen.findUnique({ where: { leadgenId: input.leadgenId } }),
    ]);
    // удалённый администратором лид Meta не загружаем повторно
    if (dup || deleted) return null;
  }
  const phone = normalizePhone(input.phone);
  const name = input.name?.trim() || "Без имени";

  try {
    const created = await prisma.$transaction(async (tx) => {
      const newStatus = await tx.leadStatus.findFirst({ where: { kind: "NEW" }, orderBy: { order: "asc" } });
      const status = newStatus ?? (await tx.leadStatus.findFirst({ orderBy: { order: "asc" } }));
      if (!status) throw new ValidationError("err.noStatuses");

      let client = phone ? await tx.client.findUnique({ where: { phone } }) : null;
      let isRepeat = false;
      if (client) {
        isRepeat = (await tx.lead.count({ where: { clientId: client.id } })) > 0;
        if (!client.email && input.email) client = await tx.client.update({ where: { id: client.id }, data: { email: input.email } });
      } else {
        client = await tx.client.create({ data: { name, phone, email: input.email || null } });
      }

      let managerId = input.managerId ?? null;
      let autoAssigned = false;
      if (!managerId) {
        // повторного клиента отдаём тому же менеджеру, что вёл его раньше (при автораспределении — если он в работе
        // и не превысил лимит); остальные лиды раздаются из очереди после создания (distributeSoon)
        if (isRepeat) {
          const prev = await tx.lead.findFirst({
            where: { clientId: client.id, managerId: { not: null }, manager: { isActive: true } },
            orderBy: { createdAt: "desc" },
            select: { managerId: true },
          });
          if (prev?.managerId && (await canReceive(tx, prev.managerId))) managerId = prev.managerId;
        }
        autoAssigned = !!managerId;
      }

      const now = new Date();
      const lead = await tx.lead.create({
        data: {
          leadgenId: input.leadgenId || null,
          source: input.source,
          name,
          phone,
          phoneRaw: input.phone?.trim() || null,
          email: input.email?.trim() || null,
          clientId: client.id,
          isRepeat,
          statusId: status.id,
          managerId,
          hiddenFromManagers: input.hiddenFromManagers ?? false,
          assignedAt: managerId ? now : null,
          // ответственного указал человек (или это личный Telegram менеджера) — лид уже его; выдала система — пусть сначала возьмёт
          takenAt: input.managerId ? now : null,
          serviceType: input.serviceType ?? null,
          destination: input.destination?.trim() || null,
          travelFrom: input.travelFrom ?? null,
          travelTo: input.travelTo ?? null,
          travelers: input.travelers ?? null,
          visaApplications: input.visaApplications ?? null,
          formAnswers: input.formAnswers ?? undefined,
          formId: input.formId ?? null,
          formName: input.formName ?? null,
          campaignId: input.campaignId ?? null,
          campaignName: input.campaignName ?? null,
          adsetId: input.adsetId ?? null,
          adsetName: input.adsetName ?? null,
          adId: input.adId ?? null,
          adName: input.adName ?? null,
          platform: input.platform ?? null,
          isOrganic: input.isOrganic ?? null,
          metaCreatedAt: input.metaCreatedAt ?? null,
          createdAt: input.metaCreatedAt ?? now,
          statusChangedAt: input.metaCreatedAt ?? now,
        },
      });

      const history: Prisma.LeadHistoryCreateManyInput[] = [
        {
          leadId: lead.id,
          userId: actorId,
          field: "created",
          newValue: `${SOURCE_LABELS[input.source]}${isRepeat ? " · повторное обращение" : ""}`,
          toStatusId: status.id,
          createdAt: lead.createdAt,
        },
      ];
      if (managerId && autoAssigned) {
        const m = await tx.user.findUnique({ where: { id: managerId }, select: { name: true } });
        history.push({ leadId: lead.id, userId: null, field: "manager", newValue: `${m?.name ?? ""} (автоматически)`, createdAt: lead.createdAt });
      }
      await tx.leadHistory.createMany({ data: history });
      if (input.comment?.trim() && actorId) {
        await tx.comment.create({ data: { leadId: lead.id, authorId: actorId, text: input.comment.trim() } });
      }
      if (input.inTransaction) await input.inTransaction(tx, lead);
      return lead;
    });
    // уведомление менеджеру, получившему лид (вне транзакции: его сбой не мешает созданию лида)
    await notifyLeadAssigned(created, actorId);
    if (!created.managerId) {
      await distributeSoon();
      // ручное распределение: лид ждёт в общем списке — сообщаем всем, кто может его взять (раньше не узнавал никто)
      if (!created.hiddenFromManagers && !(await isAutoDistribution())) await notifyPoolLead(created);
    }
    return created;
  } catch (e) {
    // гонка вебхука и опроса: второй вставляющий получает нарушение уникальности leadgenId
    if (input.leadgenId && (e as { code?: string }).code === "P2002") return null;
    throw e;
  }
}

/** Отметка первой реакции менеджера на лид (для отчёта о скорости реакции). */
async function markFirstResponse(tx: Tx, leadId: string, at = new Date()) {
  await tx.lead.updateMany({ where: { id: leadId, firstResponseAt: null }, data: { firstResponseAt: at } });
}

/**
 * Менеджер берёт лид (из общего списка или выданный ему автоматически): с этого момента лид его до продажи или отказа.
 * Если лид успел взять другой или он вернулся к другому менеджеру — ошибка, а не перезапись ответственного.
 */
async function claimLead(tx: Tx, leadId: string, managerId: string) {
  const { count } = await tx.lead.updateMany({
    where: { id: leadId, OR: [{ managerId: null }, { managerId }] },
    data: { managerId, takenAt: new Date() },
  });
  if (count === 0) throw new ValidationError("err.leadTaken");
}

export interface StatusChange {
  statusId: string;
  lossReasonId?: string | null;
  lossComment?: string | null;
  /** обязательно для статуса «Перезвонить» */
  callbackAt?: Date | null;
}

/** Смена статуса с проверками: «Отказ» требует причину, «Продано» — сделку, «Перезвонить» — время звонка. */
export async function changeStatus(leadId: string, change: StatusChange, actor: { id: string; role: string }) {
  let reached: { kind: StatusKind; inFunnel: boolean } | null = null;
  let wasNew = false;
  const result = await prisma.$transaction(async (tx) => {
    const lead = await tx.lead.findUniqueOrThrow({ where: { id: leadId }, include: { status: true, _count: { select: { deals: true } } } });
    const target = await tx.leadStatus.findUnique({ where: { id: change.statusId } });
    if (!target) throw new ValidationError("err.statusNotFound");
    reached = target;
    wasNew = lead.status.kind === "NEW";
    // «Перезвонить» можно выбрать повторно — это перенос звонка
    if (target.id === lead.statusId && target.kind !== "LOST" && target.kind !== "CALLBACK") return lead;

    const data: Prisma.LeadUncheckedUpdateInput = { statusId: target.id, statusChangedAt: new Date() };
    const history: Prisma.LeadHistoryCreateManyInput[] = [];

    if (target.kind === "LOST") {
      if (!change.lossReasonId) throw new ValidationError("err.lossReasonRequired");
      const reason = await tx.lossReason.findUnique({ where: { id: change.lossReasonId } });
      if (!reason) throw new ValidationError("err.lossReasonNotFound");
      data.lossReasonId = reason.id;
      data.lossComment = change.lossComment?.trim() || null;
      history.push({ leadId, userId: actor.id, field: "lossReason", oldValue: null, newValue: reason.name + (data.lossComment ? ` — ${data.lossComment}` : "") });
    } else if (lead.lossReasonId) {
      // лид вернули из отказа — причину сбрасываем
      data.lossReasonId = null;
      data.lossComment = null;
    }

    if (target.kind === "WON" && lead._count.deals === 0) {
      throw new ValidationError("err.wonNeedsDeal");
    }

    let callback: Date | null = null;
    if (target.kind === "CALLBACK") {
      if (!change.callbackAt || Number.isNaN(change.callbackAt.getTime())) throw new ValidationError("err.callbackRequired");
      if (change.callbackAt.getTime() < Date.now() - 60_000) throw new ValidationError("err.callbackPast");
      callback = change.callbackAt;
      data.callbackAt = callback;
      history.push({ leadId, userId: actor.id, field: "callback", oldValue: lead.callbackAt ? formatDateTime(lead.callbackAt) : null, newValue: formatDateTime(callback) });
    } else if (lead.callbackAt) {
      data.callbackAt = null;
    }

    if (actor.role === "MANAGER" && lead.managerId === actor.id && !lead.takenAt) {
      // лид выдан автоматически: смена статуса — то же, что «Взять»
      await claimLead(tx, leadId, actor.id);
    } else if (!lead.managerId && actor.role === "MANAGER") {
      // менеджер, взявший нераспределённый лид в работу (сменил статус), становится ответственным;
      // новый лид из очереди при автораспределении — только в работе и в пределах лимита
      const blocked = lead.status.kind === "NEW" ? await takeBlocked(tx, actor.id) : null;
      if (blocked) throw new ValidationError(blocked);
      await claimLead(tx, leadId, actor.id);
      data.assignedAt = new Date();
      const me = await tx.user.findUnique({ where: { id: actor.id }, select: { name: true } });
      history.push({ leadId, userId: actor.id, field: "manager", oldValue: null, newValue: me?.name ?? "" });
    }

    if (target.id !== lead.statusId) {
      history.push({ leadId, userId: actor.id, field: "status", oldValue: lead.status.name, newValue: target.name, toStatusId: target.id });
    }
    const updated = await tx.lead.update({ where: { id: leadId }, data });
    if (history.length) await tx.leadHistory.createMany({ data: history });
    if (lead.status.kind === "NEW" && target.kind !== "NEW") await markFirstResponse(tx, leadId);

    // задача «Перезвонить» — видна в задачах и на дашборде; закрывается при смене статуса
    const openCallbackTask = await tx.task.findFirst({ where: { leadId, isCallback: true, doneAt: null } });
    if (callback) {
      const assigneeId = updated.managerId ?? actor.id;
      if (openCallbackTask) await tx.task.update({ where: { id: openCallbackTask.id }, data: { dueAt: callback, assigneeId } });
      else await tx.task.create({ data: { leadId, title: "Перезвонить клиенту", dueAt: callback, assigneeId, createdById: actor.id, isCallback: true } });
    } else if (openCallbackTask) {
      await tx.task.updateMany({ where: { leadId, isCallback: true, doneAt: null }, data: { doneAt: new Date() } });
    }
    return updated;
  });
  // Meta Conversions API: сообщаем, что стало с лидом из формы; сбой отправки не мешает смене статуса (повторит воркер)
  // (reached присваивается внутри транзакции — TypeScript этого не видит)
  const to = reached as { kind: StatusKind; inFunnel: boolean } | null;
  if (to) await queueConversions(leadId, to).catch((e) => console.error("Conversions API:", e));
  // лид обработан (ушёл из «Нового») — у менеджера освободилось место в очереди
  if (wasNew) await distributeSoon();
  return result;
}

/**
 * Назначение ответственного администратором (одного или нескольких лидов). Назначенный лид сразу считается взятым:
 * номер открыт, сам в очередь не вернётся. Снять ответственного (managerId = null) может тоже только администратор.
 */
export async function assignManager(leadIds: string[], managerId: string | null, actorId: string) {
  if (!leadIds.length) return 0;
  // ответственным может быть только активный менеджер или администратор (визовик не видит раздел «Лиды»)
  const manager = managerId ? await prisma.user.findFirst({ where: { id: managerId, isActive: true, role: { in: ["MANAGER", "ADMIN"] } } }) : null;
  if (managerId && !manager) throw new ValidationError("err.managerNotFound");
  return prisma.$transaction(async (tx) => {
    const leads = await tx.lead.findMany({ where: { id: { in: leadIds } }, include: { manager: { select: { name: true } } } });
    const changed = leads.filter((l) => l.managerId !== managerId);
    if (!changed.length) return [];
    await tx.lead.updateMany({
      where: { id: { in: changed.map((l) => l.id) } },
      data: { managerId, assignedAt: managerId ? new Date() : null, takenAt: managerId ? new Date() : null },
    });
    // открытые задачи (в том числе «Перезвонить») прежнего ответственного переходят новому — иначе звонок теряется
    if (managerId)
      for (const l of changed)
        if (l.managerId) await tx.task.updateMany({ where: { leadId: l.id, doneAt: null, assigneeId: l.managerId }, data: { assigneeId: managerId } });
    await tx.leadHistory.createMany({
      data: changed.map((l) => ({
        leadId: l.id,
        userId: actorId,
        field: "manager",
        oldValue: l.manager?.name ?? null,
        newValue: manager?.name ?? null,
      })),
    });
    return changed;
  }).then(async (changed) => {
    if (managerId && managerId !== actorId) for (const l of changed) await notifyLeadAssigned({ id: l.id, name: l.name, managerId }, actorId);
    // снятые с менеджера новые лиды возвращаются в очередь
    if (changed.length) await distributeSoon();
    return changed.length;
  });
}

/**
 * «Взять»: менеджер назначает лид на себя (или подтверждает выданный автоматически) — открываются контакты клиента,
 * и лид остаётся за ним до продажи или отказа. Если в настройках есть статус типа «В работе», лид переводится в него;
 * иначе статус остаётся «Новый», пока менеджер не сменит его после звонка.
 */
export async function takeLead(leadId: string, actor: { id: string; role: string }) {
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: leadId }, include: { status: true } });
  if (lead.managerId && lead.managerId !== actor.id && actor.role !== "ADMIN") {
    throw new ValidationError("err.leadTaken");
  }
  if (lead.managerId !== actor.id) {
    if (actor.role === "ADMIN") {
      await assignManager([leadId], actor.id, actor.id);
    } else {
      // Два менеджера могут нажать «Взять» одновременно: лид достаётся тому, кто успел первым,
      // второй получает «лид уже взят» (а не перезаписывает ответственного молча)
      await prisma.$transaction(async (tx) => {
        // новый лид из очереди при автораспределении — только в работе и в пределах лимита
        const blocked = !lead.managerId && lead.status.kind === "NEW" ? await takeBlocked(tx, actor.id) : null;
        if (blocked) throw new ValidationError(blocked);
        await claimLead(tx, leadId, actor.id);
        await tx.lead.update({ where: { id: leadId }, data: { assignedAt: new Date() } });
        const me = await tx.user.findUnique({ where: { id: actor.id }, select: { name: true } });
        await tx.leadHistory.create({ data: { leadId, userId: actor.id, field: "manager", oldValue: null, newValue: me?.name ?? null } });
      });
    }
  } else if (!lead.takenAt) {
    await prisma.$transaction((tx) => claimLead(tx, leadId, actor.id));
  }
  if (lead.status.kind === "NEW") {
    const inProgress = await prisma.leadStatus.findFirst({ where: { kind: "IN_PROGRESS" }, orderBy: { order: "asc" } });
    if (inProgress) await changeStatus(leadId, { statusId: inProgress.id }, actor);
  }
}

export interface LeadFieldsPatch {
  name?: string;
  phone?: string | null;
  email?: string | null;
  serviceType?: ServiceType | null;
  destination?: string | null;
  travelFrom?: Date | null;
  travelTo?: Date | null;
  travelers?: number | null;
  visaApplications?: number | null;
  source?: LeadSource;
}

function show(field: keyof LeadFieldsPatch, v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (v instanceof Date) return formatDate(v);
  if (field === "serviceType") return SERVICE_LABELS[v as ServiceType];
  if (field === "source") return SOURCE_LABELS[v as LeadSource];
  return String(v);
}

/** Изменение полей лида с записью каждого изменения в историю. */
export async function updateLeadFields(leadId: string, patch: LeadFieldsPatch, actorId: string) {
  return prisma.$transaction(async (tx) => {
    const lead = await tx.lead.findUniqueOrThrow({ where: { id: leadId } });
    const data: Prisma.LeadUncheckedUpdateInput = {};
    const history: Prisma.LeadHistoryCreateManyInput[] = [];

    if (patch.phone !== undefined) {
      const normalized = normalizePhone(patch.phone);
      if (patch.phone && !normalized) throw new ValidationError("err.phoneUz");
      patch = { ...patch, phone: normalized };
    }

    for (const key of Object.keys(patch) as (keyof LeadFieldsPatch)[]) {
      const next = patch[key];
      if (next === undefined) continue;
      const prev = lead[key as keyof typeof lead];
      const same = prev instanceof Date && next instanceof Date ? prev.getTime() === next.getTime() : (prev ?? null) === (next ?? null);
      if (same) continue;
      (data as Record<string, unknown>)[key] = next;
      history.push({ leadId, userId: actorId, field: key, oldValue: show(key, prev), newValue: show(key, next) });
    }
    if (!history.length) return lead;

    // телефон изменился — перепривязываем к клиенту с этим номером
    if (data.phone) {
      const existing = await tx.client.findUnique({ where: { phone: data.phone as string } });
      if (existing && existing.id !== lead.clientId) {
        data.clientId = existing.id;
        data.isRepeat = true;
      } else if (!existing) {
        await tx.client.update({ where: { id: lead.clientId }, data: { phone: data.phone as string } }).catch(() => undefined);
      }
    }
    const updated = await tx.lead.update({ where: { id: leadId }, data });
    await tx.leadHistory.createMany({ data: history });
    await markFirstResponse(tx, leadId);
    return updated;
  });
}

export async function addComment(leadId: string, authorId: string, text: string) {
  const t = text.trim();
  if (!t) throw new ValidationError("err.commentEmpty");
  return prisma.$transaction(async (tx) => {
    const c = await tx.comment.create({ data: { leadId, authorId, text: t } });
    await markFirstResponse(tx, leadId);
    return c;
  });
}

export async function editComment(commentId: string, authorId: string, text: string) {
  const t = text.trim();
  if (!t) throw new ValidationError("err.commentEmpty");
  const c = await prisma.comment.findUnique({ where: { id: commentId } });
  if (!c || c.authorId !== authorId) throw new ValidationError("err.commentNotOwn");
  return prisma.comment.update({ where: { id: commentId }, data: { text: t, editedAt: new Date() } });
}

/**
 * Удаление лида вместе с комментариями, историей, задачами и сделками.
 * Клиент удаляется, если у него не осталось других лидов.
 * ID лида Meta запоминается, чтобы синхронизация не загрузила его снова.
 */
export async function deleteLead(leadId: string) {
  return prisma.$transaction(async (tx) => {
    const lead = await tx.lead.findUnique({ where: { id: leadId }, select: { clientId: true, leadgenId: true } });
    if (!lead) throw new ValidationError("err.leadMissing");
    if (lead.leadgenId) {
      await tx.deletedLeadgen.upsert({ where: { leadgenId: lead.leadgenId }, update: {}, create: { leadgenId: lead.leadgenId } });
    }
    await tx.lead.delete({ where: { id: leadId } });
    const rest = await tx.lead.count({ where: { clientId: lead.clientId } });
    if (rest === 0) await tx.client.delete({ where: { id: lead.clientId } });
    return { clientDeleted: rest === 0 };
  }).then(async (r) => {
    await distributeSoon();
    return r;
  });
}
