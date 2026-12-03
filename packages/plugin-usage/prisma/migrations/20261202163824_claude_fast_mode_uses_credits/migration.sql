/*
 * A Claude plan bills fast mode to usage credits even while it has usage left, which the usage
 * recorded before this counted as plan-covered. Usage from before its plan's first overage reading
 * is left out of every overage conversion, so it becomes real cost here without being counted twice.
 */
UPDATE "UsageRecord"
SET "isPlanCovered" = false
WHERE "provider" = 'claude'
    AND "authMethod" = 'plan'
    AND "speed" != 'standard'
    AND "isPlanCovered"
    AND NOT EXISTS (
        SELECT 1 FROM "PlanOverageSpend"
        WHERE "PlanOverageSpend"."authMethodKey" = "UsageRecord"."authMethodKey"
            AND strftime('%s', "PlanOverageSpend"."createdAt") * 1000 <= "UsageRecord"."occurredAt"
    );
