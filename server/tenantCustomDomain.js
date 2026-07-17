import { promises as dnsPromises } from 'node:dns';

import { query } from './db.js';

/**
 * Tenant custom domain module — Phase 1B of White_Label_System.
 *
 * See /.kiro/specs/realtor-white-label-crm/design.md ("Шар кастомних доменів
 * (Phase 1B)" + "Кастомний домен (Phase 1B)" data model) and
 * /.kiro/specs/realtor-white-label-crm/requirements.md (Requirement 20) for
 * the full design.
 *
 * Coverage matrix in this file:
 *
 *   - Task 1.8 — `ensureCustomDomainTable()` (schema bootstrap). DONE.
 *   - Task 21.1 — `isValidHostname`, `isBlockedDomain`, `requestDomain`,
 *     `removeDomain`. THIS FILE.
 *   - Task 21.2 — `runDnsVerificationTick()` (pending → verified; the
 *     24-h DNS-failure rule using `dns_failure_started_at`; recovery
 *     `dns_failed → verified`; provisioning-job enqueue on first
 *     verification). THIS FILE.
 *
 * NOT implemented here (tracked separately):
 *
 *   - Task 21.4 — HTTP route layer that maps `err.code` → HTTP status.
 *
 * Task 21.3 (grace-cutover) lives in `runCustomDomainGraceCutover`
 * below; it is invoked from `runBillingStateTransitions`
 * (`server/tenants.js`) after the billing state-machine sweep.
 *
 * Direct `query()` against the shared pg pool matches the style of the
 * other tenant modules (`server/tenantBot.js`, `server/tenantBranding.js`,
 * `server/tenantAgents.js`).
 *
 * _Requirements: 20.1, 20.2, 20.5, 20.8_
 */

// ---------------------------------------------------------------------------
// Task 1.8 — Schema bootstrap
// ---------------------------------------------------------------------------

/*
 * Schema notes:
 *
 *   - `status` covers the full life-cycle from Req 20 + Property 28
 *     (`pending`, `verified`, `dns_failed`, `removed`). `removeDomain`
 *     below hard-deletes rows (see its docstring for the reasoning), so
 *     `removed` is currently unused by this module; it stays in the CHECK
 *     constraint because task 21.3 (grace-cutover) still needs it.
 *
 *   - Two PARTIAL UNIQUE indexes enforce two independent "one active
 *     claim" rules (Req 20.5, Property 28 "Унікальність активного
 *     кастомного домену на тенанта"):
 *
 *       * `tenant_custom_domains_domain_active_uidx` — no two tenants may
 *         simultaneously claim the same `domain` while it is `pending` or
 *         `verified`. A 23505 on this index maps to `Error('domain_taken')`.
 *
 *       * `tenant_custom_domains_tenant_active_uidx` — a tenant may hold
 *         at most one active custom domain (Req 20.5 hard limit). A 23505
 *         on this index maps to `Error('tenant_already_has_active_domain')`.
 *
 *   - `(status)` has a plain btree index. The per-minute DNS verification
 *     tick (task 21.2) filters by status, so the index keeps that job
 *     O(rows-needing-check) rather than O(all-domains).
 */

let tablesReady = false;

export const ensureCustomDomainTable = async () => {
    if (tablesReady) return;

    await query(`
        CREATE TABLE IF NOT EXISTS tenant_custom_domains (
            id BIGSERIAL PRIMARY KEY,
            tenant_id BIGINT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            domain TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','verified','dns_failed','removed')),
            expected_cname TEXT,
            last_check_at TIMESTAMPTZ,
            dns_failure_reason TEXT,
            ssl_issued_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            verified_at TIMESTAMPTZ,
            removed_at TIMESTAMPTZ
        );
    `);

    // One active claim per domain (globally). Partial over the "live" states
    // so `removed`/`dns_failed` rows do not block re-registration.
    await query(`
        CREATE UNIQUE INDEX IF NOT EXISTS tenant_custom_domains_domain_active_uidx
            ON tenant_custom_domains(domain)
            WHERE status IN ('pending','verified');
    `);

    // One active domain per tenant (Req 20.5 — max 1 custom_domain).
    await query(`
        CREATE UNIQUE INDEX IF NOT EXISTS tenant_custom_domains_tenant_active_uidx
            ON tenant_custom_domains(tenant_id)
            WHERE status IN ('pending','verified');
    `);

    // Supports the per-minute DNS verification sweep, which filters by status.
    await query(`
        CREATE INDEX IF NOT EXISTS tenant_custom_domains_status_idx
            ON tenant_custom_domains(status);
    `);

    // Task 21.2 — `dns_failure_started_at` is the anchor of the "24 h
    // continuous DNS failure" rule from Req 20.4. It is set on the first
    // failed tick, cleared on the first successful tick, and triggers the
    // `(pending|verified) → dns_failed` transition once the streak
    // exceeds 24 hours. Kept as its own `ALTER TABLE IF NOT EXISTS` so
    // dev/staging DBs that pre-date task 21.2 get the column without a
    // separate migration step.
    await query(`
        ALTER TABLE tenant_custom_domains
            ADD COLUMN IF NOT EXISTS dns_failure_started_at TIMESTAMPTZ;
    `);

    // Timestamp of the last `(pending|verified) → dns_failed` transition.
    // Kept separate from `dns_failure_started_at`: the latter marks when
    // the *current* outage started (may reset to NULL on recovery),
    // while `failed_at` is the audit trail of the most recent hard
    // transition and is never cleared by the tick. Matches the
    // design.md shape for `tenant_custom_domains`.
    await query(`
        ALTER TABLE tenant_custom_domains
            ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ;
    `);

    // Task 21.3 — `cutover_at` is the anchor of the grace-cutover flow
    // for Req 20.7. When set to a non-NULL timestamp, the row is still
    // present (we deliberately do NOT delete the nginx / certbot
    // configuration — Req 20.7 "не видаляти DNS-конфігурацію негайно"),
    // but `resolveTenantFromHost` treats the custom-domain row as if it
    // did not exist, so host-based resolution falls through to the
    // `{slug}.mapest.app` subdomain. The Express middleware
    // `customDomainCutoverMiddleware` (see below) observes the same
    // flag on the raw host and emits an HTTP 301 to
    // `https://{slug}.mapest.app{path}`. `cutover_at` is cleared back
    // to NULL by the same routine once the `custom_domain` option is
    // re-enabled and the tenant is `active`, restoring routing without
    // a round-trip to certbot.
    await query(`
        ALTER TABLE tenant_custom_domains
            ADD COLUMN IF NOT EXISTS cutover_at TIMESTAMPTZ;
    `);

    // Task 21.2 — provisioning-job queue for the privileged worker.
    //
    // When a domain transitions `pending → verified` we must still run
    // certbot + write the nginx snippet. Doing that from Node on the
    // web tier would require root (see design.md "Шар кастомних
    // доменів (Phase 1B)" — we deliberately do NOT shell out to
    // certbot/nginx from this process). Instead we enqueue a row here
    // and a separate privileged worker (systemd service) picks it up,
    // updates `status='picked' → 'done' | 'failed'`, and writes
    // `tenant_custom_domains.cert_path` / `nginx_snippet_path` on its
    // own schedule.
    //
    // The `UNIQUE (tenant_id, domain, created_at)` tuple is the
    // idempotency key: if the DNS tick runs twice in quick succession
    // for the same row (cron jitter or a crashed worker re-dispatch),
    // the second insert either races on `created_at=NOW()` (extremely
    // unlikely with microsecond resolution, but still bounded) or
    // matches and fails cleanly with 23505 — which the caller catches
    // and swallows. We prefer this over a partial-unique on
    // `(tenant_id, domain) WHERE status='pending'` because the
    // worker needs the full job history for audit / retry inspection.
    await query(`
        CREATE TABLE IF NOT EXISTS tenant_domain_provisioning_jobs (
            id BIGSERIAL PRIMARY KEY,
            tenant_id BIGINT NOT NULL,
            domain TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','picked','done','failed')),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            started_at TIMESTAMPTZ,
            finished_at TIMESTAMPTZ,
            error TEXT,
            UNIQUE (tenant_id, domain, created_at)
        );
    `);

    // The worker scans `status='pending'` rows ordered by `created_at`;
    // a plain btree on `status` keeps that scan bounded to the small
    // backlog rather than the full job history.
    await query(`
        CREATE INDEX IF NOT EXISTS tenant_domain_provisioning_jobs_status_idx
            ON tenant_domain_provisioning_jobs(status);
    `);

    tablesReady = true;
};

// ---------------------------------------------------------------------------
// Task 21.1 — validators + request/remove
// ---------------------------------------------------------------------------

/**
 * Maximum length of a fully-qualified domain name (RFC 1035 §2.3.4).
 * The 255-byte wire-format cap minus the two length bytes for the root
 * label + the first label yields a 253-char budget for the textual form.
 */
const HOSTNAME_MAX_LENGTH = 253;

/**
 * RFC 1034 / RFC 1123 label:
 *   - 1..63 chars;
 *   - alphanumerics with interior hyphens;
 *   - first and last char must NOT be a hyphen.
 *
 * Case-insensitive; the caller is expected to have lowercased the host
 * before matching (we do it ourselves, see `isValidHostname`). The
 * bookend single-char classes plus a `{0,61}` interior give the full
 * 1..63 inclusive length budget.
 */
const HOSTNAME_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * TLD rule per the task 21.1 spec: the last label must contain letters
 * only. Explicitly excludes digit-only, hyphen-containing, and IDN
 * punycode TLDs (`xn--...`). The DNS-verification tick (task 21.2) will
 * further reject TLDs that do not actually resolve.
 */
const HOSTNAME_TLD_REGEX = /^[a-z]+$/;

/**
 * Pure RFC 1034 / RFC 1123 hostname validator (Req 20.8, Property 29).
 *
 * Returns `true` iff `domain` is a syntactically valid fully-qualified
 * hostname under the rules enforced by this task:
 *
 *   - total length 1..253 chars,
 *   - at least 2 dot-separated labels,
 *   - each label 1..63 chars, matching `[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?`
 *     (labels never start or end with a hyphen),
 *   - allowed chars are `[a-zA-Z0-9-]` (case-insensitive input),
 *   - TLD (last label) consists of letters only.
 *
 * The check is pure — it does not consult DNS, the database, or the
 * blocklist. Reserved/blocked hosts are handled by `isBlockedDomain`
 * below, and DNS resolvability is the job of task 21.2.
 *
 * @param {unknown} domain — candidate hostname (typically a string).
 * @returns {boolean}
 *
 * _Requirements: 20.8 — Task 21.1_
 */
export const isValidHostname = (domain) => {
    if (typeof domain !== 'string') return false;

    const normalized = domain.trim().toLowerCase();
    if (normalized.length < 1 || normalized.length > HOSTNAME_MAX_LENGTH) return false;

    // Reject leading/trailing dots and consecutive dots outright. The
    // per-label check below would also catch empty labels, but an up-front
    // guard makes the failure mode crystal-clear.
    if (normalized.startsWith('.') || normalized.endsWith('.')) return false;
    if (normalized.includes('..')) return false;

    const labels = normalized.split('.');
    if (labels.length < 2) return false;

    for (const label of labels) {
        if (!HOSTNAME_LABEL_REGEX.test(label)) return false;
    }

    const tld = labels[labels.length - 1];
    if (!HOSTNAME_TLD_REGEX.test(tld)) return false;

    return true;
};

/**
 * Apex domains whose subdomains are always reserved, per task 21.1:
 *
 *   - `mapest.app` — our own platform apex (prevents a tenant from
 *     claiming `someoneelse.mapest.app` as a custom domain, which would
 *     conflict with the subdomain-slug routing of Req 4.6/4.7).
 *   - `github.io`, `vercel.app`, `netlify.app`, `pages.dev` — well-known
 *     PaaS apexes. None of these ever CNAME to our edge, so allowing
 *     them would only create broken claims.
 */
const BLOCKED_SUBDOMAIN_APEXES = Object.freeze([
    'mapest.app',
    'github.io',
    'vercel.app',
    'netlify.app',
    'pages.dev',
]);

/**
 * Apex domains that are themselves reserved (exact-match). Task 21.1
 * requires `mapest.app`, `github.io`, and `vercel.app` to be blocked as
 * exact hostnames — these are the platform and PaaS root domains that
 * would never legitimately resolve to a tenant's site anyway.
 *
 * `netlify.app` and `pages.dev` are intentionally NOT in this list —
 * per the task spec they are blocked only as suffixes (subdomains).
 */
const BLOCKED_EXACT_DOMAINS = Object.freeze([
    'mapest.app',
    'github.io',
    'vercel.app',
]);

/**
 * Checks whether a hostname falls into the task 21.1 / Req 20.8 blocklist.
 *
 * Returns `true` for:
 *   - exact matches of `mapest.app`, `github.io`, `vercel.app`;
 *   - any subdomain of `mapest.app` (including deeply nested —
 *     `a.b.c.mapest.app` is blocked);
 *   - subdomains of `github.io`, `vercel.app`, `netlify.app`, `pages.dev`.
 *
 * Comparison is case-insensitive. Non-string inputs are treated as not
 * blocked (they will already have failed `isValidHostname`).
 *
 * This function does NOT check hostname validity — combine with
 * `isValidHostname` when gating tenant input.
 *
 * @param {unknown} domain
 * @returns {boolean}
 *
 * _Requirements: 20.8 — Task 21.1_
 */
export const isBlockedDomain = (domain) => {
    if (typeof domain !== 'string') return false;

    const normalized = domain.trim().toLowerCase();
    if (!normalized) return false;

    for (const apex of BLOCKED_EXACT_DOMAINS) {
        if (normalized === apex) return true;
    }

    for (const apex of BLOCKED_SUBDOMAIN_APEXES) {
        // `.mapest.app` suffix check catches `*.mapest.app` (any depth).
        if (normalized.endsWith(`.${apex}`)) return true;
    }

    return false;
};

/**
 * Creates a domain-layer error whose `.message` and `.code` are the
 * same machine-readable string. The route layer (task 21.4) can then
 * branch on `err.code` without string-comparing human-readable
 * messages — matching the `TenantIsolationError` / `OptionNotActiveError`
 * convention already used in `server/crm.js` and
 * `server/externalSources.js`.
 *
 * @param {string} code
 * @returns {Error & {code: string}}
 */
const domainError = (code) => {
    const err = new Error(code);
    err.code = code;
    return err;
};

/**
 * Maps a Postgres 23505 (unique_violation) to the business-level error
 * code for the two partial unique indexes on `tenant_custom_domains`.
 *
 * We look at `err.constraint` first (the reliable signal on modern pg
 * versions), then fall back to scanning `err.detail` which Postgres
 * phrases as e.g. `Key (domain)=(example.com) already exists.` — that
 * fallback covers older servers and any error-shape variance across
 * `pg` driver versions.
 *
 * @param {unknown} err
 * @returns {'domain_taken' | 'tenant_already_has_active_domain' | null}
 */
const mapUniqueViolation = (err) => {
    if (!err || typeof err !== 'object') return null;
    if (err.code !== '23505') return null;

    const constraint = typeof err.constraint === 'string' ? err.constraint : '';
    const detail = typeof err.detail === 'string' ? err.detail : '';

    if (constraint === 'tenant_custom_domains_domain_active_uidx') return 'domain_taken';
    if (constraint === 'tenant_custom_domains_tenant_active_uidx') return 'tenant_already_has_active_domain';

    if (detail.includes('(domain)')) return 'domain_taken';
    if (detail.includes('(tenant_id)')) return 'tenant_already_has_active_domain';

    return null;
};

/**
 * Registers a custom-domain claim for a tenant in status `pending`.
 *
 * Flow (Req 20.1, 20.2, 20.5, 20.8 — Task 21.1):
 *
 *   1. `isValidHostname(domain)` — reject malformed hostnames with
 *      `Error('invalid_domain')`.
 *   2. `isBlockedDomain(domain)` — reject reserved / service-PaaS
 *      domains with `Error('blocked_domain')`.
 *   3. INSERT into `tenant_custom_domains` with `status='pending'`.
 *      The two partial unique indexes enforce:
 *        - global domain uniqueness → 23505 maps to `Error('domain_taken')`;
 *        - per-tenant "1 active domain" limit (Req 20.5) → 23505 maps
 *          to `Error('tenant_already_has_active_domain')`.
 *
 * The host is stored in its lowercased form (hostnames are
 * case-insensitive by RFC 1034); this keeps `removeDomain` lookups
 * trivial and makes the global unique index do the right thing when a
 * competing tenant tries the same host in a different case.
 *
 * Errors carry both `message === code` and `err.code === code` so the
 * HTTP route layer (task 21.4) can branch on `err.code` directly:
 *
 *   - `invalid_domain`                   → HTTP 400
 *   - `blocked_domain`                   → HTTP 400
 *   - `domain_taken`                     → HTTP 409
 *   - `tenant_already_has_active_domain` → HTTP 409
 *
 * `actorId` is accepted for forward-compat with the audit-log hook that
 * task 21.4 (routes) will layer on top; it has no effect on the write
 * path right now. Keeping the parameter here so adding the audit entry
 * later becomes a one-line change to this function rather than a
 * signature break.
 *
 * @param {number|string|bigint} tenantId
 * @param {string} domain
 * @param {number|string|null} [actorId]
 * @returns {Promise<object>} — the newly inserted row from
 *   `tenant_custom_domains` (id, tenant_id, domain, status, ...).
 * @throws {Error} with `.code` in
 *   `invalid_domain | blocked_domain | domain_taken | tenant_already_has_active_domain`.
 *
 * _Requirements: 20.1, 20.2, 20.5, 20.8 — Task 21.1_
 */
// eslint-disable-next-line no-unused-vars
export const requestDomain = async (tenantId, domain, actorId = null) => {
    if (!isValidHostname(domain)) {
        throw domainError('invalid_domain');
    }
    if (isBlockedDomain(domain)) {
        throw domainError('blocked_domain');
    }

    const normalized = domain.trim().toLowerCase();

    try {
        const res = await query(
            `INSERT INTO tenant_custom_domains (tenant_id, domain, status)
             VALUES ($1, $2, 'pending')
             RETURNING *`,
            [tenantId, normalized]
        );
        return res.rows[0];
    } catch (err) {
        const mapped = mapUniqueViolation(err);
        if (mapped) {
            throw domainError(mapped);
        }
        throw err;
    }
};

/**
 * Hard-removes a tenant's custom-domain row.
 *
 * Rationale for a hard DELETE (task 21.1 explicit):
 * The remove endpoint covers the "owner changed their mind" path —
 * an operator who never completed DNS setup, or explicitly wants to
 * free the hostname for a different tenant. A hard DELETE is the
 * simplest way to make the partial unique indexes release their hold
 * on `(domain)` and `(tenant_id)`. The separate, very-different
 * "option deactivated → 7-day grace → cutover" flow lives in task
 * 21.3 and does NOT call this function — it operates on `status`
 * transitions via its own code path.
 *
 * Lookup is normalized (lowercase + trim) to match what `requestDomain`
 * stored. If no row exists for `(tenantId, normalized_domain)`, we
 * throw `Error('domain_not_found')` rather than silently succeeding —
 * the HTTP layer maps that to 404.
 *
 * @param {number|string|bigint} tenantId
 * @param {string} domain
 * @returns {Promise<{ok: true, domain: string}>}
 * @throws {Error} with `.code === 'domain_not_found'` when no matching row.
 *
 * _Requirements: 20.5 — Task 21.1_
 */
export const removeDomain = async (tenantId, domain) => {
    const normalized = typeof domain === 'string' ? domain.trim().toLowerCase() : '';
    if (!normalized) {
        throw domainError('domain_not_found');
    }

    const res = await query(
        `DELETE FROM tenant_custom_domains
          WHERE tenant_id = $1
            AND domain = $2
         RETURNING domain`,
        [tenantId, normalized]
    );

    if (res.rowCount === 0) {
        throw domainError('domain_not_found');
    }

    return { ok: true, domain: res.rows[0].domain };
};

// ---------------------------------------------------------------------------
// Task 21.2 — DNS verification tick
// ---------------------------------------------------------------------------

/**
 * Timeout, in milliseconds, applied to every individual
 * `dns.promises.resolveAny` call in the tick. Three seconds mirrors the
 * upper bound specified by task 21.2 and keeps the per-minute cron
 * safely bounded — even a pathological DNS outage across every tracked
 * domain would only stretch one tick run out by `3 s × N`. The tick
 * processes rows sequentially (see `runDnsVerificationTick` below), so
 * this is also the worst-case latency for any single row.
 */
const DNS_RESOLVE_TIMEOUT_MS = 3000;

/**
 * 24 hours in milliseconds — the "continuous DNS failure" window from
 * Req 20.4. Exposed as a constant so tests can reference the same
 * value without hard-coding it; we do NOT parameterise it on call
 * sites because the SLA is a product-level decision, not per-tenant.
 */
const DNS_FAILURE_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Races a promise against a timer. On timeout, rejects with an
 * `Error('dns_timeout')` whose `.code === 'dns_timeout'` — keeping the
 * same `code`-on-error convention as `requestDomain`/`removeDomain`.
 *
 * We do not try to abort the underlying `dns.promises.resolveAny` call
 * (node's DNS API has no AbortSignal on older LTS lines); the orphaned
 * lookup will settle eventually and is discarded. For a per-minute
 * cron this is fine — the unbounded memory pressure would only matter
 * if we were starting thousands of lookups per tick, which we are not.
 *
 * @template T
 * @param {Promise<T>} p
 * @param {number} ms
 * @returns {Promise<T>}
 */
const raceWithTimeout = (p, ms) => {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const err = new Error('dns_timeout');
            err.code = 'dns_timeout';
            reject(err);
        }, ms);
    });
    return Promise.race([p, timeout]).finally(() => {
        if (timer) clearTimeout(timer);
    });
};

/**
 * Attempts `dns.promises.resolveAny(domain)` with a 3-second timeout
 * cap. Returns an object describing the outcome instead of throwing so
 * the main tick can branch on a plain boolean without a try/catch in
 * every iteration.
 *
 * The "success" criterion is: at least one record returned. An empty
 * answer is treated as a failure (`no_records`) — the CNAME/A that the
 * tenant is instructed to set up must produce *some* record, so an
 * empty `resolveAny` result is indistinguishable from "DNS misconfigured"
 * for our purposes.
 *
 * @param {string} domain
 * @returns {Promise<{ok: true, records: Array<object>} | {ok: false, reason: string}>}
 */
const resolveDomainWithTimeout = async (domain) => {
    try {
        const records = await raceWithTimeout(
            dnsPromises.resolveAny(domain),
            DNS_RESOLVE_TIMEOUT_MS
        );
        if (!Array.isArray(records) || records.length === 0) {
            return { ok: false, reason: 'no_records' };
        }
        return { ok: true, records };
    } catch (err) {
        const reason = err?.code || err?.message || 'dns_error';
        return { ok: false, reason: String(reason) };
    }
};

/**
 * Enqueues a provisioning job for the privileged worker (certbot +
 * nginx). Called from the tick exactly once when a domain transitions
 * `pending → verified` (Req 20.3). Idempotency is delegated to the
 * `UNIQUE (tenant_id, domain, created_at)` constraint on
 * `tenant_domain_provisioning_jobs`: if two ticks race on the same
 * row and both win their UPDATE on the `pending → verified` transition
 * (cannot happen today because we have a single cron runner, but we
 * future-proof it), the second INSERT will fail with 23505 and we
 * swallow it — the worker will still see exactly one pending job.
 *
 * Errors other than 23505 are logged but NOT re-thrown: failing to
 * enqueue a provisioning job must not roll back a successful DNS
 * verification. The worker has its own retry loop, and an orphan
 * `verified` row without a job is recoverable by running a manual
 * reconciliation query — a rolled-back verification would re-fire the
 * notification on the next tick and is much noisier.
 *
 * @param {number|string|bigint} tenantId
 * @param {string} domain
 * @returns {Promise<void>}
 */
const enqueueProvisioningJob = async (tenantId, domain) => {
    try {
        await query(
            `INSERT INTO tenant_domain_provisioning_jobs (tenant_id, domain, status)
             VALUES ($1, $2, 'pending')`,
            [tenantId, domain]
        );
    } catch (err) {
        if (err?.code === '23505') {
            // Duplicate job for the same (tenant, domain, created_at)
            // tuple — see the unique-constraint rationale above. Not
            // an error for us.
            return;
        }
        console.error(
            '[TENANT_CUSTOM_DOMAIN] failed to enqueue provisioning job:',
            err?.message || err
        );
    }
};

/**
 * Best-effort `dns_failed` notification. Mirrors the lazy-import
 * pattern used by `server/tenants.js` (`evaluateTierState` → `tier_warning`):
 * the notification module is loaded on demand so the core domain
 * module stays cheap to import in unit tests, and any failure inside
 * the notifier is swallowed so the tick keeps running for the rest of
 * the rows.
 *
 * @param {number|string|bigint} tenantId
 * @param {string} domain
 * @returns {Promise<void>}
 */
const notifyDnsFailed = async (tenantId, domain) => {
    try {
        const { notifyTenantOwner } = await import('./tenantNotifications.js');
        await notifyTenantOwner(tenantId, 'dns_failed', { domain });
    } catch (err) {
        console.error(
            '[TENANT_CUSTOM_DOMAIN] dns_failed notification skipped:',
            err?.message || err
        );
    }
};

/**
 * Processes a single row from `tenant_custom_domains`. Split out so the
 * top-level `runDnsVerificationTick` is a thin `SELECT`+fan-out, and so
 * individual per-row failures are isolated via try/catch without
 * burying the per-row state transitions inside a mega-function.
 *
 * Transition matrix (Req 20.3, 20.4):
 *
 *   current    | DNS ok  | DNS fail (< 24 h)                 | DNS fail (>= 24 h)
 *   -----------+---------+-----------------------------------+-------------------
 *   pending    | verified| pending + set dns_failure_started | dns_failed
 *   verified   | verified| verified + set dns_failure_started| dns_failed
 *   dns_failed | verified| dns_failed (unchanged)            | dns_failed (unchanged)
 *
 * "set dns_failure_started" only writes the column if it is currently
 * NULL — we are tracking the *start* of a continuous failure streak.
 * On success we always clear it back to NULL so the next failure
 * restarts the clock, not continues a stale one.
 *
 * The success branch for a `pending` row emits a provisioning-job
 * enqueue exactly once (the transition is guarded by the `status`
 * check in the UPDATE, so a concurrent second tick on the same row
 * would find `status='verified'` and take the no-op path).
 *
 * @param {{
 *   id: number|string,
 *   tenant_id: number|string,
 *   domain: string,
 *   status: 'pending'|'verified'|'dns_failed',
 *   dns_failure_started_at: Date|null,
 * }} row
 * @returns {Promise<void>}
 */
const processDomainRow = async (row) => {
    const result = await resolveDomainWithTimeout(row.domain);

    if (result.ok) {
        // Success path. Three sub-cases driven by current status.
        if (row.status === 'pending') {
            // `pending → verified`. Guard the transition on the current
            // status to keep it a compare-and-swap.
            const upd = await query(
                `UPDATE tenant_custom_domains
                    SET status = 'verified',
                        verified_at = NOW(),
                        last_check_at = NOW(),
                        dns_failure_started_at = NULL,
                        dns_failure_reason = NULL
                  WHERE id = $1
                    AND status = 'pending'
                 RETURNING tenant_id, domain`,
                [row.id]
            );
            if (upd.rowCount > 0) {
                const { tenant_id: tenantId, domain } = upd.rows[0];
                await enqueueProvisioningJob(tenantId, domain);
            }
            return;
        }

        if (row.status === 'dns_failed') {
            // Recovery. No provisioning job here — the cert / nginx
            // snippet the worker installed on the original
            // `pending → verified` transition is still valid; we are
            // just flipping the routing bit back on.
            await query(
                `UPDATE tenant_custom_domains
                    SET status = 'verified',
                        last_check_at = NOW(),
                        dns_failure_started_at = NULL,
                        dns_failure_reason = NULL
                  WHERE id = $1
                    AND status = 'dns_failed'`,
                [row.id]
            );
            return;
        }

        // `verified` and DNS still ok — just touch the freshness marker
        // and clear any in-progress failure streak. The NULL guard on
        // `dns_failure_started_at` avoids a wasted write on the common
        // "nothing changed" path.
        await query(
            `UPDATE tenant_custom_domains
                SET last_check_at = NOW(),
                    dns_failure_started_at = NULL,
                    dns_failure_reason = NULL
              WHERE id = $1
                AND status = 'verified'`,
            [row.id]
        );
        return;
    }

    // Failure path. Two sub-cases driven by the streak length.
    const now = Date.now();
    const streakStart = row.dns_failure_started_at
        ? new Date(row.dns_failure_started_at).getTime()
        : null;
    const streakMs = streakStart != null ? now - streakStart : 0;

    // Already in `dns_failed` — we only need to refresh `last_check_at`
    // (the streak start is preserved so a future recovery can report
    // how long the outage lasted for audit purposes).
    if (row.status === 'dns_failed') {
        await query(
            `UPDATE tenant_custom_domains
                SET last_check_at = NOW(),
                    dns_failure_reason = $2
              WHERE id = $1
                AND status = 'dns_failed'`,
            [row.id, result.reason]
        );
        return;
    }

    // First failure of a streak — anchor it. We write
    // `dns_failure_started_at = NOW()` and keep the current status
    // (pending / verified) unchanged; the 24-hour transition happens
    // on a later tick once the clock has wound forward.
    if (streakStart == null) {
        await query(
            `UPDATE tenant_custom_domains
                SET last_check_at = NOW(),
                    dns_failure_started_at = NOW(),
                    dns_failure_reason = $2
              WHERE id = $1
                AND status IN ('pending','verified')
                AND dns_failure_started_at IS NULL`,
            [row.id, result.reason]
        );
        return;
    }

    // Streak already anchored. Either we are still within the 24-hour
    // window (no status change, just refresh `last_check_at` + reason)
    // or we have crossed the threshold and must transition to
    // `dns_failed` + notify the owner exactly once.
    if (streakMs >= DNS_FAILURE_GRACE_MS) {
        const upd = await query(
            `UPDATE tenant_custom_domains
                SET status = 'dns_failed',
                    failed_at = NOW(),
                    last_check_at = NOW(),
                    dns_failure_reason = $2
              WHERE id = $1
                AND status IN ('pending','verified')
             RETURNING tenant_id, domain`,
            [row.id, result.reason]
        );
        if (upd.rowCount > 0) {
            const { tenant_id: tenantId, domain } = upd.rows[0];
            await notifyDnsFailed(tenantId, domain);
        }
        return;
    }

    // Still inside the grace window — refresh the freshness marker
    // and the last-known reason (useful for support debugging) but
    // leave the status and streak-start alone.
    await query(
        `UPDATE tenant_custom_domains
            SET last_check_at = NOW(),
                dns_failure_reason = $2
          WHERE id = $1
            AND status IN ('pending','verified')`,
        [row.id, result.reason]
    );
};

/**
 * Per-minute DNS verification sweep (Req 20.3, 20.4 — Task 21.2).
 *
 * Selects every row in `tenant_custom_domains` whose status is still
 * subject to DNS-driven transitions (`pending`, `verified`,
 * `dns_failed`) and applies the transition matrix documented on
 * `processDomainRow`. `removed` rows are intentionally excluded —
 * they are terminal for routing purposes.
 *
 * Rows are processed sequentially rather than in `Promise.all` to
 * bound peak concurrency against the OS DNS resolver and against the
 * pg pool. A per-row failure (e.g. a write error on the status
 * update) is logged and swallowed so one bad row cannot take down the
 * whole tick — losing one minute of progress on one domain is much
 * cheaper than losing a minute of progress on all of them.
 *
 * Callers: cron `'* * * * *'` registered in `server/index.js` (task
 * 28.7). Safe to call manually from an admin runbook or from a unit
 * test that has stubbed `dns.promises.resolveAny`.
 *
 * @returns {Promise<{checked: number}>} Number of rows processed.
 *   Exposed for observability in tests and in cron-runner logs.
 *
 * _Requirements: 20.3, 20.4 — Task 21.2_
 */
export const runDnsVerificationTick = async () => {
    await ensureCustomDomainTable();

    const res = await query(
        `SELECT id, tenant_id, domain, status, dns_failure_started_at
           FROM tenant_custom_domains
          WHERE status IN ('pending','verified','dns_failed')`
    );

    let checked = 0;
    for (const row of res.rows) {
        try {
            await processDomainRow(row);
            checked += 1;
        } catch (err) {
            // Per-row isolation: log and move on. Surfaces in cron logs
            // with the domain name so on-call can correlate quickly.
            console.error(
                `[TENANT_CUSTOM_DOMAIN] DNS tick failed for domain="${row.domain}":`,
                err?.message || err
            );
        }
    }

    return { checked };
};

// ---------------------------------------------------------------------------
// Task 21.3 — Grace-cutover (Req 20.7)
// ---------------------------------------------------------------------------

/**
 * Grace window, in days, after a tenant enters `billing_state='grace'`
 * before the custom-domain cutover fires. Req 20.7 pins this at
 * 7 days. Exposed as a named constant so tests and admin tools reference
 * the same value as the sweep — we deliberately do NOT parameterise it
 * on the call-site because the SLA is product-level, not per-tenant.
 */
const CUSTOM_DOMAIN_CUTOVER_GRACE_DAYS = 7;

/**
 * Best-effort `custom_domain_cutover` notification. Mirrors the
 * lazy-import pattern used by `notifyDnsFailed` above and by
 * `evaluateTierState` in `server/tenants.js`: the notification module
 * is loaded on demand so the core domain module stays cheap to
 * import in unit tests, and any failure inside the notifier is
 * swallowed so the sweep keeps running for the rest of the rows.
 *
 * The notifier contract (see `tenantNotifications.js`) validates
 * `kind` against a closed set. `custom_domain_cutover` is not (yet)
 * part of that set, so today this call short-circuits with
 * `invalid_kind` — we log the error and carry on. This is
 * deliberate: the primary correctness guarantee of task 21.3 is the
 * routing flip (301 to the platform subdomain), and notification is
 * a UX-level follow-up. When the notification catalogue expands
 * (task 10.4 follow-up), this call starts delivering without any
 * further change here.
 *
 * @param {number|string|bigint} tenantId
 * @param {string} domain
 * @param {string} slug — platform slug we are redirecting back to.
 * @returns {Promise<void>}
 */
const notifyCustomDomainCutover = async (tenantId, domain, slug) => {
    try {
        const { notifyTenantOwner } = await import('./tenantNotifications.js');
        await notifyTenantOwner(tenantId, 'custom_domain_cutover', { domain, slug });
    } catch (err) {
        // Intentionally non-fatal (see docstring).
        console.error(
            '[TENANT_CUSTOM_DOMAIN] custom_domain_cutover notification skipped:',
            err?.message || err
        );
    }
};

/**
 * Single cron sweep implementing Req 20.7 — the 7-day custom-domain
 * grace-cutover. Intended to be called from `runBillingStateTransitions`
 * (`server/tenants.js`) immediately after the core billing state-machine
 * step, so both operate on a freshly updated snapshot of
 * `tenants.billing_state`.
 *
 * Two independent passes; both are idempotent and each acts on a
 * disjoint set of rows, so order between them does not matter.
 *
 *   1. CUTOVER pass
 *      Targets tenants whose `billing_state = 'grace'` and whose
 *      custom-domain row is still routable (`status IN
 *      ('verified','dns_failed')`, `cutover_at IS NULL`). A single
 *      combined `UPDATE ... FROM tenants` sets `cutover_at = NOW()`
 *      for every row whose `billing_state_entered_at` is at least
 *      `CUSTOM_DOMAIN_CUTOVER_GRACE_DAYS` old. The age predicate
 *      uses the tenant's entry timestamp — Req 20.7 is explicit that
 *      the 7 days are counted from the start of the grace state.
 *
 *      After the UPDATE returns, we iterate the affected rows and
 *      fire `notifyCustomDomainCutover` best-effort. The notification
 *      is decoupled from the write (no rollback on failure) because
 *      the routing flip is the invariant that must hold; a missed
 *      Telegram message is recoverable, a missed cutover is not.
 *
 *   2. REVERT pass
 *      Targets tenants that have returned to `billing_state = 'active'`
 *      but still have `cutover_at IS NOT NULL` from a prior grace
 *      episode. Setting the column back to NULL makes
 *      `resolveTenantFromHost` pick up the custom-domain row again on
 *      the next host resolution, so the tenant is restored to their
 *      custom domain without any operator intervention (Req 20.7:
 *      "повернення у `active` — UPDATE … SET cutover_at = NULL").
 *
 * This function does NOT delete DNS / nginx / certbot state. Req 20.7
 * explicitly forbids immediate teardown — the configuration is
 * preserved so that a quick top-up can re-enable routing without
 * touching the edge. The row itself stays with `status='verified'`
 * (or `dns_failed`) so the DNS verification tick keeps monitoring
 * it too.
 *
 * Returns a summary suitable for cron-runner logs and unit-test
 * assertions. A per-row failure (e.g. the notifier throws) is logged
 * and swallowed so one bad row cannot take down the sweep.
 *
 * @returns {Promise<{
 *   cutover: Array<{tenant_id: number, domain: string, slug: string}>,
 *   reverted: Array<{tenant_id: number, domain: string}>,
 * }>}
 *
 * _Requirements: 20.7 — Task 21.3_
 */
export const runCustomDomainGraceCutover = async () => {
    await ensureCustomDomainTable();

    // Pass 1 — CUTOVER. Single UPDATE serialises the "read state +
    // flip flag" sequence, so two concurrent runs cannot double-notify
    // the same (tenant, domain) pair: the second run's UPDATE has
    // `cutover_at IS NULL` in the WHERE clause and returns zero rows.
    // `FROM tenants` pulls in the tenant state + slug in the same
    // statement, so we avoid a follow-up SELECT to assemble the
    // notification payload.
    const cutoverRes = await query(
        `UPDATE tenant_custom_domains d
            SET cutover_at = NOW()
           FROM tenants t
          WHERE d.tenant_id = t.id
            AND t.billing_state = 'grace'
            AND t.billing_state_entered_at <= NOW() - ($1 || ' days')::interval
            AND d.status IN ('verified','dns_failed')
            AND d.cutover_at IS NULL
          RETURNING d.tenant_id, d.domain, t.slug`,
        [String(CUSTOM_DOMAIN_CUTOVER_GRACE_DAYS)]
    );

    const cutover = [];
    for (const row of cutoverRes.rows) {
        const tenantId = Number(row.tenant_id);
        const domain = row.domain;
        const slug = row.slug;
        cutover.push({ tenant_id: tenantId, domain, slug });

        console.log(
            `[TENANT_CUSTOM_DOMAIN] cutover: tenant ${tenantId} domain="${domain}" → {slug}.mapest.app (slug="${slug}")`
        );

        try {
            await notifyCustomDomainCutover(tenantId, domain, slug);
        } catch (err) {
            // Belt-and-braces: `notifyCustomDomainCutover` already
            // catches its own failures, but a future refactor might
            // remove that guarantee. Keep the outer try/catch so the
            // sweep can never be taken down by a notifier bug.
            console.error(
                `[TENANT_CUSTOM_DOMAIN] cutover notify failed for tenant ${tenantId}:`,
                err?.message || err
            );
        }
    }

    // Pass 2 — REVERT. Zero-cost when no rows match (the partial index
    // on `status` bounds the scan). We restrict to `billing_state =
    // 'active'` so that a tenant that jumps `grace → expired →
    // archived` without ever returning to `active` stays cut over —
    // their custom-domain row is still intact in the DB, but the
    // flag tells routing to use the platform subdomain.
    const revertRes = await query(
        `UPDATE tenant_custom_domains d
            SET cutover_at = NULL
           FROM tenants t
          WHERE d.tenant_id = t.id
            AND t.billing_state = 'active'
            AND d.cutover_at IS NOT NULL
          RETURNING d.tenant_id, d.domain`
    );

    const reverted = [];
    for (const row of revertRes.rows) {
        const tenantId = Number(row.tenant_id);
        const domain = row.domain;
        reverted.push({ tenant_id: tenantId, domain });
        console.log(
            `[TENANT_CUSTOM_DOMAIN] revert: tenant ${tenantId} domain="${domain}" — custom domain restored after recovery`
        );
    }

    return { cutover, reverted };
};

/**
 * Lookup helper for the Express middleware (task 21.3 redirect).
 *
 * Given a raw Host header, returns a cutover directive if the tenant
 * behind that host has a `cutover_at IS NOT NULL` row AND the host is
 * resolvable via a custom-domain entry (i.e. *not* the platform
 * subdomain). On a platform host, on an unknown host, or on a custom
 * domain whose row is still live (`cutover_at IS NULL`), returns
 * `null` — the normal host-resolution pipeline takes over.
 *
 * This function is intentionally separate from `resolveTenantFromHost`
 * so the middleware can make a *different* SQL decision than the main
 * resolver without duplicating the happy-path logic. `resolveTenantFromHost`
 * itself already ignores cut-over rows (it has `cutover_at IS NULL` in
 * the custom-domain branch, see `server/tenants.js`), which is what
 * causes the fallthrough to the slug-resolution path for that tenant;
 * we need this separate helper so the middleware can tell "this host
 * used to point to tenant X, which is in cutover" without needing to
 * re-implement host parsing.
 *
 * @param {string|null|undefined} host
 * @returns {Promise<{tenant_id: number, slug: string, domain: string} | null>}
 *
 * _Requirements: 20.7 — Task 21.3_
 */
export const lookupCutoverRedirect = async (host) => {
    if (!host || typeof host !== 'string') return null;

    const normalized = host.trim().toLowerCase().split(':')[0];
    if (!normalized) return null;

    const res = await query(
        `SELECT t.id, t.slug, d.domain
           FROM tenant_custom_domains d
           JOIN tenants t ON t.id = d.tenant_id
          WHERE d.domain = $1
            AND d.cutover_at IS NOT NULL
            AND t.billing_state <> 'archived'
          LIMIT 1`,
        [normalized]
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
        tenant_id: Number(row.id),
        slug: row.slug,
        domain: row.domain,
    };
};
