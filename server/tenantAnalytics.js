import { query } from './db.js';

/**
 * Tenant analytics module (Realtor White-Label CRM — Phase 1).
 *
 * See /.kiro/specs/realtor-white-label-crm/design.md (Шар аналітики) for the
 * full design. This file owns:
 *
 *  - ensureAnalyticsTables() — idempotent CREATE TABLE IF NOT EXISTS for
 *    `tenant_events` (append-only raw events produced by `/api/site/track`)
 *    and `tenant_daily_metrics` (per-day aggregation keyed by
 *    `(tenant_id, metric_date)`).
 *  - trackEvent() — append a raw event (task 19.1 / task 14.4). Called from
 *    `/api/site/track` beacon handler and internal services (lead creation,
 *    contact reveal). Validates `event_type` against the same CHECK list as
 *    the schema so the DB never rejects a write silently.
 *  - aggregateDaily() — hourly cron (task 19.1). Rolls raw events into
 *    `tenant_daily_metrics` using `INSERT ... ON CONFLICT (tenant_id,
 *    metric_date) DO UPDATE SET ...` so re-running the job is safe. By
 *    default aggregates prior-day UTC **and** today rolling, so the cron
 *    can be scheduled hourly without losing same-day updates.
 *
 * The public beacon `POST /api/site/track` ships in task 14.4; the
 * period-query endpoint `GET /api/tenant/analytics` and its
 * `getMetrics(tenantId, from, to)` live in a later task.
 *
 * Requirements: 11.1 (daily metrics: unique visitors, property views,
 * contact opens, leads created, aggregated per tenant); 11.2 (period
 * retrieval) and 11.3 (date validation) land in the endpoint task but
 * rely on the aggregated table produced here.
 */

let tablesReady = false;

// Canonical list of event types. Mirrors the CHECK constraint on
// `tenant_events.event_type`. Exported so routes, tests, and internal
// services import a single source of truth instead of hard-coding strings.
export const EVENT_TYPES = Object.freeze([
    'visit',
    'property_view',
    'contact_open',
    'lead_created',
]);

export const ensureAnalyticsTables = async () => {
    if (tablesReady) return;

    // Raw event stream. Append-only: every visit / property_view / contact_open
    // / lead_created produced by a Tenant_Site lands here with the resolved
    // tenant_id. Aggregation into tenant_daily_metrics runs on a separate cron
    // and is idempotent (ON CONFLICT DO UPDATE on the PK of the target table).
    await query(`
        CREATE TABLE IF NOT EXISTS tenant_events (
            id BIGSERIAL PRIMARY KEY,
            tenant_id BIGINT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            event_type TEXT NOT NULL
                CHECK (event_type IN ('visit','property_view','contact_open','lead_created')),
            property_id BIGINT,
            session_id TEXT,
            meta JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    // Some environments already have `tenant_events` from an earlier boot
    // without the `meta` column — add it idempotently.
    await query(`
        ALTER TABLE tenant_events
            ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT '{}'::jsonb;
    `);
    // (tenant_id, event_type, created_at) supports the main read patterns:
    // per-tenant range scans by day bucket, and per-event-type aggregation
    // during the hourly roll-up job.
    await query(`
        CREATE INDEX IF NOT EXISTS tenant_events_tenant_type_time_idx
            ON tenant_events(tenant_id, event_type, created_at);
    `);

    // Per-day roll-up. PK (tenant_id, metric_date) is what lets aggregateDaily
    // use INSERT ... ON CONFLICT (tenant_id, metric_date) DO UPDATE SET ...
    // for a safe, rerunnable aggregator.
    await query(`
        CREATE TABLE IF NOT EXISTS tenant_daily_metrics (
            tenant_id BIGINT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            metric_date DATE NOT NULL,
            unique_visitors INTEGER NOT NULL DEFAULT 0,
            property_views INTEGER NOT NULL DEFAULT 0,
            contact_opens INTEGER NOT NULL DEFAULT 0,
            leads_created INTEGER NOT NULL DEFAULT 0,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (tenant_id, metric_date)
        );
    `);

    tablesReady = true;
};

// ---- helpers --------------------------------------------------------------

const assertPositiveInt = (value, field) => {
    const n = Number(value);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
        const err = new Error(`invalid_${field}`);
        err.field = field;
        throw err;
    }
    return n;
};

// Accept either Date, ISO-8601 string (`YYYY-MM-DD` or full timestamp), or
// undefined. Returns a `YYYY-MM-DD` UTC date string suitable for the
// `metric_date DATE` column. UTC boundary is the spec's day boundary
// (design.md §113 cron is scheduled in UTC).
const ISO_DATE_LOOSE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const toUtcDateString = (value, field = 'date') => {
    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) {
            const err = new Error('invalid_date');
            err.field = field;
            throw err;
        }
        return value.toISOString().slice(0, 10);
    }
    if (typeof value === 'string') {
        if (!ISO_DATE_LOOSE_RE.test(value)) {
            const err = new Error('invalid_date');
            err.field = field;
            throw err;
        }
        const d = new Date(value.length === 10 ? `${value}T00:00:00Z` : value);
        if (Number.isNaN(d.getTime())) {
            const err = new Error('invalid_date');
            err.field = field;
            throw err;
        }
        return d.toISOString().slice(0, 10);
    }
    const err = new Error('invalid_date');
    err.field = field;
    throw err;
};

// UTC "today" and "yesterday" as `YYYY-MM-DD`. Calling `aggregateDaily()`
// without args recomputes both — the hourly cron pattern from design.md.
const utcTodayString = () => new Date().toISOString().slice(0, 10);
const utcYesterdayString = () => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
};

// JSONB values must be serialised strings for `$N::jsonb` binding.
const serializeMeta = (meta) => {
    if (meta === null || meta === undefined) return '{}';
    if (typeof meta === 'string') return meta;
    return JSON.stringify(meta);
};

// ---- service surface ------------------------------------------------------

/**
 * Append one raw event to `tenant_events`.
 *
 * Called by the public beacon `POST /api/site/track` (task 14.4) and by
 * internal services that know the event semantics first-hand (lead-creation
 * path in `routeLead`, contact-reveal modal). Validates `eventType` against
 * `EVENT_TYPES` to surface a clean `invalid_event_type` error before the
 * DB CHECK constraint does — easier to plumb through HTTP layers.
 *
 * Inputs:
 *   - `tenantId` — positive integer, matches `req.tenant.tenant_id` at the
 *     caller. No DB-level FK check beyond what the schema already enforces:
 *     an unknown tenant surfaces as a FK violation (23503) which callers
 *     can let bubble up.
 *   - `eventType` — one of `EVENT_TYPES`.
 *   - `options.sessionId` — optional string; drives `unique_visitors`
 *     deduplication in `aggregateDaily`. Passed through as-is.
 *   - `options.propertyId` — optional positive integer. Only meaningful for
 *     `property_view` / `contact_open`; recorded on all events for audit.
 *   - `options.meta` — optional JSONB payload (e.g. `{source: 'beacon'}`).
 *     Stored verbatim; callers are expected to strip PII upstream.
 *
 * Returns `{id, tenant_id, event_type, created_at}`.
 *
 * _Requirements: 11.1, 11.5_
 */
export const trackEvent = async (tenantId, eventType, options = {}) => {
    await ensureAnalyticsTables();
    const tid = assertPositiveInt(tenantId, 'tenantId');
    if (!EVENT_TYPES.includes(eventType)) {
        const err = new Error('invalid_event_type');
        err.field = 'eventType';
        err.allowed = [...EVENT_TYPES];
        throw err;
    }
    const { sessionId = null, propertyId = null, meta = null } = options || {};

    const sessionIdVal = sessionId === null || sessionId === undefined
        ? null
        : String(sessionId).slice(0, 128);

    let propertyIdVal = null;
    if (propertyId !== null && propertyId !== undefined && propertyId !== '') {
        propertyIdVal = assertPositiveInt(propertyId, 'propertyId');
    }

    const res = await query(
        `INSERT INTO tenant_events
             (tenant_id, event_type, property_id, session_id, meta)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         RETURNING id, tenant_id, event_type, property_id, session_id, created_at`,
        [tid, eventType, propertyIdVal, sessionIdVal, serializeMeta(meta)]
    );
    const row = res.rows[0];
    return {
        id: Number(row.id),
        tenant_id: Number(row.tenant_id),
        event_type: row.event_type,
        property_id: row.property_id === null ? null : Number(row.property_id),
        session_id: row.session_id,
        created_at: row.created_at,
    };
};

/**
 * Roll `tenant_events` into `tenant_daily_metrics` for the given UTC date(s).
 *
 * Called from the hourly cron (design.md §113 — `cron.schedule('0 * * * *',
 * aggregateDaily)`). Scheduling hourly instead of nightly means we can
 * service a realtime-ish "today so far" on the owner dashboard without
 * adding a second query path; the only requirement is that running the job
 * twice in a row for the same date produces the same row state — which the
 * `ON CONFLICT ... DO UPDATE SET` clause guarantees.
 *
 * Default behaviour (no argument): aggregate both **yesterday (UTC)** and
 * **today (UTC)**. "Yesterday" covers the late-night events that arrived
 * after the previous hour's run crossed the UTC boundary; "today" provides
 * the rolling same-day metrics. A caller that wants to backfill a specific
 * day passes it explicitly.
 *
 * Counts:
 *   - `unique_visitors` = `count(DISTINCT session_id)` over events with
 *     `event_type='visit'` (NULL session_ids are dropped by `COUNT(DISTINCT)`).
 *   - `property_views` / `contact_opens` / `leads_created` = plain counts
 *     of matching events.
 *
 * UTC boundary: we bucket by `(created_at AT TIME ZONE 'UTC')::date`,
 * matching the cron's UTC schedule so daily metrics do not drift with the
 * server's local timezone.
 *
 * Returns an array of result rows per processed date: `[{date, tenants}]`,
 * where `tenants` is the number of tenants whose row was upserted. Useful
 * for cron monitoring / logging.
 *
 * _Requirements: 11.1_
 */
export const aggregateDaily = async (date) => {
    await ensureAnalyticsTables();
    const dates = date === undefined || date === null
        ? Array.from(new Set([utcYesterdayString(), utcTodayString()]))
        : [toUtcDateString(date)];

    const results = [];
    for (const d of dates) {
        // Single-statement per date. The sub-select builds the per-tenant
        // aggregate using `FILTER (WHERE event_type = ...)`, which PostgreSQL
        // collapses into one index scan over
        // `tenant_events_tenant_type_time_idx`. `ON CONFLICT` swaps the row
        // in place when a tenant is re-aggregated — so both the hourly
        // rolling pass and a manual backfill converge on the same counts.
        const res = await query(
            `INSERT INTO tenant_daily_metrics AS m
                 (tenant_id, metric_date,
                  unique_visitors, property_views, contact_opens, leads_created,
                  updated_at)
             SELECT
                 e.tenant_id,
                 $1::date AS metric_date,
                 COUNT(DISTINCT e.session_id)
                     FILTER (WHERE e.event_type = 'visit')          AS unique_visitors,
                 COUNT(*)
                     FILTER (WHERE e.event_type = 'property_view')  AS property_views,
                 COUNT(*)
                     FILTER (WHERE e.event_type = 'contact_open')   AS contact_opens,
                 COUNT(*)
                     FILTER (WHERE e.event_type = 'lead_created')   AS leads_created,
                 NOW() AS updated_at
               FROM tenant_events e
              WHERE (e.created_at AT TIME ZONE 'UTC')::date = $1::date
              GROUP BY e.tenant_id
             ON CONFLICT (tenant_id, metric_date) DO UPDATE SET
                 unique_visitors = EXCLUDED.unique_visitors,
                 property_views  = EXCLUDED.property_views,
                 contact_opens   = EXCLUDED.contact_opens,
                 leads_created   = EXCLUDED.leads_created,
                 updated_at      = NOW()
             RETURNING tenant_id`,
            [d]
        );
        results.push({ date: d, tenants: res.rowCount });
    }
    return results;
};

const dateFromUtcString = (value) => {
    const [year, month, day] = String(value).split('-').map((x) => Number(x));
    return new Date(Date.UTC(year, month - 1, day));
};

const addUtcDays = (date, days) => {
    const d = new Date(date.getTime());
    d.setUTCDate(d.getUTCDate() + days);
    return d;
};

const normalizeMetricsRange = (from, to) => {
    const toValue = to === undefined || to === null || to === '' ? utcTodayString() : to;
    const toDate = toUtcDateString(toValue, 'to');
    const fromValue = from === undefined || from === null || from === ''
        ? addUtcDays(dateFromUtcString(toDate), -29).toISOString().slice(0, 10)
        : from;
    const fromDate = toUtcDateString(fromValue, 'from');
    const fromMs = dateFromUtcString(fromDate).getTime();
    const toMs = dateFromUtcString(toDate).getTime();
    if (fromMs > toMs) {
        const err = new Error('invalid_date_range');
        err.field = 'from';
        throw err;
    }
    const days = Math.floor((toMs - fromMs) / 86400000) + 1;
    if (days > 365) {
        const err = new Error('range_too_large');
        err.days = days;
        throw err;
    }
    return { fromDate, toDate, days };
};

const metricRowToPayload = (row) => ({
    date: row.metric_date instanceof Date
        ? row.metric_date.toISOString().slice(0, 10)
        : String(row.metric_date || '').slice(0, 10),
    unique_visitors: Number(row.unique_visitors || 0),
    property_views: Number(row.property_views || 0),
    contact_opens: Number(row.contact_opens || 0),
    leads_created: Number(row.leads_created || 0),
});

export const getMetrics = async (tenantId, from, to) => {
    await ensureAnalyticsTables();
    const tid = assertPositiveInt(tenantId, 'tenantId');
    const { fromDate, toDate } = normalizeMetricsRange(from, to);
    const res = await query(
        `WITH days AS (
             SELECT generate_series($2::date, $3::date, interval '1 day')::date AS metric_date
         )
         SELECT
             d.metric_date,
             COALESCE(m.unique_visitors, 0)::int AS unique_visitors,
             COALESCE(m.property_views, 0)::int AS property_views,
             COALESCE(m.contact_opens, 0)::int AS contact_opens,
             COALESCE(m.leads_created, 0)::int AS leads_created
         FROM days d
         LEFT JOIN tenant_daily_metrics m
           ON m.tenant_id = $1
          AND m.metric_date = d.metric_date
         ORDER BY d.metric_date ASC`,
        [tid, fromDate, toDate],
    );
    const days = (res.rows || []).map(metricRowToPayload);
    const totals = days.reduce((acc, row) => ({
        unique_visitors: acc.unique_visitors + row.unique_visitors,
        property_views: acc.property_views + row.property_views,
        contact_opens: acc.contact_opens + row.contact_opens,
        leads_created: acc.leads_created + row.leads_created,
    }), {
        unique_visitors: 0,
        property_views: 0,
        contact_opens: 0,
        leads_created: 0,
    });
    return {
        from: fromDate,
        to: toDate,
        days,
        totals,
    };
};

// Test-only surface: we expose internal helpers and `EVENT_TYPES` via this
// named export so unit tests can validate the pure-logic pieces
// (date normalization, UTC boundary rounding) without needing a Postgres
// instance. NEVER import `__test__` from production code.
export const __test__ = {
    assertPositiveInt,
    toUtcDateString,
    utcTodayString,
    utcYesterdayString,
    normalizeMetricsRange,
    serializeMeta,
    ISO_DATE_LOOSE_RE,
};
