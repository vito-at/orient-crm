import { answerForUntaken, tripFromAnswers } from "@/lib/meta/parse";
import { REGULAR_CLIENT_MIN_DEALS, isRegularClient } from "@/lib/constants";
import { RegularBadge } from "@/components/leads/regular-badge";
import { loadRateBook } from "@/lib/rate-history";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Mail, MessageCircle, Phone, Repeat, Send, Flame, Lock } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Comments } from "@/components/leads/comments";
import { LeadDetailsForm } from "@/components/leads/lead-details-form";
import { DealsPanel, DeleteLeadButton, ManagerControl, TakeButton } from "@/components/leads/lead-side";
import { StatusControl } from "@/components/leads/status-control";
import { ChatComposer, ChatMessages } from "@/components/chats/chat-thread";
import { ChannelIcon } from "@/components/chats/channel-icon";
import { igCanReply } from "@/lib/chats/instagram";
import { toMessageView } from "@/lib/chats/view";
import { NewTaskForm, TaskRow } from "@/components/tasks/task-list";
import { prisma } from "@/lib/db";
import { conversationScope, leadScope } from "@/lib/access";
import { chatContactsHidden, leadContacts } from "@/lib/leads/contacts";
import { fieldLabel, historyValue, leadSourceLabel, reasonName, statusName } from "@/i18n/labels";
import { getI18n } from "@/i18n/server";
import { formatDateTime, toInputDate } from "@/lib/format";
import { dealProfitInSale, sumDeals, toNum } from "@/lib/money";
import { ratesOn } from "@/lib/rate-book";
import { maskContacts, prettyPhone, telegramLink, whatsappLink } from "@/lib/phone";
import { getChatTemplates, getLossReasons, getManagers, getQuestions, getSettings, getStatuses } from "@/lib/refs";
import { LeadProfileCard } from "@/components/leads/lead-profile";
import { TourOffers } from "@/components/leads/tour-offers";
import { LeadServices } from "@/components/visa/lead-services";
import { ensureLeadServices } from "@/lib/visa";
import { loadServiceViews } from "@/lib/visa-view";
import { toOfferView } from "@/lib/offers";
import { LeadNav } from "@/components/leads/lead-nav";
import { readProfile } from "@/lib/leads/profile";
import { isOverdueNew } from "@/lib/leads/query";
import type { LeadPrefill } from "@/lib/deals";
import { requireUser } from "@/lib/session";

type Answer = { key: string; label?: string; value: string };

export default async function LeadPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireUser();
  const isAdmin = user.role === "ADMIN";
  const { t, f } = await getI18n();
  const lead = await prisma.lead.findFirst({
    where: { id, ...leadScope(user) },
    include: {
      status: true,
      manager: { select: { name: true } },
      lossReason: true,
      client: { include: { leads: { select: { id: true, createdAt: true, status: true, managerId: true, hiddenFromManagers: true }, orderBy: { createdAt: "desc" } }, deals: true } },
      comments: { include: { author: { select: { name: true } } }, orderBy: { createdAt: "desc" } },
      history: { include: { user: { select: { name: true } } }, orderBy: { createdAt: "desc" } },
      tasks: { include: { assignee: { select: { name: true } } }, orderBy: [{ doneAt: { sort: "asc", nulls: "first" } }, { dueAt: "asc" }] },
      deals: {
        include: { manager: { select: { name: true } } },
        orderBy: { paidAt: "desc" },
      },
      conversions: { orderBy: { eventTime: "asc" } },
      offers: { orderBy: { order: "asc" } },
      conversations: {
        // личный Telegram другого сотрудника (лид передали) — не показываем
        where: conversationScope(user),
        orderBy: { lastMessageAt: "desc" },
        include: { messages: { orderBy: { createdAt: "desc" }, take: 50, include: { sender: { select: { name: true } } } } },
      },
    },
  });
  if (!lead) notFound();

  // лид ещё не взят — менеджер видит, что хочет клиент, но не его контакты (и не правит карточку)
  const { hidden, name, phone } = leadContacts(user, lead);
  const show = <T extends string | null | undefined>(s: T) => (hidden && s ? maskContacts(s) : s);

  // первая заявка из лида (например, «Виза: Таиланд» по рекламе визы) — чтобы сразу было куда сохранять документы
  await ensureLeadServices(lead);
  const services = (await loadServiceViews({ leadId: lead.id })).map((s) =>
    hidden ? { ...s, note: show(s.note), lastComment: s.lastComment && { ...s.lastComment, text: maskContacts(s.lastComment.text) } } : s,
  );
  const [statuses, reasons, users, settings, questions, templates] = await Promise.all([getStatuses(), getLossReasons(), getManagers(), getSettings(), getQuestions(), getChatTemplates()]);
  const rate = toNum(settings.usdRate);
  // данные лида, которыми заполняется окно сделки
  const prefill: LeadPrefill = {
    serviceType: lead.serviceType,
    destination: lead.destination,
    travelFrom: toInputDate(lead.travelFrom),
    travelTo: toInputDate(lead.travelTo),
    travelers: lead.travelers,
    visaApplications: lead.visaApplications,
  };
  const answers = ((Array.isArray(lead.formAnswers) ? lead.formAnswers : []) as Answer[]).map((a) => (hidden ? answerForUntaken(a, t("leads.phoneHidden")) : a));
  // туристы и дата выезда из ответов формы — если в поля лида их не удалось разобрать («в ноябре», «2 взрослых»)
  const trip = tripFromAnswers(lead.formAnswers);
  const overdue = isOverdueNew(lead, settings.unprocessedAlertMin);
  const book = await loadRateBook(settings);
  // итоги клиента: менеджеру — только по его продажам (как на странице клиента), без выручки и прибыли коллег
  const clientTotals = sumDeals(user.role === "ADMIN" ? lead.client.deals : lead.client.deals.filter((d) => d.managerId === user.id), "USD", book);
  const otherLeads = lead.client.leads.filter((l) => l.id !== lead.id && (user.role === "ADMIN" || l.managerId === user.id || (!l.managerId && !l.hiddenFromManagers)));
  const wa = hidden ? null : whatsappLink(lead.phone);
  const tg = hidden ? null : telegramLink(lead.phone);
  const firstResponse = lead.firstResponseAt ? (lead.firstResponseAt.getTime() - lead.createdAt.getTime()) / 60000 : null;

  return (
    <div className="space-y-5">
      <LeadNav leadId={lead.id} />

      <Card className={overdue ? "border-red-300" : undefined}>
        <div className="flex items-start justify-between gap-6 p-5">
          <div className="space-y-2">
            <div className="flex items-center gap-3">
              <h1 className="text-2xl font-semibold">{name}</h1>
              {isRegularClient(lead.client.deals.length) && <RegularBadge label={t("leads.regular")} hint={t("leads.regularHint", { n: REGULAR_CLIENT_MIN_DEALS })} />}
              {lead.isRepeat && (
                <Badge className="border-amber-300 bg-amber-50 text-amber-800">
                  <Repeat className="size-3" /> {t("leads.repeat")}
                </Badge>
              )}
              {overdue && !(lead.managerId && lead.takenAt) && (
                <Badge className="border-red-300 bg-red-50 text-red-700">
                  <Flame className="size-3" /> {t("lead.notTaken", { time: f.duration((Date.now() - lead.createdAt.getTime()) / 60000) })}
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-4 text-sm">
              {hidden && (
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <Lock className="size-4" /> {t("lead.contactsHidden")}
                </span>
              )}
              {phone ? (
                <a href={`tel:${phone}`} className="inline-flex items-center gap-1.5 font-medium text-primary hover:underline">
                  <Phone className="size-4" /> {prettyPhone(phone)}
                </a>
              ) : null}
              {wa && (
                <a href={wa} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-emerald-700 hover:underline">
                  <MessageCircle className="size-4" /> WhatsApp
                </a>
              )}
              {tg && (
                <a href={tg} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-sky-600 hover:underline">
                  <Send className="size-4" /> Telegram
                </a>
              )}
              {lead.email && !hidden && (
                <a href={`mailto:${lead.email}`} className="inline-flex items-center gap-1.5 text-muted-foreground hover:underline">
                  <Mail className="size-4" /> {lead.email}
                </a>
              )}
            </div>
            <div className="text-xs text-muted-foreground">
              {leadSourceLabel(t, lead)} · {t("lead.createdAt", { date: formatDateTime(lead.createdAt) })}
              {firstResponse !== null && ` · ${t("lead.firstResponse", { time: f.duration(firstResponse) })}`}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {(hidden || (lead.status.kind === "NEW" && !lead.managerId)) && <TakeButton leadId={lead.id} />}
            {isAdmin && <DeleteLeadButton leadId={lead.id} name={lead.name} deals={lead.deals.length} fromMeta={!!lead.leadgenId} />}
          </div>
        </div>
        <div className="border-t px-5 py-4">
          <StatusControl
            leadId={lead.id}
            current={{ id: lead.status.id, name: statusName(t, lead.status.name), color: lead.status.color, kind: lead.status.kind }}
            statuses={statuses.map((s) => ({ id: s.id, name: statusName(t, s.name), color: s.color, kind: s.kind }))}
            reasons={reasons.map((r) => ({ id: r.id, name: reasonName(t, r.name) }))}
            rate={rate}
            callbackAt={lead.callbackAt?.toISOString() ?? null}
            lead={prefill}
            since={lead.statusChangedAt?.toISOString() ?? null}
          />
          {lead.status.kind === "LOST" && lead.lossReason && (
            <div className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">
              {t("lead.lossReason")} <b>{reasonName(t, lead.lossReason.name)}</b>
              {lead.lossComment && <span> — {show(lead.lossComment)}</span>}
            </div>
          )}
          {/* Conversions API: что CRM уже сообщила Meta по этому лиду (видит администратор) */}
          {isAdmin && lead.conversions.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span>{t("lead.capiTitle")}</span>
              {lead.conversions.map((c) => (
                <span
                  key={c.id}
                  title={c.error ?? (c.sentAt ? formatDateTime(c.sentAt) : undefined)}
                  className={c.status === "SENT" ? "text-emerald-700" : c.status === "FAILED" ? "text-red-600" : "text-amber-700"}
                >
                  {c.status === "SENT" ? "✓" : c.status === "FAILED" ? "✕" : "…"} {t(`lead.capi.${c.eventName}` as Parameters<typeof t>[0])}
                </span>
              ))}
            </div>
          )}
        </div>
      </Card>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="space-y-5">
          <Card>
            <CardHeader>
              <CardTitle>{t("lead.details")}</CardTitle>
            </CardHeader>
            <CardContent>
              <LeadDetailsForm
                locked={hidden}
                lead={{
                  id: lead.id,
                  name,
                  phone: hidden ? null : lead.phone,
                  phoneRaw: hidden ? null : lead.phoneRaw,
                  serviceType: lead.serviceType,
                  destination: lead.destination,
                  travelFrom: toInputDate(lead.travelFrom),
                  travelTo: toInputDate(lead.travelTo),
                  travelers: lead.travelers,
                  visaApplications: lead.visaApplications,
                  travelersText: show(trip.people),
                  travelWhenText: show(trip.when),
                }}
              />
            </CardContent>
          </Card>

          {!hidden && <LeadProfileCard leadId={lead.id} answers={readProfile(lead.profile)} questions={questions.map((q) => ({ id: q.id, label: q.label, type: q.type, options: q.options, role: q.role }))} />}

          <LeadServices leadId={lead.id} services={services} userId={user.id} isAdmin={isAdmin} />

          <TourOffers
            leadId={lead.id}
            offers={lead.offers.map(toOfferView)}
            chats={lead.conversations.map((c) => ({ id: c.id, channel: c.channel, blocked: c.channel === "INSTAGRAM" && !igCanReply(c.lastInboundAt) }))}
            pageUrl={lead.offersToken ? `/o/${lead.offersToken}` : null}
          />

          {answers.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>{lead.formName ? t("lead.formAnswersNamed", { name: lead.formName }) : t("lead.formAnswers")}</CardTitle>
              </CardHeader>
              <CardContent className="divide-y">
                {answers.map((a) => (
                  <div key={a.key} className="grid grid-cols-1 gap-1 py-2 text-sm sm:grid-cols-[240px_1fr] sm:gap-3">
                    <span className="text-muted-foreground">{a.label || a.key}</span>
                    <span className="whitespace-pre-wrap">{a.value}</span>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          {lead.conversations.map((c) => {
            const hideChat = chatContactsHidden(user, { accountId: c.accountId, lead });
            return (
            <Card key={c.id} className="overflow-hidden">
              <CardHeader className="flex-row items-center justify-between gap-2">
                <CardTitle className="flex items-center gap-2">
                  <ChannelIcon channel={c.channel} /> {t("chats.inLead")}
                  {c.username && !hideChat && <span className="text-sm font-normal text-muted-foreground">@{c.username}</span>}
                </CardTitle>
                <Link href={`/chats?c=${c.id}`} className="text-xs text-primary hover:underline">
                  {t("chats.openChat")}
                </Link>
              </CardHeader>
              <div className="flex max-h-[28rem] flex-col border-t bg-muted/30">
                <ChatMessages conversationId={c.id} unread={c.unreadCount} messages={[...c.messages].reverse().map((m) => toMessageView(m, hideChat))} canSaveDocs />
                <ChatComposer conversationId={c.id} blockedReason={c.channel === "INSTAGRAM" && !igCanReply(c.lastInboundAt) ? t("chats.igWindow") : null} templates={templates} clientName={name} />
              </div>
            </Card>
            );
          })}

          <Card>
            <CardHeader>
              <CardTitle>{t("lead.comments")}</CardTitle>
            </CardHeader>
            <CardContent>
              <Comments
                leadId={lead.id}
                currentUserId={user.id}
                comments={lead.comments.map((c) => ({
                  id: c.id,
                  text: c.authorId === user.id ? c.text : (show(c.text) as string),
                  author: c.author.name,
                  authorId: c.authorId,
                  createdAt: c.createdAt.toISOString(),
                  editedAt: c.editedAt?.toISOString() ?? null,
                }))}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t("lead.history")}</CardTitle>
            </CardHeader>
            <CardContent>
              <ol className="relative space-y-3 border-l pl-5">
                {lead.history.map((h) => (
                  <li key={h.id} className="text-sm">
                    <span className="absolute -left-1.5 mt-1.5 size-3 rounded-full border-2 border-card bg-slate-300" />
                    <div className="text-xs text-muted-foreground">
                      {formatDateTime(h.createdAt)} · {h.user?.name ?? t("history.system")}
                    </div>
                    <div>
                      <span className="text-muted-foreground">{fieldLabel(t, h.field)}: </span>
                      {hidden && (h.field === "phone" || h.field === "email") ? (
                        <span className="italic text-muted-foreground">{t("leads.phoneHidden")}</span>
                      ) : h.field === "created" ? (
                        <span>{show(historyValue(t, h.newValue))}</span>
                      ) : (
                        <>
                          {h.oldValue && <span className="text-muted-foreground line-through">{show(historyValue(t, h.oldValue))}</span>}
                          {h.oldValue && " → "}
                          <span className="font-medium">{show(historyValue(t, h.newValue)) ?? "—"}</span>
                        </>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            </CardContent>
          </Card>
        </div>

        <div className="space-y-5">
          <Card>
            <CardHeader>
              <CardTitle>{t("lead.owner")}</CardTitle>
            </CardHeader>
            <CardContent>
              {isAdmin ? (
                <ManagerControl leadId={lead.id} managerId={lead.managerId} managers={users.map((u) => ({ id: u.id, name: u.name }))} />
              ) : (
                <div className="text-sm">{lead.manager?.name ?? t("lead.ownerNone")}</div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t("lead.tasks")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <NewTaskForm leadId={lead.id} assignees={isAdmin ? users.map((u) => ({ id: u.id, name: u.name })) : undefined} />
              {lead.tasks.map((task) => (
                <TaskRow
                  key={task.id}
                  t={{ id: task.id, title: show(task.title) as string, dueAt: task.dueAt.toISOString(), doneAt: task.doneAt?.toISOString() ?? null, assignee: task.assignee.name, isCallback: task.isCallback }}
                />
              ))}
            </CardContent>
          </Card>

          {!hidden && (
          <Card>
            <CardHeader>
              <CardTitle>{t("lead.deals")}</CardTitle>
            </CardHeader>
            <CardContent>
              <DealsPanel
                leadId={lead.id}
                rate={rate}
                lead={prefill}
                canManage={isAdmin}
                deals={lead.deals.map((d) => ({
                  id: d.id,
                  product: d.product,
                  quantity: d.quantity,
                  amount: toNum(d.amount),
                  cost: toNum(d.cost),
                  currency: d.currency,
                  costCurrency: d.costCurrency,
                  profit: dealProfitInSale(d, ratesOn(book, d.paidAt)),
                  paidAt: d.paidAt.toISOString(),
                  manager: d.manager?.name ?? null,
                  costConfirmed: d.costConfirmed,
                  visaPaymentOnly: d.visaPaymentOnly,
                }))}
              />
            </CardContent>
          </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle>{t("lead.client")}</CardTitle>
              {!hidden && (
                <Link href={`/clients/${lead.clientId}`} className="text-xs text-primary hover:underline">
                  {t("common.open")}
                </Link>
              )}
            </CardHeader>
            <CardContent className="space-y-1 text-sm">
              <div className="flex justify-between">
                <span className="text-muted-foreground">{t("lead.clientLeads")}</span>
                <span>{lead.client.leads.length}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">{t("lead.clientDeals")}</span>
                <span>{clientTotals.count}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">{t("lead.clientRevenue")}</span>
                <span className="font-medium">{f.money(clientTotals.revenue, "USD")}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">{t("lead.clientProfit")}</span>
                <span className="font-medium text-emerald-700">{f.money(clientTotals.profit, "USD")}</span>
              </div>
              {otherLeads.length > 0 && (
                <div className="pt-2">
                  <div className="mb-1 text-xs text-muted-foreground">{t("lead.otherLeads")}</div>
                  {otherLeads.map((l) => (
                    <Link key={l.id} href={`/leads/${l.id}`} className="flex justify-between py-0.5 text-xs hover:underline">
                      <span>{formatDateTime(l.createdAt)}</span>
                      <span style={{ color: l.status.color }}>{statusName(t, l.status.name)}</span>
                    </Link>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          {(lead.campaignName || lead.formName || lead.adName) && (
            <Card>
              <CardHeader>
                <CardTitle>{t("lead.ads")}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-1.5 text-sm">
                {lead.isOrganic && <p className="mb-2 rounded-md bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900">{t("lead.ad.organic")}</p>}
                {[
                  [t("lead.ad.platform"), lead.platform === "ig" ? "Instagram" : lead.platform === "fb" ? "Facebook" : lead.platform],
                  [t("lead.ad.campaign"), lead.campaignName],
                  [t("lead.ad.adset"), lead.adsetName],
                  [t("lead.ad.ad"), lead.adName],
                  [t("lead.ad.form"), lead.formName],
                  [t("lead.ad.date"), lead.metaCreatedAt ? formatDateTime(lead.metaCreatedAt) : null],
                  ["Lead ID", lead.leadgenId],
                ].map(([k, v]) =>
                  v ? (
                    <div key={k} className="grid grid-cols-[130px_1fr] gap-2">
                      <span className="text-muted-foreground">{k}</span>
                      <span className="break-words">{v}</span>
                    </div>
                  ) : null,
                )}
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
