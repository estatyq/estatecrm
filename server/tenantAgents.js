import crypto from 'crypto';
import { query, pool } from './db.js';
import { REALTOR_PLAN_DEFAULT_LIMITS } from './plansDb.js';

/**
 * Tenant agents module.
 *
 * Schema bootstrap (task 1.6) — `ensureAgentsTables()` creates three
 * multi-tenant auth support tables used by the White_Label_System:
 *
 *   - tenant_memberships         — active role assignments per tenant
 *   - tenant_invites             — pending/accepted/expired/revoked invites
 *   - tenant_session_revocations — blacklist for immediate session
 *                                  invalidation (checked by tenantAuth)
 *
 * Business logic (task 17.1+) — `invite()` creates a pending invite
 * after enforcing `max_agents`; `acceptInvite`/`removeAgent`/`listAgents`
 * land in subsequent subtasks.
 *
 * Requirements: 1.2, 2.1, 2.2, 2.5, 2.6
 */

let tablesReady = false;

export const ensureAgentsTables = async () => {
    if (tablesReady) return;

    // ---- tenant_memberships -------------------------------------------------
    // Active role assignments of a Telegram user within a specific tenant.
    // Surrogate `id` lets history rows stay around after `revoked_at` is set.
    // A partial unique index enforces "at most one active membership per
    // (tenant, user)" without blocking historical revoked rows.
    await query(`
        CREATE TABLE IF NOT EXISTS tenant_memberships (
            id BIGSERIAL PRIMARY KEY,
            tenant_id BIGINT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            tg_user_id BIGINT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('realtor_owner','realtor_agent')),
            invited_by BIGINT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            revoked_at TIMESTAMPTZ
        );
    `);
    await query(`
        CREATE UNIQUE INDEX IF NOT EXISTS tenant_memberships_active_uidx
            ON tenant_memberships(tenant_id, tg_user_id)
            WHERE revoked_at IS NULL;
    `);
    await query(`
        CREATE INDEX IF NOT EXISTS tenant_memberships_user_active_idx
            ON tenant_memberships(tg_user_id)
            WHERE revoked_at IS NULL;
    `);
    await query(`
        CREATE INDEX IF NOT EXISTS tenant_memberships_tenant_active_idx
            ON tenant_memberships(tenant_id)
            WHERE revoked_at IS NULL;
    `);

    // ---- tenant_invites -----------------------------------------------------
    // Outgoing invitations from Realtor_Owner to future Realtor_Agent.
    // Only `realtor_agent` can be invited (owners are created via Monobank
    // purchase flow). `token` is a UNIQUE server-generated secret carried in
    // the Telegram bot deep link.
    await query(`
        CREATE TABLE IF NOT EXISTS tenant_invites (
            id BIGSERIAL PRIMARY KEY,
            tenant_id BIGINT REFERENCES tenants(id) ON DELETE CASCADE,
            telegram_username TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('realtor_agent')),
            token TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','accepted','expired','revoked')),
            invited_by BIGINT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            expires_at TIMESTAMPTZ NOT NULL,
            accepted_at TIMESTAMPTZ,
            accepted_tg_user_id BIGINT
        );
    `);
    await query(`
        CREATE INDEX IF NOT EXISTS tenant_invites_tenant_status_idx
            ON tenant_invites(tenant_id, status);
    `);

    // ---- tenant_session_revocations ----------------------------------------
    // Blacklist consulted on every Tenant_Site request so that removing an
    // agent invalidates their `tenant_session` cookie within 60 seconds
    // (Req 2.5, 4.10) without waiting for JWT expiration.
    await query(`
        CREATE TABLE IF NOT EXISTS tenant_session_revocations (
            id BIGSERIAL PRIMARY KEY,
            tenant_id BIGINT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            tg_user_id BIGINT NOT NULL,
            revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            reason TEXT
        );
    `);
    await query(`
        CREATE INDEX IF NOT EXISTS tenant_session_revocations_lookup_idx
            ON tenant_session_revocations(tenant_id, tg_user_id);
    `);

    tablesReady = true;
};

const normalizeTenantId = (tenantId) => {
    const n = Number(tenantId);
    if (!Number.isInteger(n) || n <= 0) throw new Error('invalid_tenant_id');
    return n;
};

const normalizeTgUserId = (tgUserId) => {
    const n = Number(tgUserId);
    if (!Number.isInteger(n) || n <= 0) throw new Error('invalid_tg_user_id');
    return n;
};

const normalizeTelegramUsername = (value) => {
    const username = String(value || '').trim().replace(/^@+/, '').toLowerCase();
    if (!/^[a-z0-9_]{5,32}$/i.test(username)) throw new Error('invalid_telegram_username');
    return username;
};

const serializeAgent = (row) => ({
    tg_user_id: Number(row.tg_user_id),
    role: row.role,
    username: row.username || null,
    first_name: row.first_name || null,
    last_name: row.last_name || null,
    invited_by: row.invited_by === null ? null : Number(row.invited_by),
    created_at: row.created_at,
});

const serializeInvite = (row) => ({
    id: Number(row.id),
    tenant_id: Number(row.tenant_id),
    telegram_username: row.telegram_username,
    role: row.role,
    token: row.token,
    status: row.status,
    invited_by: row.invited_by === null ? null : Number(row.invited_by),
    created_at: row.created_at,
    expires_at: row.expires_at,
    accepted_at: row.accepted_at || null,
    accepted_tg_user_id: row.accepted_tg_user_id === null ? null : Number(row.accepted_tg_user_id),
});

/**
 * Create a pending `realtor_agent` invitation for a Telegram user in
 * the given tenant, then (best-effort) DM the invitee via the Mapest
 * Telegram bot with a deep link that auto-accepts the invite.
 *
 * Returns the persisted invite row augmented with:
 *   - `telegram_notified` : `true` if the Mapest bot successfully sent
 *     a direct message to the invitee. `false` when: the invitee has
 *     never interacted with the Mapest bot (unknown in `tg_users`),
 *     the bot token / username are not configured, or the Telegram
 *     API rejected the send.
 *   - `share_url` : the `https://t.me/<bot>?start=invite_<token>` deep
 *     link — always populated when `TG_BOT_USERNAME` is configured,
 *     even if the DM itself could not be delivered. The owner can
 *     forward this link manually to the invitee.
 *
 * Telegram notification failures NEVER roll back the invite row —
 * the invite is durably persisted before the DM attempt, and the
 * owner gets a `share_url` fallback either way. Req 2.1 only requires
 * the invite record to exist and the invitee to be reachable through
 * the Mapest bot; the bot DM is a convenience on top.
 *
 * _Requirements: 2.1, 2.6 — tasks 17.1 + 17.3_
 */
export const invite = async (tenantId, telegramUsername, invitedBy) => {
    await ensureAgentsTables();
    const tid = normalizeTenantId(tenantId);
    const username = normalizeTelegramUsername(telegramUsername);
    const actor = invitedBy == null ? null : normalizeTgUserId(invitedBy);
    const token = crypto.randomBytes(32).toString('hex');
    let displayName = null;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const tenantRes = await client.query(
            `SELECT max_agents, display_name FROM tenants WHERE id = $1 FOR UPDATE`,
            [tid],
        );
        if (tenantRes.rows.length === 0) throw new Error('tenant_not_found');
        const maxAgents = Number(tenantRes.rows[0].max_agents || REALTOR_PLAN_DEFAULT_LIMITS.max_agents || 5);
        displayName = tenantRes.rows[0].display_name || null;
        const usage = await client.query(
            `SELECT
                (SELECT COUNT(*)::int FROM tenant_memberships
                  WHERE tenant_id = $1 AND role = 'realtor_agent' AND revoked_at IS NULL) AS active_agents,
                (SELECT COUNT(*)::int FROM tenant_invites
                  WHERE tenant_id = $1 AND role = 'realtor_agent' AND status = 'pending' AND expires_at > NOW()) AS pending_invites`,
            [tid],
        );
        const current = Number(usage.rows[0]?.active_agents || 0) + Number(usage.rows[0]?.pending_invites || 0);
        if (current >= maxAgents) throw new Error('agent_limit_reached');
        const inserted = await client.query(
            `INSERT INTO tenant_invites
                (tenant_id, telegram_username, role, token, status, invited_by, expires_at)
             VALUES ($1, $2, 'realtor_agent', $3, 'pending', $4, NOW() + INTERVAL '7 days')
             RETURNING *`,
            [tid, username, token, actor],
        );
        await client.query('COMMIT');
        const inviteRow = serializeInvite(inserted.rows[0]);

        // After the invite row is durably committed we notify the invitee
        // through the Mapest Telegram bot (best-effort). Failure of the
        // Telegram API NEVER rolls back the invite — the owner can still
        // share the deep link manually (share_url in the response).
        //
        // We use dynamic import to avoid a static circular ESM dependency
        // with `telegramBot.js` (which imports `acceptInvite` from this
        // module for the `/start invite_<token>` deep-link handler).
        //
        // _Requirements: 2.1 — task 17.3_
        let telegramNotified = false;
        let shareUrl = null;
        let notifyReason;
        try {
            const { sendTenantAgentInviteNotification } = await import('./telegramBot.js');
            const delivery = await sendTenantAgentInviteNotification({
                telegramUsername: username,
                token,
                tenantDisplayName: displayName,
            });
            telegramNotified = delivery?.sent === true;
            shareUrl = delivery?.deep_link || null;
            if (!telegramNotified && delivery?.reason) {
                notifyReason = delivery.reason;
            }
        } catch (notifyErr) {
            // Don't bubble notification errors — log silently.
            // eslint-disable-next-line no-console
            console.warn('[TENANT_INVITE] notification failed:', notifyErr?.message || notifyErr);
            notifyReason = 'send_failed';
        }

        const result = {
            ...inviteRow,
            telegram_notified: telegramNotified,
            share_url: shareUrl,
        };
        if (!telegramNotified && notifyReason) {
            result.reason = notifyReason;
        }
        return result;
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { }
        throw err;
    } finally {
        client.release();
    }
};

export const acceptInvite = async (token, tgUserId) => {
    await ensureAgentsTables();
    const cleanToken = String(token || '').trim();
    if (!cleanToken) throw new Error('invalid_invite_token');
    const userId = normalizeTgUserId(tgUserId);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const inviteRes = await client.query(
            `SELECT * FROM tenant_invites
              WHERE token = $1
              FOR UPDATE`,
            [cleanToken],
        );
        if (inviteRes.rows.length === 0) throw new Error('invite_not_found');
        const inv = inviteRes.rows[0];
        if (inv.status !== 'pending') throw new Error('invite_not_pending');
        if (new Date(inv.expires_at).getTime() <= Date.now()) {
            await client.query(
                `UPDATE tenant_invites SET status = 'expired' WHERE id = $1`,
                [inv.id],
            );
            await client.query('COMMIT');
            throw new Error('invite_expired');
        }
        await client.query(
            `INSERT INTO tenant_memberships (tenant_id, tg_user_id, role, invited_by)
             VALUES ($1, $2, 'realtor_agent', $3)
             ON CONFLICT (tenant_id, tg_user_id) WHERE revoked_at IS NULL
             DO NOTHING`,
            [inv.tenant_id, userId, inv.invited_by],
        );
        const updated = await client.query(
            `UPDATE tenant_invites
                SET status = 'accepted',
                    accepted_at = NOW(),
                    accepted_tg_user_id = $2
              WHERE id = $1
          RETURNING *`,
            [inv.id, userId],
        );
        await client.query(
            `UPDATE tg_users
                SET roles = ARRAY(
                    SELECT DISTINCT x
                      FROM unnest(COALESCE(roles, ARRAY[]::TEXT[]) || ARRAY['realtor_agent']::TEXT[]) AS x
                )
              WHERE chat_id = $1`,
            [userId],
        );
        await client.query('COMMIT');
        return serializeInvite(updated.rows[0]);
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { }
        throw err;
    } finally {
        client.release();
    }
};

export const removeAgent = async (tenantId, tgUserId, removedBy = null) => {
    await ensureAgentsTables();
    const tid = normalizeTenantId(tenantId);
    const userId = normalizeTgUserId(tgUserId);
    const actor = removedBy == null ? null : normalizeTgUserId(removedBy);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const removed = await client.query(
            `UPDATE tenant_memberships
                SET revoked_at = NOW()
              WHERE tenant_id = $1
                AND tg_user_id = $2
                AND role = 'realtor_agent'
                AND revoked_at IS NULL
          RETURNING *`,
            [tid, userId],
        );
        if (removed.rows.length === 0) throw new Error('agent_not_found');
        await client.query(
            `INSERT INTO tenant_session_revocations (tenant_id, tg_user_id, reason)
             VALUES ($1, $2, $3)`,
            [tid, userId, actor ? `removed_by:${actor}` : 'removed_by_owner'],
        );
        await client.query('COMMIT');
        return { removed: true, tg_user_id: userId };
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { }
        throw err;
    } finally {
        client.release();
    }
};

export const listAgents = async (tenantId) => {
    await ensureAgentsTables();
    const tid = normalizeTenantId(tenantId);
    const res = await query(
        `SELECT m.tg_user_id, m.role, m.invited_by, m.created_at,
                u.username, u.first_name, u.last_name
           FROM tenant_memberships m
           LEFT JOIN tg_users u ON u.chat_id = m.tg_user_id
          WHERE m.tenant_id = $1
            AND m.role = 'realtor_agent'
            AND m.revoked_at IS NULL
          ORDER BY m.created_at DESC`,
        [tid],
    );
    return res.rows.map(serializeAgent);
};
