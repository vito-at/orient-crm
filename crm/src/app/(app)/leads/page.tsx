import { isRegularClient } from "@/lib/constants";
import { Suspense } from "react";
import { PageHeader } from "@/components/layout/page-header";
import { Card } from "@/components/ui/card";
import { Pagination } from "@/components/ui/pagination";
import { LeadsFilters } from "@/components/leads/leads-filters";
import { LeadsTable, type LeadRow } from "@/components/leads/leads-table";
import { NewLeadDialog } from "@/components/leads/new-lead-dialog";
import { SyncNowButton } from "@/components/leads/sync-now-button";
import { UpcomingCallbacks } from "@/components/callbacks/upcoming-callbacks";
import { loadCallbacks } from "@/lib/callbacks-data";
import { prisma } from "@/lib/db";
import { leadScope } from "@/lib/access";
import { leadContacts } from "@/lib/leads/contacts";
import { SOURCES } from "@/lib/constants";
import { leadSourceLabel, sourceLabel, statusName } from "@/i18n/labels";
import { getI18n } from "@/i18n/server";
import { getAdFilters, getManagers, getSettings, getStatuses } from "@/lib/refs";
import { buildLeadOrder, buildLeadWhere, isOverdueNew, leadsView, PAGE_SIZE, sp, viewWhere, type SearchParams } from "@/lib/leads/query";
import { LeadsTabs } from "@/components/leads/leads-tabs";
import { requireUser } from "@/lib/session";
import { Download } from "lucide-react";

export default async function LeadsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const params = await searchParams;
  const user = await requireUser();
  const isAdmin = user.role === "ADMIN";
  const { t } = await getI18n();
  const page = Math.max(1, Number(sp(params, "page")) || 1);
  const view = leadsView(params);
  const base = [leadScope(user), buildLeadWhere(params, user)];
  const where = { AND: [...base, viewWhere(params, view)] };
  const searching = view === "active" && !!(sp(params, "q")?.trim() || sp(params, "status"));

  const [total, activeCount, lostCount, leads, statuses, users, settings, ad, meta, callbacks] = await Promise.all([
    prisma.lead.count({ where }),
    prisma.lead.count({ where: { AND: [...base, viewWhere(params, "active")] } }),
    prisma.lead.count({ where: { AND: [...base, viewWhere(params, "lost")] } }),
    prisma.lead.findMany({
      where,
      orderBy: buildLeadOrder(params),
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: { status: true, manager: { select: { name: true } }, client: { select: { _count: { select: { deals: true } } } } },
    }),
    getStatuses(),
    getManagers(),
    getSettings(),
    getAdFilters(),
    prisma.metaIntegration.findUnique({ where: { id: 1 } }),
    loadCallbacks(user, { horizonMin: 12 * 60 }),
  ]);
  const managers = users.filter((u) => u.role === "MANAGER" || isAdmin);
  const now = new Date();

  const rows: LeadRow[] = leads.map((l) => {
    const overdue = isOverdueNew(l, settings.unprocessedAlertMin, now);
    const c = leadContacts(user, l);
    return {
      id: l.id,
      name: c.name,
      phone: c.phone,
      phoneHidden: c.hidden,
      canTake: isAdmin ? !l.managerId : c.hidden,
      createdAt: l.createdAt.toISOString(),
      source: leadSourceLabel(t, l),
      status: { name: statusName(t, l.status.name), color: l.status.color, kind: l.status.kind },
      manager: l.manager?.name ?? null,
      campaign: l.campaignName,
      destination: l.destination,
      isRepeat: l.isRepeat,
      isRegular: isRegularClient(l.client._count.deals),
      isNew: l.status.kind === "NEW",
      callbackAt: l.status.kind === "CALLBACK" && l.callbackAt ? l.callbackAt.toISOString() : null,
      overdueMin: overdue ? Math.round((now.getTime() - l.createdAt.getTime()) / 60000) : null,
    };
  });

  return (
    <div>
      <PageHeader
        title={t("leads.title")}
        description={isAdmin ? t("leads.subtitleAdmin") : t("leads.subtitleManager")}
        actions={
          <>
            {isAdmin && meta?.enabled && <SyncNowButton />}
            {isAdmin && (
              <a
                href={`/api/leads/export?${new URLSearchParams(Object.entries(params).filter((e): e is [string, string] => typeof e[1] === "string")).toString()}`}
                className="inline-flex h-9 items-center gap-1.5 rounded-md border bg-card px-3 text-sm hover:bg-accent"
                title={t("leads.exportHint")}
              >
                <Download className="size-4" /> Excel
              </a>
            )}
            <NewLeadDialog managers={users.filter((u) => u.role === "MANAGER")} isAdmin={isAdmin} roundRobin={settings.distributionMode === "ROUND_ROBIN"} />
          </>
        }
      />
      <UpcomingCallbacks items={callbacks} />
      <Card>
        <LeadsTabs view={view} active={activeCount} lost={lostCount} params={params} searching={searching} />
        <div className="border-b p-4">
          <Suspense>
            <LeadsFilters
              statuses={statuses.map((s) => ({ id: s.id, name: statusName(t, s.name) }))}
              managers={managers.map((m) => ({ id: m.id, name: m.name }))}
              sources={SOURCES.map((id) => ({ id, name: sourceLabel(t, id) }))}
              campaigns={ad.campaigns}
              forms={ad.forms}
              showManager={isAdmin}
            />
          </Suspense>
        </div>
        <Suspense>
          <LeadsTable rows={rows} managers={managers.map((m) => ({ id: m.id, name: m.name }))} isAdmin={isAdmin} />
        </Suspense>
        <Pagination page={page} pageSize={PAGE_SIZE} total={total} params={params} basePath="/leads" />
      </Card>
    </div>
  );
}
