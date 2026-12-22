-- Решение владельца 22.12.2026: номер клиента менеджер видит только после «Взять», взятый лид остаётся за ним
-- до продажи или отказа и сам в общий список не возвращается.
ALTER TABLE "Lead" ADD COLUMN "takenAt" TIMESTAMP(3);

-- Лиды, которые уже ведут менеджеры, считаем взятыми. Исключение — «Новые» при автораспределении: их выдала система,
-- менеджер ещё не взял (по истории последнее назначение — автоматическое).
UPDATE "Lead" l
SET "takenAt" = COALESCE(l."assignedAt", l."createdAt")
WHERE l."managerId" IS NOT NULL
  AND NOT (
    EXISTS (SELECT 1 FROM "LeadStatus" s WHERE s.id = l."statusId" AND s.kind = 'NEW')
    AND EXISTS (SELECT 1 FROM "AppSettings" a WHERE a.id = 1 AND a."distributionMode" = 'ROUND_ROBIN')
    AND COALESCE((
      SELECT h."userId" IS NULL FROM "LeadHistory" h
      WHERE h."leadId" = l.id AND h.field = 'manager'
      ORDER BY h."createdAt" DESC LIMIT 1
    ), false)
  );

-- «Не дозвонились» больше не отправляет лид в общий список
UPDATE "LeadStatus" SET "toPool" = false WHERE "toPool";
