import express from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { resolveTenantMiddleware, ensureTenantsTables } from './tenants.js';
import { ensureCrmTables } from './crm.js';
import { ensureCrmContactRequestsTable } from './tenantSiteRoutes.js';
import { ensureBalanceTables } from './tenantBalance.js';
import { ensureAgentsTables } from './tenantAgents.js';
import { ensureTenantOptionsTables } from './tenantOptions.js';
import { ensureBotTable } from './tenantBot.js';
import { ensureBrandingTables } from './tenantBranding.js';
import { ensureCustomDomainTable } from './tenantCustomDomain.js';
import { ensureAnalyticsTables } from './tenantAnalytics.js';
import { ensureTenantNotificationsSchema } from './tenantNotifications.js';
import { ensurePlatformSettingsTable } from './tenantPlatformSettings.js';
import { handleTelegramAuth } from './auth.js';
import { tenantRouter, adminTenantsRouter, tenantInvitesRouter } from './tenantRoutes.js';
import { tenantSiteRouter } from './tenantSiteRoutes.js';
import { requireCrmAccess } from './crmAccess.js';
import {
  listClients, getClient, createClient, updateClient, deleteClient,
  listProperties, getCrmProperty, createCrmProperty, updateCrmProperty, deleteCrmProperty,
  listDeals, createDeal, updateDeal, deleteDeal,
  listNotes, createNote, deleteNote,
} from './crm.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.CRM_PORT || process.env.PORT || 3002);
const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';

const app = express();

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '12mb' }));
app.use(express.urlencoded({ extended: true }));

// ---- Tenant resolution by Host header -------------------------------
app.use(resolveTenantMiddleware);

// ---- Auth -----------------------------------------------------------
app.post('/api/auth/telegram', handleTelegramAuth);

// ---- Tenant owner API (settings, branding, bot, agents, balance) ----
app.use('/api/tenant', tenantRouter);

// ---- Tenant invites (public, token-based) ---------------------------
app.use('/api/invites', tenantInvitesRouter);

// ---- Public tenant site API (catalog, lead routing) -----------------
app.use('/site/api', tenantSiteRouter);

// ---- CRM CRUD (tenant-scoped via requireCrmAccess) ------------------
// Note: crm.js signature is (options, tenantId) for list/get and (input, ctx, tenantId) for create.
// We adapt by reading req.tenantAuth.tenantId from crmAccess middleware.

// Clients
app.get('/api/tenant/crm/clients', requireCrmAccess, async (req, res, next) => {
  try { res.json(await listClients(req.query, req.tenantAuth.tenantId)); }
  catch (e) { next(e); }
});
app.get('/api/tenant/crm/clients/:id', requireCrmAccess, async (req, res, next) => {
  try {
    const r = await getClient(Number(req.params.id), req.tenantAuth.tenantId);
    if (!r) return res.status(404).json({ error: 'not_found' });
    res.json(r);
  } catch (e) { next(e); }
});
app.post('/api/tenant/crm/clients', requireCrmAccess, async (req, res, next) => {
  try {
    const r = await createClient(req.body, { createdBy: req.tenantAuth.actorId }, req.tenantAuth.tenantId);
    res.status(201).json(r);
  } catch (e) { next(e); }
});
app.patch('/api/tenant/crm/clients/:id', requireCrmAccess, async (req, res, next) => {
  try { res.json(await updateClient(Number(req.params.id), req.body, req.tenantAuth.tenantId)); }
  catch (e) { next(e); }
});
app.delete('/api/tenant/crm/clients/:id', requireCrmAccess, async (req, res, next) => {
  try { await deleteClient(Number(req.params.id), req.tenantAuth.tenantId); res.status(204).end(); }
  catch (e) { next(e); }
});

// Properties
app.get('/api/tenant/crm/properties', requireCrmAccess, async (req, res, next) => {
  try { res.json(await listProperties(req.query, req.tenantAuth.tenantId)); }
  catch (e) { next(e); }
});
app.get('/api/tenant/crm/properties/:id', requireCrmAccess, async (req, res, next) => {
  try {
    const r = await getCrmProperty(Number(req.params.id), req.tenantAuth.tenantId);
    if (!r) return res.status(404).json({ error: 'not_found' });
    res.json(r);
  } catch (e) { next(e); }
});
app.post('/api/tenant/crm/properties', requireCrmAccess, async (req, res, next) => {
  try {
    const r = await createCrmProperty(req.body, { createdBy: req.tenantAuth.actorId }, req.tenantAuth.tenantId);
    res.status(201).json(r);
  } catch (e) { next(e); }
});
app.patch('/api/tenant/crm/properties/:id', requireCrmAccess, async (req, res, next) => {
  try { res.json(await updateCrmProperty(Number(req.params.id), req.body, req.tenantAuth.tenantId)); }
  catch (e) { next(e); }
});
app.delete('/api/tenant/crm/properties/:id', requireCrmAccess, async (req, res, next) => {
  try { await deleteCrmProperty(Number(req.params.id), req.tenantAuth.tenantId); res.status(204).end(); }
  catch (e) { next(e); }
});

// Deals
app.get('/api/tenant/crm/deals', requireCrmAccess, async (req, res, next) => {
  try { res.json(await listDeals(req.query, req.tenantAuth.tenantId)); }
  catch (e) { next(e); }
});
app.post('/api/tenant/crm/deals', requireCrmAccess, async (req, res, next) => {
  try { res.status(201).json(await createDeal(req.body, req.tenantAuth.tenantId)); }
  catch (e) { next(e); }
});
app.patch('/api/tenant/crm/deals/:id', requireCrmAccess, async (req, res, next) => {
  try { res.json(await updateDeal(Number(req.params.id), req.body, req.tenantAuth.tenantId)); }
  catch (e) { next(e); }
});
app.delete('/api/tenant/crm/deals/:id', requireCrmAccess, async (req, res, next) => {
  try { await deleteDeal(Number(req.params.id), req.tenantAuth.tenantId); res.status(204).end(); }
  catch (e) { next(e); }
});

// Notes
app.get('/api/tenant/crm/notes', requireCrmAccess, async (req, res, next) => {
  try { res.json(await listNotes(req.query, req.tenantAuth.tenantId)); }
  catch (e) { next(e); }
});
app.post('/api/tenant/crm/notes', requireCrmAccess, async (req, res, next) => {
  try {
    const r = await createNote(req.body, { createdBy: req.tenantAuth.actorId }, req.tenantAuth.tenantId);
    res.status(201).json(r);
  } catch (e) { next(e); }
});
app.delete('/api/tenant/crm/notes/:id', requireCrmAccess, async (req, res, next) => {
  try { await deleteNote(Number(req.params.id), req.tenantAuth.tenantId); res.status(204).end(); }
  catch (e) { next(e); }
});

// ---- Platform admin (you as platform owner) -------------------------
app.use('/api/admin/tenants', adminTenantsRouter);

// ---- Static frontend (production) -----------------------------------
const distDir = path.join(__dirname, '..', 'dist');
if (isProd && fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/site') || req.path.startsWith('/uploads')) {
      return next();
    }
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

// ---- Error handler ---------------------------------------------------
app.use((err, req, res, next) => {
  console.error('[crm] error:', err);
  res.status(err.status || 500).json({ error: err.code || 'internal', message: err.message });
});

// ---- Bootstrap DB schema on start -----------------------------------
async function bootstrap() {
  console.log('[crm] bootstrapping schema...');
  await ensureTenantsTables();
  await ensureCrmTables();
  await ensureCrmContactRequestsTable();
  await ensureBalanceTables();
  await ensureAgentsTables();
  await ensureTenantOptionsTables();
  await ensureBotTable();
  await ensureBrandingTables();
  await ensureCustomDomainTable();
  await ensureAnalyticsTables();
  await ensureTenantNotificationsSchema();
  await ensurePlatformSettingsTable();
  console.log('[crm] schema ready');
}

app.listen(PORT, async () => {
  await bootstrap().catch((e) => {
    console.error('[crm] bootstrap failed:', e);
    process.exit(1);
  });
  console.log(`[crm] listening on :${PORT}`);
});
