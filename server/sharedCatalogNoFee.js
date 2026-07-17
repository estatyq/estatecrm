/**
 * server/sharedCatalogNoFee.js
 *
 * Shared_Catalog publication for tenant-owned CRM объектів з
 * `publish_to_shared_catalog_no_fee = true` (Requirements 14.2, 14.5, 14.8).
 *
 * Contract:
 *   - Returns rows from `crm_properties` that satisfy:
 *       publish_to_shared_catalog_no_fee = TRUE
 *       status IN ('active','reserved')
 *       tenants.billing_state = 'active'
 *     (Req 14.5 приховує записи тенантів у `grace`/`expired`/`archived`.)
 *   - Supports the same set of query-string filters as the main
 *     `/api/properties` endpoint (city, district, microdistrict,
 *     transaction, type, rooms, price_min/max). Filters that don't make
 *     sense for CRM records (Dimria-specific flags, feature booleans we
 *     don't track per-CRM) are ignored — the post-processing layer of
 *     `/api/properties` re-applies client-side filters consistently for
 *     all sources.
 *   - Emits rows with `source = 'tenant_no_fee'` so UI and downstream
 *     filters can distinguish them from XML/OLX/DomRia/user sources.
 *
 * Notes for future tasks:
 *   - Task 15.2 (`isDuplicate` + `superseded_by_tenant`) belongs in the
 *     post-processing merge step of `/api/properties` (dedup against
 *     XML/OLX/DomRia after all sources are fetched). This module only
 *     delivers the raw tenant-no-fee feed.
 *   - Task 15.3 (`without_fee=true` query-string filter) will add a
 *     single branch in the route handler that skips all non-`tenant_no_fee`
 *     sources — this module already provides the authoritative feed.
 *   - Task 15.4 (`getNoFeeContacts(crmProperty)`) attaches agent/owner
 *     contact info to individual cards; this module intentionally does
 *     not expose contacts to keep the feed cacheable.
 */

import { query } from './db.js';

/**
 * Normalize a query-string value (string | string[] | null | undefined)
 * into a lowercase trimmed list of non-empty strings.
 */
const toLowerList = (value) => {
    const out = [];
    const push = (v) => {
        if (v === null || v === undefined) return;
        const s = String(v).trim();
        if (!s) return;
        out.push(s.toLowerCase());
    };
    if (Array.isArray(value)) {
        for (const v of value) push(v);
    } else {
        push(value);
    }
    return out;
};

/**
 * Parse a numeric query-string value; return `null` for invalid/unset.
 */
const toFiniteNumber = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};

/**
 * Fetch tenant-no-fee rows from the database with the given filters.
 *
 * @param {object} params
 * @param {string[]} [params.cities]         — lowercase city filter list (OR).
 * @param {string[]} [params.transactions]   — lowercase transaction filter list.
 * @param {string[]} [params.types]          — lowercase property type list.
 * @param {number[]} [params.rooms]          — integer rooms list (exact match).
 * @param {number|null} [params.priceMin]    — inclusive price floor.
 * @param {number|null} [params.priceMax]    — inclusive price ceiling.
 * @param {string[]} [params.districts]      — lowercase district list.
 * @param {string[]} [params.microdistricts] — lowercase microdistrict list.
 * @param {number} [params.limit]            — max rows to return (default 500).
 * @param {number} [params.offset]           — pagination offset (default 0).
 * @returns {Promise<Array<object>>}
 */
export const listTenantNoFeeRows = async ({
    cities = [],
    transactions = [],
    types = [],
    rooms = [],
    priceMin = null,
    priceMax = null,
    districts = [],
    microdistricts = [],
    limit = 500,
    offset = 0,
} = {}) => {
    const where = [
        `cp.publish_to_shared_catalog_no_fee = TRUE`,
        `cp.status IN ('active','reserved')`,
        `cp.tenant_id IS NOT NULL`,
        `t.billing_state = 'active'`,
    ];
    const values = [];
    let idx = 1;

    if (Array.isArray(cities) && cities.length > 0) {
        where.push(`LOWER(COALESCE(cp.city, '')) = ANY($${idx++})`);
        values.push(cities);
    }
    if (Array.isArray(transactions) && transactions.length > 0) {
        where.push(`LOWER(COALESCE(cp.transaction, '')) = ANY($${idx++})`);
        values.push(transactions);
    }
    if (Array.isArray(types) && types.length > 0) {
        where.push(`LOWER(COALESCE(cp.type, '')) = ANY($${idx++})`);
        values.push(types);
    }
    if (Array.isArray(rooms) && rooms.length > 0) {
        const nums = rooms
            .map((r) => Number(r))
            .filter((n) => Number.isFinite(n))
            .map((n) => Math.trunc(n));
        if (nums.length > 0) {
            where.push(`COALESCE(cp.rooms, 0)::int = ANY($${idx++})`);
            values.push(nums);
        }
    }
    const priceMinN = toFiniteNumber(priceMin);
    if (priceMinN !== null) {
        where.push(`COALESCE(cp.price, 0)::numeric >= $${idx++}`);
        values.push(priceMinN);
    }
    const priceMaxN = toFiniteNumber(priceMax);
    if (priceMaxN !== null && priceMaxN > 0) {
        where.push(`COALESCE(cp.price, 0)::numeric <= $${idx++}`);
        values.push(priceMaxN);
    }
    if (Array.isArray(districts) && districts.length > 0) {
        where.push(`LOWER(COALESCE(cp.district, '')) = ANY($${idx++})`);
        values.push(districts);
    }
    if (Array.isArray(microdistricts) && microdistricts.length > 0) {
        where.push(`LOWER(COALESCE(cp.microdistrict, '')) = ANY($${idx++})`);
        values.push(microdistricts);
    }

    const limitN = Math.min(Math.max(1, Number(limit) || 500), 5000);
    const offsetN = Math.max(0, Number(offset) || 0);

    const sql = `
        SELECT
            cp.id,
            cp.tenant_id,
            cp.external_id,
            cp.title,
            cp.transaction,
            cp.type,
            cp.price,
            cp.currency,
            cp.rooms,
            cp.area,
            cp.floor,
            cp.floors_total,
            cp.city,
            cp.district,
            cp.microdistrict,
            cp.address,
            cp.lat,
            cp.lng,
            cp.description,
            cp.images,
            cp.status,
            cp.tags,
            cp.created_at,
            cp.updated_at
        FROM crm_properties cp
        JOIN tenants t ON t.id = cp.tenant_id
        WHERE ${where.join(' AND ')}
        ORDER BY cp.updated_at DESC NULLS LAST, cp.id DESC
        LIMIT $${idx++} OFFSET $${idx++}
    `;
    values.push(limitN);
    values.push(offsetN);

    const res = await query(sql, values);
    return res?.rows || [];
};

/**
 * Coerce any DB `images` column value into a string array (handles
 * JSONB column returned either as an object or as a string).
 */
const parseImagesField = (value) => {
    if (!value) return [];
    if (Array.isArray(value)) {
        return value.filter((x) => typeof x === 'string' && x.trim()).slice(0, 20);
    }
    if (typeof value === 'string') {
        const text = value.trim();
        if (!text) return [];
        try {
            const parsed = JSON.parse(text);
            if (Array.isArray(parsed)) {
                return parsed.filter((x) => typeof x === 'string' && x.trim()).slice(0, 20);
            }
        } catch {
            return [text];
        }
    }
    return [];
};

/**
 * Transform a raw crm_properties row into the shape used by the public
 * `/api/properties` response (same fields as `properties` + user_listings
 * mappers already produce). Emits `source = 'tenant_no_fee'` and
 * preserves `tenant_id` for downstream card rendering (Task 15.4 will
 * use it to fetch contact info).
 */
export const mapTenantNoFeeRowToProperty = (row) => {
    if (!row || typeof row !== 'object') return null;
    const id = Number(row.id);
    const extRaw = row.external_id != null ? String(row.external_id).trim() : '';
    const externalId = extRaw || `tenant_no_fee-${id}`;

    const latNum = row.lat != null ? Number(row.lat) : NaN;
    const lngNum = row.lng != null ? Number(row.lng) : NaN;
    const lat = Number.isFinite(latNum) ? latNum : null;
    const lng = Number.isFinite(lngNum) ? lngNum : null;

    const images = parseImagesField(row.images);
    const imageUrl = images.length > 0 ? images[0] : null;

    const priceNum = row.price != null ? Number(row.price) : NaN;
    const areaNum = row.area != null ? Number(row.area) : NaN;
    const roomsNum = row.rooms != null ? Number(row.rooms) : NaN;
    const floorNum = row.floor != null ? Number(row.floor) : NaN;
    const floorsTotalNum = row.floors_total != null ? Number(row.floors_total) : NaN;

    return {
        id,
        external_id: externalId,
        tenant_id: row.tenant_id != null ? Number(row.tenant_id) : null,
        source: 'tenant_no_fee',
        is_tenant_no_fee: true,
        title: row.title || '',
        transaction: row.transaction || null,
        type: row.type || null,
        price: Number.isFinite(priceNum) ? priceNum : null,
        currency: row.currency || 'UAH',
        rooms: Number.isFinite(roomsNum) ? roomsNum : null,
        area: Number.isFinite(areaNum) ? areaNum : null,
        floor: Number.isFinite(floorNum) ? floorNum : null,
        floors_total: Number.isFinite(floorsTotalNum) ? floorsTotalNum : null,
        city: row.city || null,
        region: null,
        district: row.district || null,
        microdistrict: row.microdistrict || null,
        metro: null,
        village: null,
        address: row.address || null,
        lat,
        lng,
        feed_lat: lat,
        feed_lng: lng,
        map_lat: lat,
        map_lng: lng,
        geo_lat: lat,
        geo_lng: lng,
        map_precision: null,
        geo_confidence: null,
        geo_source: null,
        location_inaccurate: false,
        image_url: imageUrl,
        imageUrl,
        images,
        description: row.description || null,
        status: row.status || null,
        tags: Array.isArray(row.tags) ? row.tags : [],
        raw_data: null,
        // Feature flags: we don't track these per-CRM record. UI filters
        // that require these booleans exclude tenant-no-fee rows, which
        // is acceptable — the tenant feed is a separate source.
        hasLift: false,
        hasInternet: false,
        hasTelevision: false,
        hasWashingMachine: false,
        hasRefrigerator: false,
        hasWaterHeater: false,
        hasMicrowave: false,
        hasOven: false,
        allowPets: null,
        allow1to2Months: false,
        isNewFlat: false,
        updated_at: row.updated_at || null,
        created_at: row.created_at || null,
    };
};

/**
 * Convenience wrapper — runs `listTenantNoFeeRows` and returns the
 * mapped public-facing properties in one go.
 *
 * Used directly by `GET /api/properties` to merge the tenant_no_fee
 * feed into the main response.
 *
 * @param {object} filters — see `listTenantNoFeeRows`.
 * @returns {Promise<Array<object>>}
 */
export const fetchTenantNoFeeProperties = async (filters = {}) => {
    const rows = await listTenantNoFeeRows(filters);
    return rows.map(mapTenantNoFeeRowToProperty).filter(Boolean);
};

/**
 * Build a `listTenantNoFeeRows` argument object from the parsed
 * query-string filters of `GET /api/properties`. Centralises the
 * mapping so both the fastMode and the standard branch stay in sync.
 *
 * @param {object} params
 * @param {string[]} params.cityFilterList         — normalised cities.
 * @param {string[]} params.transactionFilterList  — lowercase transactions.
 * @param {string[]} params.typeFilterList         — lowercase types.
 * @param {object} [params.propertyQueryFilters]   — rich filters object
 *                                                   (`parsePublicPropertyQueryFilters` output).
 * @param {number} [params.limit]
 * @param {number} [params.offset]
 * @returns {object}
 */
export const buildTenantNoFeeQueryParams = ({
    cityFilterList = [],
    transactionFilterList = [],
    typeFilterList = [],
    propertyQueryFilters = null,
    limit = 500,
    offset = 0,
} = {}) => {
    const priceMin = toFiniteNumber(propertyQueryFilters?.price?.min);
    const priceMax = toFiniteNumber(propertyQueryFilters?.price?.max);
    const roomsList = Array.isArray(propertyQueryFilters?.rooms)
        ? propertyQueryFilters.rooms.filter((n) => Number.isFinite(Number(n)))
        : [];
    const districts = toLowerList(propertyQueryFilters?.districts);
    const microdistricts = toLowerList(propertyQueryFilters?.microdistricts);
    return {
        cities: toLowerList(cityFilterList),
        transactions: toLowerList(transactionFilterList),
        types: toLowerList(typeFilterList),
        rooms: roomsList,
        priceMin,
        priceMax,
        districts,
        microdistricts,
        limit,
        offset,
    };
};

// ============================================================================
// Task 15.2 — duplicate detection between tenant_no_fee and external feeds
// (Req 14.6). The rule is "same phone + same address + price within ±5%".
// We treat any hit as authoritative from the tenant side: the external
// card is marked with `superseded_by_tenant: true` so the frontend can
// visually demote it. We do NOT remove the external card from the list
// — removing it would hide the public-source record entirely and lose
// cross-validation signals. See design.md → "Publish_Flag" for the
// rationale behind a mark-not-delete dedup.
//
// `isDuplicate` is intentionally order-agnostic (either argument can be
// the tenant row), so the helper also covers the symmetric case where
// a future caller wants to test "is this external item a dup of any
// tenant item". `markSupersededByTenant` is the O(T*E) bucket-merge
// that runs once per `/api/properties` response; the list sizes stay
// low enough under the realtor plan (≤ `max_published_properties * N_tenants`
// ≤ a few thousand) that the naive pairwise scan is fine without an
// address index. If cardinality grows, we can bucket by normalised
// address prefix (first 8 chars) and only compare within the bucket.
// ============================================================================

/**
 * Reduce a phone string to a digit-only, country-agnostic form.
 * Strips leading country code (380, 38) for Ukrainian numbers so
 * `+380 50 111 22 33`, `050 111 22 33`, `380501112233` all land on
 * the same canonical `501112233`. Short/malformed values return `''`.
 */
const normalizePhoneDigits = (value) => {
    if (value === null || value === undefined) return '';
    const digits = String(value).replace(/\D/g, '');
    if (!digits) return '';
    // Strip common UA international prefixes so formats with / without
    // country code match. Keep the last 10 digits as a stable tail:
    // domestic UA mobile/landline is 10 digits (050-111-22-33), and
    // comparing tails is robust against stray spaces or bracketed codes.
    return digits.length >= 10 ? digits.slice(-10) : digits;
};

/**
 * Normalise an address to a comparable token.
 *
 * Lowercase, collapse whitespace, keep letters + digits only. This is
 * deliberately fuzzy: XML / OLX feeds stamp the same address with
 * different abbreviations ("вул." vs "вулиця", ", буд. 5" vs " 5").
 * The goal is "same physical property" — strict substring is too strict
 * and substring-less matching is too loose. Empty / non-string input
 * yields `''` so callers can short-circuit the comparison.
 */
const normalizeAddress = (value) => {
    if (value === null || value === undefined) return '';
    return String(value)
        .toLowerCase()
        .normalize('NFKC')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .replace(/\s+/g, ' ');
};

/**
 * Extracts any phone signal from a property-shaped object. We probe
 * the fields that `sanitizeItems` in `/api/properties` exposes
 * (`contact_phone`, `owner_phone`) as well as the raw-data fallbacks
 * the XML/OLX mappers pipe into `raw_data.phones`. Returns the first
 * non-empty normalised phone; empty string if none.
 */
const extractPropertyPhone = (item) => {
    if (!item || typeof item !== 'object') return '';
    const direct = normalizePhoneDigits(item.contact_phone || item.owner_phone);
    if (direct) return direct;
    const raw = item.raw_data && typeof item.raw_data === 'object' ? item.raw_data : null;
    if (raw) {
        const rawDirect = normalizePhoneDigits(raw.phone || raw.contact_phone || raw.contactPhone);
        if (rawDirect) return rawDirect;
        const phonesArr = Array.isArray(raw.phones) ? raw.phones : null;
        if (phonesArr) {
            for (const p of phonesArr) {
                const s = typeof p === 'string' ? p : (p && typeof p === 'object' ? (p.number || p.phone) : '');
                const n = normalizePhoneDigits(s);
                if (n) return n;
            }
        }
    }
    return '';
};

/**
 * Determine whether two property-shaped objects point at the same
 * listing (Req 14.6 — phone + address + ±5% price).
 *
 * Returns `false` when any of the three signals is missing or fails —
 * we prefer false-negatives over false-positives here (a missed dup
 * just means both cards remain visible, while a spurious dup would
 * incorrectly hide a legitimate external record).
 */
export const isDuplicate = (a, b) => {
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;

    const phoneA = extractPropertyPhone(a);
    const phoneB = extractPropertyPhone(b);
    if (!phoneA || !phoneB || phoneA !== phoneB) return false;

    const addrA = normalizeAddress(a.address || a.street || '');
    const addrB = normalizeAddress(b.address || b.street || '');
    if (!addrA || !addrB || addrA !== addrB) return false;

    const priceA = Number(a.price);
    const priceB = Number(b.price);
    if (!Number.isFinite(priceA) || !Number.isFinite(priceB)) return false;
    if (priceA <= 0 || priceB <= 0) return false;
    // ±5% by the larger of the two prices to keep the relation
    // symmetric regardless of which side is "a" vs "b".
    const max = Math.max(priceA, priceB);
    const diff = Math.abs(priceA - priceB);
    if (diff / max > 0.05) return false;

    return true;
};

/**
 * Walk a mixed list (tenant_no_fee first, external sources after —
 * that's the order `/api/properties` concatenates) and stamp
 * `superseded_by_tenant: true` on every non-tenant row that has a
 * tenant-side duplicate.
 *
 * Mutates the items in place and also returns the same array for
 * chaining. We split the list into tenant vs external passes up-front
 * so the inner loop only compares externals against the (usually
 * smaller) tenant set, making the cost O(T*E) instead of O(N²).
 *
 * _Requirements: 14.6 — Task 15.2_
 */
export const markSupersededByTenant = (items) => {
    if (!Array.isArray(items) || items.length === 0) return items;
    const tenantItems = [];
    const externalItems = [];
    for (const it of items) {
        if (!it || typeof it !== 'object') continue;
        if (it.source === 'tenant_no_fee' || it.is_tenant_no_fee === true) {
            tenantItems.push(it);
        } else {
            externalItems.push(it);
        }
    }
    if (tenantItems.length === 0 || externalItems.length === 0) return items;
    for (const ext of externalItems) {
        for (const tenant of tenantItems) {
            if (isDuplicate(tenant, ext)) {
                ext.superseded_by_tenant = true;
                ext.superseded_by_tenant_id = tenant.tenant_id || tenant.id || null;
                break;
            }
        }
    }
    return items;
};

// ============================================================================
// Task 15.4 — No-fee card contacts (Req 14.4)
//
// The public catalog card for a `tenant_no_fee` listing must expose the
// realtor's contact so the seeker can reach them WITHOUT going through
// a broker that collects a fee. Priority: assigned agent (human who
// owns the lead) first, then the tenant owner (agency principal) as
// a fallback. Req 14.4 explicitly forbids email — we only surface
// phone + telegram handle, both of which the user can click to open.
// ============================================================================

/**
 * Look up the public contact record for a `tenant_no_fee` CRM property.
 *
 * Resolution order:
 *   1. `crm_properties.assigned_to` → `tg_users` — the agent the owner
 *      personally routed this listing to. Surface their phone, display
 *      name, and telegram username.
 *   2. Fall back to `crm_properties.owner_phone` + `owner_name` — the
 *      agency principal saved these when publishing the listing.
 *
 * Returns `null` when the property does not exist, belongs to a
 * different tenant, has `publish_to_shared_catalog_no_fee = FALSE`,
 * is in an archived/grace/expired billing state, or truly has no
 * contact record. The route layer must treat `null` as HTTP 404 so
 * consumers cannot enumerate tenants by scanning ids.
 *
 * NEVER returns `email`, even if `tg_users.email` is populated — Req
 * 14.4 is explicit that email must not surface on the public catalog.
 *
 * @param {number|string} crmPropertyId
 * @returns {Promise<{phone: string|null, telegram_display_name?: string|null, telegram_username?: string|null} | null>}
 *
 * _Requirements: 14.4 — Task 15.4_
 */
export const getNoFeeContacts = async (crmPropertyId) => {
    const id = Number.parseInt(String(crmPropertyId ?? ''), 10);
    if (!Number.isFinite(id) || id <= 0) return null;

    // One round-trip — LEFT JOIN so we don't lose the row when
    // `assigned_to` is unset. `tenants.billing_state = 'active'`
    // mirrors the feed filter in `listTenantNoFeeRows`: once a tenant
    // drops out of `active`, their card is no longer in the public
    // feed, and the detail endpoint must stop surfacing contacts too.
    const res = await query(
        `SELECT cp.id,
                cp.assigned_to,
                cp.owner_phone,
                cp.owner_name,
                u.display_name AS agent_display_name,
                u.username     AS agent_username,
                u.phone        AS agent_phone
           FROM crm_properties cp
           JOIN tenants t ON t.id = cp.tenant_id
      LEFT JOIN tg_users u ON u.tg_id::text = cp.assigned_to
          WHERE cp.id = $1
            AND cp.publish_to_shared_catalog_no_fee = TRUE
            AND cp.status IN ('active','reserved')
            AND t.billing_state = 'active'
          LIMIT 1`,
        [id],
    );
    const row = res?.rows?.[0];
    if (!row) return null;

    // Agent branch — surface whatever identifying fields the `tg_users`
    // row has. Phone falls back to `owner_phone` when the agent record
    // does not carry a phone, so every contact card has at least one
    // call-to-action handle.
    if (row.assigned_to && (row.agent_phone || row.agent_username || row.agent_display_name)) {
        return {
            phone: row.agent_phone || row.owner_phone || null,
            telegram_display_name: row.agent_display_name || null,
            telegram_username: row.agent_username || null,
        };
    }

    // Owner branch — pure CRM-maintained contact, no `tg_users` join.
    if (row.owner_phone || row.owner_name) {
        return {
            phone: row.owner_phone || null,
            telegram_display_name: row.owner_name || null,
            telegram_username: null,
        };
    }

    return null;
};
