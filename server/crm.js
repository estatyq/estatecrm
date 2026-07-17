import { query } from './db.js';

/**
 * CRM module (Phase 1 MVP).
 *
 * See /docs/CRM_MODULE.md for the full design. This file keeps:
 *  - ensureCrmTables() — idempotent schema bootstrap, called from index.js on boot.
 *  - a small CRUD layer for clients, properties, deals and notes.
 *
 * Each public function is intentionally flat (no ORM) so it's easy to read and
 * trivial to unit test against a scratch Postgres.
 *
 * ---------------------------------------------------------------------------
 * Tenant isolation (Realtor White-Label CRM, Requirement 5)
 * ---------------------------------------------------------------------------
 *
 * Every public CRUD function accepts an optional trailing `tenantId` argument
 * (default `null`). The value semantics are:
 *
 *   - `tenantId === null` → scope to the **global** CRM (platform-owned rows
 *     where `tenant_id IS NULL`). This is the legacy behaviour used by
 *     admin/creator/moderator callers that don't pass a tenant.
 *   - `tenantId === <BIGINT>` → scope to that tenant's CRM rows only.
 *
 * The WHERE predicate used across the module is
 * `tenant_id IS NOT DISTINCT FROM $N` which treats `NULL` as equal to `NULL`
 * in PostgreSQL, so both shapes work through the same SQL (Requirement 5.2,
 * 5.3). Cross-tenant reads return zero rows (→ HTTP 404 at the route layer)
 * rather than rejecting with 403, which preserves the "don't leak existence"
 * guarantee of Requirement 5.3.
 *
 * On create paths (`createClient`, `createCrmProperty`, `createDeal`,
 * `createNote`) the `tenant_id` is taken **exclusively** from the `tenantId`
 * parameter — any `tenant_id` field smuggled through `input` is silently
 * dropped because it is not part of the `*_FIELDS` whitelist (Requirement
 * 5.4).
 *
 * Relationship fields (`client_id`, `crm_property_id`, `deal_id`) are checked
 * against the target tenant before the INSERT is issued so cross-tenant
 * references are impossible (Requirement 5.6) — a mismatch throws
 * `TenantIsolationError`, which the route layer translates into HTTP 404.
 */

/**
 * Thrown when a CRM operation attempts to create a row that would reference a
 * record belonging to a different tenant (Requirement 5.6). Route handlers
 * should catch this error and respond with HTTP 404 so the existence of the
 * other tenant's record is not disclosed.
 */
export class TenantIsolationError extends Error {
    constructor(message = 'cross_tenant_reference', details = {}) {
        super(message);
        this.name = 'TenantIsolationError';
        this.details = details;
    }
}

let tablesReady = false;

export const ensureCrmTables = async () => {
    if (tablesReady) return;
    await query(`
        CREATE TABLE IF NOT EXISTS crm_clients (
            id BIGSERIAL PRIMARY KEY,
            full_name TEXT NOT NULL,
            phone TEXT,
            telegram TEXT,
            email TEXT,
            kind TEXT NOT NULL DEFAULT 'buyer',
            source TEXT,
            notes TEXT,
            budget_min NUMERIC,
            budget_max NUMERIC,
            currency TEXT DEFAULT 'UAH',
            target_city TEXT,
            target_district TEXT,
            target_type TEXT,
            target_transaction TEXT,
            target_rooms INTEGER,
            status TEXT NOT NULL DEFAULT 'active',
            created_by TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    await query(`CREATE INDEX IF NOT EXISTS crm_clients_phone_idx ON crm_clients(phone);`);
    await query(`CREATE INDEX IF NOT EXISTS crm_clients_status_idx ON crm_clients(status);`);
    await query(`CREATE INDEX IF NOT EXISTS crm_clients_city_idx ON crm_clients(target_city);`);

    await query(`
        CREATE TABLE IF NOT EXISTS crm_properties (
            id BIGSERIAL PRIMARY KEY,
            title TEXT NOT NULL,
            transaction TEXT NOT NULL DEFAULT 'rent',
            type TEXT NOT NULL DEFAULT 'apartment',
            price NUMERIC,
            currency TEXT DEFAULT 'UAH',
            rooms INTEGER,
            area NUMERIC,
            floor INTEGER,
            floors_total INTEGER,
            city TEXT,
            district TEXT,
            microdistrict TEXT,
            address TEXT,
            lat DOUBLE PRECISION,
            lng DOUBLE PRECISION,
            owner_client_id BIGINT REFERENCES crm_clients(id) ON DELETE SET NULL,
            owner_phone TEXT,
            owner_name TEXT,
            description TEXT,
            images JSONB DEFAULT '[]'::jsonb,
            status TEXT NOT NULL DEFAULT 'draft',
            is_public BOOLEAN NOT NULL DEFAULT FALSE,
            public_property_id BIGINT,
            tags TEXT[] DEFAULT '{}',
            created_by TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    await query(`CREATE INDEX IF NOT EXISTS crm_properties_city_idx ON crm_properties(city);`);
    await query(`CREATE INDEX IF NOT EXISTS crm_properties_status_idx ON crm_properties(status);`);
    await query(`CREATE INDEX IF NOT EXISTS crm_properties_owner_idx ON crm_properties(owner_client_id);`);

    await query(`
        CREATE TABLE IF NOT EXISTS crm_deals (
            id BIGSERIAL PRIMARY KEY,
            client_id BIGINT NOT NULL REFERENCES crm_clients(id) ON DELETE CASCADE,
            crm_property_id BIGINT REFERENCES crm_properties(id) ON DELETE SET NULL,
            public_property_id BIGINT,
            stage TEXT NOT NULL DEFAULT 'lead',
            note TEXT,
            assigned_to TEXT,
            next_action_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    await query(`CREATE INDEX IF NOT EXISTS crm_deals_client_idx ON crm_deals(client_id);`);
    await query(`CREATE INDEX IF NOT EXISTS crm_deals_stage_idx ON crm_deals(stage);`);
    await query(`CREATE INDEX IF NOT EXISTS crm_deals_next_action_idx ON crm_deals(next_action_at);`);

    await query(`
        CREATE TABLE IF NOT EXISTS crm_notes (
            id BIGSERIAL PRIMARY KEY,
            client_id BIGINT REFERENCES crm_clients(id) ON DELETE CASCADE,
            crm_property_id BIGINT REFERENCES crm_properties(id) ON DELETE CASCADE,
            deal_id BIGINT REFERENCES crm_deals(id) ON DELETE CASCADE,
            kind TEXT NOT NULL DEFAULT 'comment',
            body TEXT NOT NULL,
            created_by TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    await query(`CREATE INDEX IF NOT EXISTS crm_notes_client_idx ON crm_notes(client_id);`);
    await query(`CREATE INDEX IF NOT EXISTS crm_notes_property_idx ON crm_notes(crm_property_id);`);

    // --------------------------------------------------------------------
    // White-label / multi-tenant extensions (Requirement 5.1, 6.1, 7.4, 14.1)
    //
    // Zero-downtime migration: ADD COLUMN IF NOT EXISTS keeps re-runs safe.
    // `tenant_id` is plain BIGINT (no FK to tenants(id)) — the FK can be added
    // in a later migration once the tenants table is provisioned in every
    // deployed environment. Existing rows with `tenant_id IS NULL` remain
    // owned by the global platform CRM, which is the intended backwards
    // compatibility contract.
    // --------------------------------------------------------------------

    await query(`ALTER TABLE crm_clients    ADD COLUMN IF NOT EXISTS tenant_id BIGINT;`);
    await query(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS tenant_id BIGINT;`);
    await query(`ALTER TABLE crm_deals      ADD COLUMN IF NOT EXISTS tenant_id BIGINT;`);
    await query(`ALTER TABLE crm_notes      ADD COLUMN IF NOT EXISTS tenant_id BIGINT;`);

    await query(`CREATE INDEX IF NOT EXISTS crm_clients_tenant_idx    ON crm_clients(tenant_id);`);
    await query(`CREATE INDEX IF NOT EXISTS crm_properties_tenant_idx ON crm_properties(tenant_id);`);
    await query(`CREATE INDEX IF NOT EXISTS crm_deals_tenant_idx      ON crm_deals(tenant_id);`);
    await query(`CREATE INDEX IF NOT EXISTS crm_notes_tenant_idx      ON crm_notes(tenant_id);`);

    // New business flags on crm_properties (Requirements 6.1, 14.1, 7.4).
    await query(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS publish_to_tenant_site BOOLEAN NOT NULL DEFAULT FALSE;`);
    await query(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS publish_to_shared_catalog_no_fee BOOLEAN NOT NULL DEFAULT FALSE;`);
    await query(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS imported_from TEXT;`);
    await query(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS external_id TEXT;`);
    await query(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS external_source_link TEXT;`);

    // CHECK constraint on imported_from — added idempotently via pg_constraint
    // probe, because ADD COLUMN IF NOT EXISTS cannot carry a CHECK on an
    // existing column.
    await query(`
        DO $$ BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conname = 'crm_properties_imported_from_chk'
          ) THEN
            ALTER TABLE crm_properties ADD CONSTRAINT crm_properties_imported_from_chk
              CHECK (imported_from IS NULL OR imported_from IN ('xml','olx','dimria','tenant','user'));
          END IF;
        END $$;
    `);

    // Partial indexes that back the Tenant_Catalog / No_Fee publish filters.
    await query(`
        CREATE INDEX IF NOT EXISTS crm_properties_publish_site_idx
          ON crm_properties(tenant_id, publish_to_tenant_site)
          WHERE publish_to_tenant_site;
    `);
    await query(`
        CREATE INDEX IF NOT EXISTS crm_properties_publish_no_fee_idx
          ON crm_properties(tenant_id, publish_to_shared_catalog_no_fee)
          WHERE publish_to_shared_catalog_no_fee;
    `);

    // Partial unique index for Requirement 7.4 — dedup of imported records
    // per (tenant_id, imported_from, external_id). NULLs are excluded so
    // manually-entered records (imported_from IS NULL) do not collide.
    await query(`
        CREATE UNIQUE INDEX IF NOT EXISTS crm_properties_import_dedup_uidx
          ON crm_properties(tenant_id, imported_from, external_id)
          WHERE imported_from IS NOT NULL AND external_id IS NOT NULL;
    `);

    tablesReady = true;
};

// ---- helpers --------------------------------------------------------------

const CLIENT_FIELDS = [
    'full_name', 'phone', 'telegram', 'email', 'kind', 'source', 'notes',
    'budget_min', 'budget_max', 'currency',
    'target_city', 'target_district', 'target_type', 'target_transaction', 'target_rooms',
    'status', 'created_by'
];

const PROPERTY_FIELDS = [
    'title', 'transaction', 'type', 'price', 'currency',
    'rooms', 'area', 'floor', 'floors_total',
    'city', 'district', 'microdistrict', 'address', 'lat', 'lng',
    'owner_client_id', 'owner_phone', 'owner_name',
    'description', 'images', 'status', 'is_public', 'public_property_id',
    // Requirements 6.1 / 14.1 — white-label publish toggles. Both are
    // plain booleans on the CRM row; the status-gating rule for
    // `publish_to_shared_catalog_no_fee` (Req 14.2: status must be
    // 'active' or 'reserved' at the moment the flag flips to true) is
    // enforced in `updateCrmProperty` below, not via a CHECK constraint,
    // because Req 6.8 / 14.9 state that a downstream status change to
    // 'sold'/'archived' SHOULD quietly hide the row from the catalog
    // without clearing the flag.
    'publish_to_tenant_site', 'publish_to_shared_catalog_no_fee',
    'tags', 'created_by'
];

const DEAL_FIELDS = [
    'client_id', 'crm_property_id', 'public_property_id',
    'stage', 'note', 'assigned_to', 'next_action_at'
];

const sanitizeNum = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};

const sanitizeInt = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
};

const sanitizeBool = (v) => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'boolean') return v;
    const s = String(v).toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(s)) return true;
    if (['false', '0', 'no', 'off'].includes(s)) return false;
    return null;
};

const pickFields = (input, fields) => {
    const out = {};
    for (const f of fields) {
        if (Object.prototype.hasOwnProperty.call(input, f)) {
            out[f] = input[f];
        }
    }
    return out;
};

/**
 * Coerce a typed value based on the field name. Keeps storage consistent with
 * the SQL schema (numeric/integer/boolean/jsonb).
 */
const coerceClientField = (field, value) => {
    if (field === 'budget_min' || field === 'budget_max') return sanitizeNum(value);
    if (field === 'target_rooms') return sanitizeInt(value);
    if (value === '' || value === undefined) return null;
    return value;
};

const coercePropertyField = (field, value) => {
    if (['price', 'area', 'lat', 'lng'].includes(field)) return sanitizeNum(value);
    if (['rooms', 'floor', 'floors_total', 'owner_client_id', 'public_property_id'].includes(field)) {
        return sanitizeInt(value);
    }
    if (field === 'is_public'
        || field === 'publish_to_tenant_site'
        || field === 'publish_to_shared_catalog_no_fee') {
        return sanitizeBool(value);
    }
    if (field === 'images') {
        if (Array.isArray(value)) return JSON.stringify(value);
        if (value === null || value === undefined || value === '') return JSON.stringify([]);
        if (typeof value === 'string') return value; // trust caller if JSON string
        return JSON.stringify([]);
    }
    if (field === 'tags') {
        if (Array.isArray(value)) return value.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
        return [];
    }
    if (value === '' || value === undefined) return null;
    return value;
};

const coerceDealField = (field, value) => {
    if (['client_id', 'crm_property_id', 'public_property_id'].includes(field)) return sanitizeInt(value);
    if (field === 'next_action_at') {
        if (!value) return null;
        const dt = new Date(value);
        return Number.isFinite(dt.getTime()) ? dt.toISOString() : null;
    }
    if (value === '' || value === undefined) return null;
    return value;
};

// ---- tenant helpers -------------------------------------------------------

/**
 * Normalise a tenantId argument to either a positive BIGINT or `null`.
 * Everything else (undefined, empty string, NaN, 0, negative) collapses to
 * `null` so the call is scoped to the global CRM. This makes the API safe
 * when the value comes from a parsed query string.
 */
const normalizeTenantId = (tenantId) => {
    if (tenantId === null || tenantId === undefined || tenantId === '') return null;
    const n = sanitizeInt(tenantId);
    return n && n > 0 ? n : null;
};

/**
 * Verify that a referenced `crm_clients.id` belongs to the given tenant.
 * Returns `true` only when the row exists AND its `tenant_id` is an exact
 * match (NULL matches NULL via IS NOT DISTINCT FROM). Returns `false` if the
 * row does not exist OR belongs to a different tenant — the caller decides
 * whether that is a "not found" or a "cross-tenant" situation.
 *
 * Used to enforce Requirement 5.6 on `crm_deals` / `crm_notes` inserts.
 */
const clientBelongsToTenant = async (clientId, tenantId) => {
    const cid = sanitizeInt(clientId);
    if (!cid) return false;
    const res = await query(
        `SELECT 1 FROM crm_clients
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2
         LIMIT 1`,
        [cid, tenantId],
    );
    return !!res.rows?.[0];
};

/**
 * Verify that a referenced `crm_properties.id` belongs to the given tenant.
 * Same semantics as {@link clientBelongsToTenant} — Requirement 5.6.
 */
const propertyBelongsToTenant = async (propertyId, tenantId) => {
    const pid = sanitizeInt(propertyId);
    if (!pid) return false;
    const res = await query(
        `SELECT 1 FROM crm_properties
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2
         LIMIT 1`,
        [pid, tenantId],
    );
    return !!res.rows?.[0];
};

/**
 * Verify that a referenced `crm_deals.id` belongs to the given tenant.
 * Used by `createNote` to validate `deal_id` cross-references.
 */
const dealBelongsToTenant = async (dealId, tenantId) => {
    const did = sanitizeInt(dealId);
    if (!did) return false;
    const res = await query(
        `SELECT 1 FROM crm_deals
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2
         LIMIT 1`,
        [did, tenantId],
    );
    return !!res.rows?.[0];
};

// ---- CLIENTS --------------------------------------------------------------

/**
 * List clients scoped to a tenant (Requirement 5.2).
 *
 * When `tenantId` is `null` the query returns only global-CRM rows
 * (`tenant_id IS NULL`), preserving the legacy behaviour of
 * admin/creator/moderator callers. When `tenantId` is a BIGINT only rows
 * belonging to that tenant are returned — zero rows of foreign tenants can
 * ever appear in the result, which upholds Requirement 5.3.
 */
export const listClients = async ({ search = '', status = '', city = '', limit = 50, offset = 0 } = {}, tenantId = null) => {
    await ensureCrmTables();
    const scopedTenantId = normalizeTenantId(tenantId);
    const where = [];
    const values = [];
    values.push(scopedTenantId);
    where.push(`tenant_id IS NOT DISTINCT FROM $${values.length}`);
    if (search) {
        values.push(`%${String(search).trim().toLowerCase()}%`);
        where.push(`(LOWER(full_name) LIKE $${values.length}
                    OR LOWER(COALESCE(phone, '')) LIKE $${values.length}
                    OR LOWER(COALESCE(telegram, '')) LIKE $${values.length}
                    OR LOWER(COALESCE(email, '')) LIKE $${values.length})`);
    }
    if (status) {
        values.push(String(status));
        where.push(`status = $${values.length}`);
    }
    if (city) {
        values.push(`%${String(city).trim().toLowerCase()}%`);
        where.push(`LOWER(COALESCE(target_city, '')) LIKE $${values.length}`);
    }
    values.push(Math.max(1, Math.min(200, Number(limit) || 50)));
    values.push(Math.max(0, Number(offset) || 0));
    const sql = `
        SELECT * FROM crm_clients
        WHERE ${where.join(' AND ')}
        ORDER BY updated_at DESC
        LIMIT $${values.length - 1} OFFSET $${values.length}
    `;
    const res = await query(sql, values);
    const countRes = await query(
        `SELECT COUNT(*)::int AS total FROM crm_clients WHERE ${where.join(' AND ')}`,
        values.slice(0, values.length - 2)
    );
    return { items: res.rows || [], total: countRes.rows?.[0]?.total || 0 };
};

/**
 * Fetch a client by id, scoped to a tenant (Requirement 5.2, 5.3).
 *
 * Returns `null` when the row either does not exist OR belongs to a
 * different tenant — the caller cannot distinguish the two cases, which is
 * exactly what Requirement 5.3 mandates ("return 404, not 403, so the
 * existence of other tenants' rows is not disclosed").
 */
export const getClient = async (id, tenantId = null) => {
    await ensureCrmTables();
    const cid = sanitizeInt(id);
    if (!cid) return null;
    const scopedTenantId = normalizeTenantId(tenantId);
    const res = await query(
        `SELECT * FROM crm_clients
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2
         LIMIT 1`,
        [cid, scopedTenantId],
    );
    const client = res.rows?.[0] || null;
    if (!client) return null;
    const [dealsRes, notesRes] = await Promise.all([
        query(
            `SELECT * FROM crm_deals
             WHERE client_id = $1 AND tenant_id IS NOT DISTINCT FROM $2
             ORDER BY updated_at DESC LIMIT 50`,
            [cid, scopedTenantId],
        ),
        query(
            `SELECT * FROM crm_notes
             WHERE client_id = $1 AND tenant_id IS NOT DISTINCT FROM $2
             ORDER BY created_at DESC LIMIT 100`,
            [cid, scopedTenantId],
        ),
    ]);
    return { ...client, deals: dealsRes.rows || [], notes: notesRes.rows || [] };
};

/**
 * Create a new client scoped to a tenant (Requirement 5.4).
 *
 * The `tenant_id` column is set **exclusively** from the `tenantId` argument.
 * Any `tenant_id` field smuggled through `input` is silently dropped because
 * it is not listed in `CLIENT_FIELDS`, so the server never trusts a value
 * coming from the client.
 */
export const createClient = async (input, { createdBy = null } = {}, tenantId = null) => {
    await ensureCrmTables();
    const data = pickFields(input || {}, CLIENT_FIELDS);
    if (!String(data.full_name || '').trim()) {
        throw new Error('full_name is required');
    }
    const scopedTenantId = normalizeTenantId(tenantId);
    const cols = [];
    const placeholders = [];
    const values = [];
    for (const f of CLIENT_FIELDS) {
        if (f === 'created_by') continue;
        const val = coerceClientField(f, data[f]);
        cols.push(f);
        placeholders.push(`$${values.length + 1}`);
        values.push(val);
    }
    cols.push('created_by');
    placeholders.push(`$${values.length + 1}`);
    values.push(createdBy ? String(createdBy) : null);

    // tenant_id is sourced exclusively from the caller-supplied `tenantId`
    // argument — never from `input`. This is Requirement 5.4.
    cols.push('tenant_id');
    placeholders.push(`$${values.length + 1}`);
    values.push(scopedTenantId);

    const sql = `INSERT INTO crm_clients (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`;
    const res = await query(sql, values);
    return res.rows?.[0] || null;
};

/**
 * Update a client scoped to a tenant (Requirement 5.2).
 *
 * Cross-tenant updates silently no-op: the WHERE clause filters by
 * `tenant_id IS NOT DISTINCT FROM $N`, so if the row belongs to a different
 * tenant the UPDATE affects zero rows and we return `null` — exactly the
 * shape callers already expect for "not found".
 */
export const updateClient = async (id, input, tenantId = null) => {
    await ensureCrmTables();
    const cid = sanitizeInt(id);
    if (!cid) return null;
    const scopedTenantId = normalizeTenantId(tenantId);
    const data = pickFields(input || {}, CLIENT_FIELDS);
    const assignments = [];
    const values = [];
    for (const [k, v] of Object.entries(data)) {
        if (k === 'created_by') continue;
        const coerced = coerceClientField(k, v);
        assignments.push(`${k} = $${values.length + 1}`);
        values.push(coerced);
    }
    if (!assignments.length) return getClient(cid, scopedTenantId);
    assignments.push('updated_at = NOW()');
    values.push(cid);
    values.push(scopedTenantId);
    const sql = `
        UPDATE crm_clients SET ${assignments.join(', ')}
        WHERE id = $${values.length - 1} AND tenant_id IS NOT DISTINCT FROM $${values.length}
        RETURNING *
    `;
    const res = await query(sql, values);
    return res.rows?.[0] || null;
};

/**
 * Delete a client scoped to a tenant (Requirement 5.2).
 *
 * Cross-tenant deletes no-op. Returns `true` whenever the SQL executes
 * (matching the existing contract — callers don't check affected-row count)
 * but the row is only removed when it actually belongs to the tenant.
 */
export const deleteClient = async (id, tenantId = null) => {
    await ensureCrmTables();
    const cid = sanitizeInt(id);
    if (!cid) return false;
    const scopedTenantId = normalizeTenantId(tenantId);
    await query(
        `DELETE FROM crm_clients WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2`,
        [cid, scopedTenantId],
    );
    return true;
};

// ---- PROPERTIES -----------------------------------------------------------

/**
 * List CRM properties scoped to a tenant (Requirement 5.2).
 *
 * Same semantics as {@link listClients}: `tenantId=null` returns only
 * global-CRM rows, a numeric `tenantId` returns only that tenant's rows.
 */
export const listProperties = async ({ search = '', status = '', city = '', ownerClientId = null, limit = 50, offset = 0 } = {}, tenantId = null) => {
    await ensureCrmTables();
    const scopedTenantId = normalizeTenantId(tenantId);
    const where = [];
    const values = [];
    values.push(scopedTenantId);
    where.push(`tenant_id IS NOT DISTINCT FROM $${values.length}`);
    if (search) {
        values.push(`%${String(search).trim().toLowerCase()}%`);
        where.push(`(LOWER(title) LIKE $${values.length}
                    OR LOWER(COALESCE(address, '')) LIKE $${values.length}
                    OR LOWER(COALESCE(city, '')) LIKE $${values.length}
                    OR LOWER(COALESCE(district, '')) LIKE $${values.length})`);
    }
    if (status) {
        values.push(String(status));
        where.push(`status = $${values.length}`);
    }
    if (city) {
        values.push(`%${String(city).trim().toLowerCase()}%`);
        where.push(`LOWER(COALESCE(city, '')) LIKE $${values.length}`);
    }
    if (ownerClientId) {
        values.push(sanitizeInt(ownerClientId));
        where.push(`owner_client_id = $${values.length}`);
    }
    values.push(Math.max(1, Math.min(200, Number(limit) || 50)));
    values.push(Math.max(0, Number(offset) || 0));
    const sql = `
        SELECT * FROM crm_properties
        WHERE ${where.join(' AND ')}
        ORDER BY updated_at DESC
        LIMIT $${values.length - 1} OFFSET $${values.length}
    `;
    const res = await query(sql, values);
    const countRes = await query(
        `SELECT COUNT(*)::int AS total FROM crm_properties WHERE ${where.join(' AND ')}`,
        values.slice(0, values.length - 2)
    );
    return { items: res.rows || [], total: countRes.rows?.[0]?.total || 0 };
};

/**
 * Fetch a CRM property by id, scoped to a tenant (Requirement 5.2, 5.3).
 * Returns `null` when the row is missing OR belongs to a different tenant.
 */
export const getCrmProperty = async (id, tenantId = null) => {
    await ensureCrmTables();
    const pid = sanitizeInt(id);
    if (!pid) return null;
    const scopedTenantId = normalizeTenantId(tenantId);
    const res = await query(
        `SELECT * FROM crm_properties
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2
         LIMIT 1`,
        [pid, scopedTenantId],
    );
    return res.rows?.[0] || null;
};

/**
 * Create a CRM property scoped to a tenant (Requirement 5.4, 5.6).
 *
 * `tenant_id` is sourced from the `tenantId` argument only — any value in
 * `input.tenant_id` is ignored (it is not whitelisted in `PROPERTY_FIELDS`).
 *
 * If `owner_client_id` is provided we validate that the referenced client
 * belongs to the same tenant; otherwise we throw `TenantIsolationError` to
 * prevent cross-tenant references (Requirement 5.6).
 */
export const createCrmProperty = async (input, { createdBy = null } = {}, tenantId = null) => {
    await ensureCrmTables();
    const data = pickFields(input || {}, PROPERTY_FIELDS);
    if (!String(data.title || '').trim()) {
        throw new Error('title is required');
    }
    const scopedTenantId = normalizeTenantId(tenantId);

    // Requirement 5.6: owner_client_id, if set, must point at a client in
    // the same tenant scope.
    const ownerClientIdNormalized = sanitizeInt(data.owner_client_id);
    if (ownerClientIdNormalized) {
        const ok = await clientBelongsToTenant(ownerClientIdNormalized, scopedTenantId);
        if (!ok) {
            throw new TenantIsolationError('cross_tenant_reference', {
                field: 'owner_client_id',
                value: ownerClientIdNormalized,
            });
        }
    }

    const cols = [];
    const placeholders = [];
    const values = [];
    for (const f of PROPERTY_FIELDS) {
        if (f === 'created_by') continue;
        const val = coercePropertyField(f, data[f]);
        cols.push(f);
        placeholders.push(`$${values.length + 1}`);
        values.push(val);
    }
    cols.push('created_by');
    placeholders.push(`$${values.length + 1}`);
    values.push(createdBy ? String(createdBy) : null);

    // Requirement 5.4: server-supplied tenant_id only.
    cols.push('tenant_id');
    placeholders.push(`$${values.length + 1}`);
    values.push(scopedTenantId);

    const sql = `INSERT INTO crm_properties (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`;
    const res = await query(sql, values);
    return res.rows?.[0] || null;
};

/**
 * Update a CRM property scoped to a tenant (Requirement 5.2, 5.6).
 * Cross-tenant updates no-op (WHERE clause filters by `tenant_id`). If the
 * update sets `owner_client_id` we re-validate the cross-tenant rule.
 *
 * ---------------------------------------------------------------------------
 * White-label publish toggles (Requirements 6.1, 14.1, 14.2; task 15.5)
 * ---------------------------------------------------------------------------
 *
 * `publish_to_tenant_site` and `publish_to_shared_catalog_no_fee` are both
 * accepted through the standard `PROPERTY_FIELDS` whitelist. Two extra
 * behaviours apply on top of the generic update path:
 *
 *   1. **Status gate for the No_Fee flag (Req 14.2).** When the update
 *      flips `publish_to_shared_catalog_no_fee` from `false → true`, the
 *      row's effective status (the incoming `status` if present, else the
 *      existing one) MUST be `active` or `reserved`. Otherwise we throw
 *      `cannot_publish_nonactive` (surfaced as HTTP 400 by the route
 *      layer). We deliberately do NOT gate idempotent re-saves of an
 *      already-published row: Req 6.8 / 14.9 state that a later status
 *      change to `sold` / `archived` SHOULD quietly hide the object from
 *      the catalog without clearing the flag, so an ordinary edit that
 *      happens to round-trip an unchanged `true` value must still
 *      succeed. We mirror the same logic for `publish_to_tenant_site`
 *      (Req 6.2 uses the same status set).
 *
 *   2. **Audit trail (Req 13.6).** When either publish flag actually
 *      transitions (false→true or true→false), we write a best-effort
 *      `admin_audit_log` row. The write is fire-and-forget: a failure in
 *      the audit logger NEVER rolls back the persisted update (the row
 *      is already committed by the time we reach the logger). The actor
 *      identifiers arrive via the optional `{actorId, actorRole}` options
 *      bag; when they're missing the audit row still records the change
 *      with `NULL` actor metadata, which is consistent with the
 *      "anonymous-system" pattern used by `server/tenants.js` and
 *      `server/tenantBalance.js`.
 */
export const updateCrmProperty = async (
    id,
    input,
    tenantId = null,
    { actorId = null, actorRole = null } = {},
) => {
    await ensureCrmTables();
    const pid = sanitizeInt(id);
    if (!pid) return null;
    const scopedTenantId = normalizeTenantId(tenantId);
    const data = pickFields(input || {}, PROPERTY_FIELDS);

    if (Object.prototype.hasOwnProperty.call(data, 'owner_client_id')) {
        const ownerClientIdNormalized = sanitizeInt(data.owner_client_id);
        if (ownerClientIdNormalized) {
            const ok = await clientBelongsToTenant(ownerClientIdNormalized, scopedTenantId);
            if (!ok) {
                throw new TenantIsolationError('cross_tenant_reference', {
                    field: 'owner_client_id',
                    value: ownerClientIdNormalized,
                });
            }
        }
    }

    // Transition detection for publish flags needs the row BEFORE the
    // update — fetch it once and reuse for (a) the status gate below and
    // (b) the post-commit audit diff. We only pay the extra read when the
    // update actually touches one of the publish flags.
    const hasPublishTenantSite = Object.prototype.hasOwnProperty.call(data, 'publish_to_tenant_site');
    const hasPublishNoFee = Object.prototype.hasOwnProperty.call(data, 'publish_to_shared_catalog_no_fee');
    const hasStatusChange = Object.prototype.hasOwnProperty.call(data, 'status');

    let currentRow = null;
    if (hasPublishTenantSite || hasPublishNoFee) {
        currentRow = await getCrmProperty(pid, scopedTenantId);
        // Row missing (or belongs to another tenant): the UPDATE below
        // would no-op anyway. Short-circuit to `null` so the caller sees
        // the legacy "not found" shape.
        if (!currentRow) return null;
    }

    // Req 14.2 status gate. Enforced only on the `false → true`
    // transition to avoid breaking idempotent saves of already-published
    // rows whose status drifted to 'sold' under Req 14.9.
    if (hasPublishNoFee) {
        const nextNoFee = sanitizeBool(data.publish_to_shared_catalog_no_fee);
        const prevNoFee = !!currentRow.publish_to_shared_catalog_no_fee;
        if (nextNoFee === true && prevNoFee !== true) {
            const effectiveStatus = String(
                (hasStatusChange ? data.status : currentRow.status) || '',
            ).toLowerCase();
            if (effectiveStatus !== 'active' && effectiveStatus !== 'reserved') {
                const err = new Error('cannot_publish_nonactive');
                err.code = 'cannot_publish_nonactive';
                err.details = {
                    field: 'publish_to_shared_catalog_no_fee',
                    status: effectiveStatus,
                };
                throw err;
            }
        }
    }

    // Mirror the same gate for `publish_to_tenant_site` — Req 6.2 uses
    // the same 'active'/'reserved' status set as the Shared_Catalog
    // no-fee flag, so a CRM write must not create the inconsistent
    // state (status=draft AND publish=true).
    if (hasPublishTenantSite) {
        const nextSite = sanitizeBool(data.publish_to_tenant_site);
        const prevSite = !!currentRow.publish_to_tenant_site;
        if (nextSite === true && prevSite !== true) {
            const effectiveStatus = String(
                (hasStatusChange ? data.status : currentRow.status) || '',
            ).toLowerCase();
            if (effectiveStatus !== 'active' && effectiveStatus !== 'reserved') {
                const err = new Error('cannot_publish_nonactive');
                err.code = 'cannot_publish_nonactive';
                err.details = {
                    field: 'publish_to_tenant_site',
                    status: effectiveStatus,
                };
                throw err;
            }
        }
    }

    const assignments = [];
    const values = [];
    for (const [k, v] of Object.entries(data)) {
        if (k === 'created_by') continue;
        const coerced = coercePropertyField(k, v);
        assignments.push(`${k} = $${values.length + 1}`);
        values.push(coerced);
    }
    if (!assignments.length) return getCrmProperty(pid, scopedTenantId);
    assignments.push('updated_at = NOW()');
    values.push(pid);
    values.push(scopedTenantId);
    const sql = `
        UPDATE crm_properties SET ${assignments.join(', ')}
        WHERE id = $${values.length - 1} AND tenant_id IS NOT DISTINCT FROM $${values.length}
        RETURNING *
    `;
    const res = await query(sql, values);
    const updatedRow = res.rows?.[0] || null;
    if (!updatedRow) return null;

    // Best-effort audit diff for publish-flag toggles (Req 13.6,
    // task 15.5). The logger is lazy-imported so this module stays
    // importable in unit-test contexts that don't bootstrap the
    // `admin_audit_log` table; `addAdminAudit` already swallows its own
    // insert errors, but we wrap the whole block in try/catch as an
    // additional safety net — an audit failure NEVER rolls back the
    // persisted row (the UPDATE has already committed).
    if (currentRow) {
        try {
            const auditMod = await import('./adminAudit.js').catch(() => null);
            const add = auditMod?.addAdminAudit;
            if (typeof add === 'function') {
                if (hasPublishTenantSite) {
                    const next = !!updatedRow.publish_to_tenant_site;
                    const prev = !!currentRow.publish_to_tenant_site;
                    if (next !== prev) {
                        await add({
                            actorId,
                            actorRole,
                            action: 'crm_property_publish_tenant_site_toggled',
                            entityType: 'crm_property',
                            entityId: String(pid),
                            meta: {
                                tenant_id: scopedTenantId,
                                prev,
                                next,
                                status: updatedRow.status || null,
                            },
                        });
                    }
                }
                if (hasPublishNoFee) {
                    const next = !!updatedRow.publish_to_shared_catalog_no_fee;
                    const prev = !!currentRow.publish_to_shared_catalog_no_fee;
                    if (next !== prev) {
                        await add({
                            actorId,
                            actorRole,
                            action: 'crm_property_publish_no_fee_toggled',
                            entityType: 'crm_property',
                            entityId: String(pid),
                            meta: {
                                tenant_id: scopedTenantId,
                                prev,
                                next,
                                status: updatedRow.status || null,
                            },
                        });
                    }
                }
            } else {
                // No logger available (e.g. test harness without the
                // module resolver pointing at `adminAudit.js`). Fall
                // back to a structured console line so operators can
                // grep for the transition.
                if (hasPublishTenantSite
                    && !!updatedRow.publish_to_tenant_site !== !!currentRow.publish_to_tenant_site) {
                    console.log('[CRM_AUDIT] publish_to_tenant_site toggled', {
                        tenant_id: scopedTenantId,
                        crm_property_id: pid,
                        prev: !!currentRow.publish_to_tenant_site,
                        next: !!updatedRow.publish_to_tenant_site,
                        actor_id: actorId,
                    });
                }
                if (hasPublishNoFee
                    && !!updatedRow.publish_to_shared_catalog_no_fee !== !!currentRow.publish_to_shared_catalog_no_fee) {
                    console.log('[CRM_AUDIT] publish_to_shared_catalog_no_fee toggled', {
                        tenant_id: scopedTenantId,
                        crm_property_id: pid,
                        prev: !!currentRow.publish_to_shared_catalog_no_fee,
                        next: !!updatedRow.publish_to_shared_catalog_no_fee,
                        actor_id: actorId,
                    });
                }
            }
        } catch (err) {
            console.warn('[CRM] admin_audit write failed (non-fatal):', err?.message || err);
        }
    }

    return updatedRow;
};

/**
 * Delete a CRM property scoped to a tenant (Requirement 5.2). Cross-tenant
 * deletes no-op.
 */
export const deleteCrmProperty = async (id, tenantId = null) => {
    await ensureCrmTables();
    const pid = sanitizeInt(id);
    if (!pid) return false;
    const scopedTenantId = normalizeTenantId(tenantId);
    await query(
        `DELETE FROM crm_properties WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2`,
        [pid, scopedTenantId],
    );
    return true;
};

// ---- DEALS ----------------------------------------------------------------

/**
 * List deals scoped to a tenant (Requirement 5.2).
 */
export const listDeals = async ({ clientId = null, stage = '', assignedTo = '', limit = 50 } = {}, tenantId = null) => {
    await ensureCrmTables();
    const scopedTenantId = normalizeTenantId(tenantId);
    const where = [];
    const values = [];
    values.push(scopedTenantId);
    where.push(`d.tenant_id IS NOT DISTINCT FROM $${values.length}`);
    if (clientId) {
        values.push(sanitizeInt(clientId));
        where.push(`d.client_id = $${values.length}`);
    }
    if (stage) {
        values.push(String(stage));
        where.push(`d.stage = $${values.length}`);
    }
    if (assignedTo) {
        values.push(String(assignedTo));
        where.push(`d.assigned_to = $${values.length}`);
    }
    values.push(Math.max(1, Math.min(500, Number(limit) || 50)));
    const sql = `
        SELECT d.*,
               c.full_name AS client_name,
               c.phone AS client_phone,
               cp.title AS crm_property_title,
               cp.city AS crm_property_city
        FROM crm_deals d
        LEFT JOIN crm_clients c ON c.id = d.client_id
        LEFT JOIN crm_properties cp ON cp.id = d.crm_property_id
        WHERE ${where.join(' AND ')}
        ORDER BY d.updated_at DESC
        LIMIT $${values.length}
    `;
    const res = await query(sql, values);
    return res.rows || [];
};

/**
 * Create a deal scoped to a tenant (Requirement 5.4, 5.6).
 *
 * `tenant_id` is sourced exclusively from the `tenantId` argument.
 *
 * The referenced `client_id` must belong to the same tenant; `crm_property_id`
 * (if provided) must also belong to the same tenant. Any mismatch throws
 * `TenantIsolationError`, which the route layer converts to HTTP 404.
 */
export const createDeal = async (input, tenantId = null) => {
    await ensureCrmTables();
    const data = pickFields(input || {}, DEAL_FIELDS);
    if (!sanitizeInt(data.client_id)) {
        throw new Error('client_id is required');
    }
    const scopedTenantId = normalizeTenantId(tenantId);

    // Requirement 5.6: enforce same-tenant references for client_id and
    // (optional) crm_property_id before the INSERT is attempted.
    const clientIdNormalized = sanitizeInt(data.client_id);
    const clientOk = await clientBelongsToTenant(clientIdNormalized, scopedTenantId);
    if (!clientOk) {
        throw new TenantIsolationError('cross_tenant_reference', {
            field: 'client_id',
            value: clientIdNormalized,
        });
    }
    const propertyIdNormalized = sanitizeInt(data.crm_property_id);
    if (propertyIdNormalized) {
        const propertyOk = await propertyBelongsToTenant(propertyIdNormalized, scopedTenantId);
        if (!propertyOk) {
            throw new TenantIsolationError('cross_tenant_reference', {
                field: 'crm_property_id',
                value: propertyIdNormalized,
            });
        }
    }

    const cols = [];
    const placeholders = [];
    const values = [];
    for (const f of DEAL_FIELDS) {
        const val = coerceDealField(f, data[f]);
        cols.push(f);
        placeholders.push(`$${values.length + 1}`);
        values.push(val);
    }
    // Requirement 5.4: server-supplied tenant_id only.
    cols.push('tenant_id');
    placeholders.push(`$${values.length + 1}`);
    values.push(scopedTenantId);

    const sql = `INSERT INTO crm_deals (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`;
    const res = await query(sql, values);
    return res.rows?.[0] || null;
};

/**
 * Update a deal scoped to a tenant (Requirement 5.2, 5.6). Cross-tenant
 * updates no-op. If `client_id` or `crm_property_id` is changed, we
 * re-validate that the new reference belongs to the same tenant.
 */
export const updateDeal = async (id, input, tenantId = null) => {
    await ensureCrmTables();
    const did = sanitizeInt(id);
    if (!did) return null;
    const scopedTenantId = normalizeTenantId(tenantId);
    const data = pickFields(input || {}, DEAL_FIELDS);

    if (Object.prototype.hasOwnProperty.call(data, 'client_id')) {
        const newClientId = sanitizeInt(data.client_id);
        if (newClientId) {
            const ok = await clientBelongsToTenant(newClientId, scopedTenantId);
            if (!ok) {
                throw new TenantIsolationError('cross_tenant_reference', {
                    field: 'client_id',
                    value: newClientId,
                });
            }
        }
    }
    if (Object.prototype.hasOwnProperty.call(data, 'crm_property_id')) {
        const newPropertyId = sanitizeInt(data.crm_property_id);
        if (newPropertyId) {
            const ok = await propertyBelongsToTenant(newPropertyId, scopedTenantId);
            if (!ok) {
                throw new TenantIsolationError('cross_tenant_reference', {
                    field: 'crm_property_id',
                    value: newPropertyId,
                });
            }
        }
    }

    const assignments = [];
    const values = [];
    for (const [k, v] of Object.entries(data)) {
        const coerced = coerceDealField(k, v);
        assignments.push(`${k} = $${values.length + 1}`);
        values.push(coerced);
    }
    if (!assignments.length) {
        const res = await query(
            `SELECT * FROM crm_deals WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2`,
            [did, scopedTenantId],
        );
        return res.rows?.[0] || null;
    }
    assignments.push('updated_at = NOW()');
    values.push(did);
    values.push(scopedTenantId);
    const sql = `
        UPDATE crm_deals SET ${assignments.join(', ')}
        WHERE id = $${values.length - 1} AND tenant_id IS NOT DISTINCT FROM $${values.length}
        RETURNING *
    `;
    const res = await query(sql, values);
    return res.rows?.[0] || null;
};

/**
 * Delete a deal scoped to a tenant (Requirement 5.2). Cross-tenant deletes
 * no-op.
 */
export const deleteDeal = async (id, tenantId = null) => {
    await ensureCrmTables();
    const did = sanitizeInt(id);
    if (!did) return false;
    const scopedTenantId = normalizeTenantId(tenantId);
    await query(
        `DELETE FROM crm_deals WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2`,
        [did, scopedTenantId],
    );
    return true;
};

// ---- NOTES ----------------------------------------------------------------

/**
 * List notes scoped to a tenant (Requirement 5.2).
 */
export const listNotes = async ({ clientId = null, crmPropertyId = null, dealId = null, limit = 100 } = {}, tenantId = null) => {
    await ensureCrmTables();
    const scopedTenantId = normalizeTenantId(tenantId);
    const where = [];
    const values = [];
    values.push(scopedTenantId);
    where.push(`tenant_id IS NOT DISTINCT FROM $${values.length}`);
    if (clientId) { values.push(sanitizeInt(clientId)); where.push(`client_id = $${values.length}`); }
    if (crmPropertyId) { values.push(sanitizeInt(crmPropertyId)); where.push(`crm_property_id = $${values.length}`); }
    if (dealId) { values.push(sanitizeInt(dealId)); where.push(`deal_id = $${values.length}`); }
    values.push(Math.max(1, Math.min(500, Number(limit) || 100)));
    const sql = `
        SELECT * FROM crm_notes
        WHERE ${where.join(' AND ')}
        ORDER BY created_at DESC
        LIMIT $${values.length}
    `;
    const res = await query(sql, values);
    return res.rows || [];
};

/**
 * Create a note scoped to a tenant (Requirement 5.4, 5.6).
 *
 * `tenant_id` is taken exclusively from the `tenantId` argument. All
 * provided references (`client_id`, `crm_property_id`, `deal_id`) must
 * belong to the same tenant, otherwise `TenantIsolationError` is thrown.
 */
export const createNote = async (input, { createdBy = null } = {}, tenantId = null) => {
    await ensureCrmTables();
    const body = String(input?.body || '').trim();
    if (!body) throw new Error('body is required');
    const scopedTenantId = normalizeTenantId(tenantId);

    const clientIdNormalized = sanitizeInt(input?.client_id);
    if (clientIdNormalized) {
        const ok = await clientBelongsToTenant(clientIdNormalized, scopedTenantId);
        if (!ok) {
            throw new TenantIsolationError('cross_tenant_reference', {
                field: 'client_id',
                value: clientIdNormalized,
            });
        }
    }
    const propertyIdNormalized = sanitizeInt(input?.crm_property_id);
    if (propertyIdNormalized) {
        const ok = await propertyBelongsToTenant(propertyIdNormalized, scopedTenantId);
        if (!ok) {
            throw new TenantIsolationError('cross_tenant_reference', {
                field: 'crm_property_id',
                value: propertyIdNormalized,
            });
        }
    }
    const dealIdNormalized = sanitizeInt(input?.deal_id);
    if (dealIdNormalized) {
        const ok = await dealBelongsToTenant(dealIdNormalized, scopedTenantId);
        if (!ok) {
            throw new TenantIsolationError('cross_tenant_reference', {
                field: 'deal_id',
                value: dealIdNormalized,
            });
        }
    }

    const res = await query(
        `INSERT INTO crm_notes (client_id, crm_property_id, deal_id, kind, body, created_by, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
            clientIdNormalized,
            propertyIdNormalized,
            dealIdNormalized,
            String(input?.kind || 'comment'),
            body,
            createdBy ? String(createdBy) : null,
            scopedTenantId,
        ]
    );
    return res.rows?.[0] || null;
};

/**
 * Delete a note scoped to a tenant (Requirement 5.2). Cross-tenant deletes
 * no-op.
 */
export const deleteNote = async (id, tenantId = null) => {
    await ensureCrmTables();
    const nid = sanitizeInt(id);
    if (!nid) return false;
    const scopedTenantId = normalizeTenantId(tenantId);
    await query(
        `DELETE FROM crm_notes WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2`,
        [nid, scopedTenantId],
    );
    return true;
};
