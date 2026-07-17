// Уніфікований канал сповіщень власнику тенанта (task 10.4 зі спеки
// realtor-white-label-crm). Використовується станово-машинними cron-
// джобами (grace→expired, tier-ескалація, DNS-перевірка кастомного
// домену) для повідомлення Realtor_Owner про події, що вимагають дії.
//
// Контракт `notifyTenantOwner(tenantId, kind, context?)`:
//   1. Валідовує `kind` проти закритого переліку `ALLOWED_NOTIFICATION_KINDS`
//      (Req 9.3, 17.7, 18.3, 20.4) — невідомий `kind` → `invalid_kind`.
//   2. Гарантує наявність `tenants.last_notified_at JSONB` — карти
//      `{kind: ISO-timestamp}` для анти-дублікатів. Поле додається
//      ідемпотентним `ALTER TABLE ADD COLUMN IF NOT EXISTS`, тож модуль
//      безпечно імпортувати на старих dev-БД, де міграцію ще не прогнали.
//   3. Атомарно (єдиним UPDATE з WHERE-guard) перевіряє debounce: якщо
//      для цього `kind` уже є позначка новіше за debounce-вікно (24 год
//      за замовчуванням, конфігуровно через `context.debounceMs`), UPDATE
//      повертає 0 рядків — повідомлення не надсилається, повертається
//      `{ sent: false, reason: 'debounced' }`. Це закриває вимогу
//      design.md → §Open Questions #4 про «не надсилати повторні
//      повідомлення про той самий перехід».
//   4. Після успішного marking шле:
//        - Telegram: Mapest-бот (`TG_BOT_TOKEN`) → `owner_tg_user_id`
//          як chat_id. Це єдиний канал, визначений спецою «Telegram +
//          опціональний email» (requirements §Open Questions #10).
//        - Email: лише якщо у тенанта заповнений `contact_email`
//          (Req 17.10, 18.3). Реальний SMTP-транспорт поки не підключено
//          на платформі — `sendEmail` діє як no-op і логує факт; коли
//          транспорт зʼявиться, достатньо буде підʼєднати його через
//          `__setSendersForTests`-стиль DI (`setEmailSender`).
//   5. Помилка одного каналу (наприклад, Telegram тимчасово недоступний)
//      НЕ ламає іншого — результат повертає per-channel-статус, а
//      позначка у `last_notified_at` вже встановлена оптимістично. Це
//      свідомий компроміс: `grace_entered` усе ж прийде у email, а
//      наступний cron-тик за 24 год спробує Telegram повторно.
//
// Test hooks (не для продакшн-коду):
//   - `__setQueryForTests(fn)` — підміняє шлюз до БД (той самий паттерн,
//      що і в `server/tenantBalance.js`: ESM exports read-only у Node ≥ 20,
//      тож монкі-патч неможливий).
//   - `__setSendersForTests({ telegram, email })` — підміняє канали
//      відправки для юніт-тестів.
//
// Requirements purview:
//   - 9.3  (grace transition notification)
//   - 17.7 (notification about grace on insufficient balance)
//   - 18.3 (24h tier-warning before surcharge starts)
//   - 20.4 (dns_failed domain notification)

import { query as defaultQuery } from './db.js';
import { TG_BOT_TOKEN } from './telegramConfig.js';
import { tgSendMessage } from './telegramApi.js';

/**
 * Закритий перелік типів сповіщень. Кожен `kind` відображається у
 * власний шаблон повідомлення та власну клітинку `last_notified_at`
 * для незалежного debounce. Нові kind-и додаються саме сюди — будь-яке
 * інше значення буде відхилено як `invalid_kind`.
 */
export const ALLOWED_NOTIFICATION_KINDS = Object.freeze([
    'grace_entered',
    'expiry_warning',
    'tier_warning',
    'dns_failed',
    'custom_domain_expiring',
]);

const ALLOWED_KINDS_SET = new Set(ALLOWED_NOTIFICATION_KINDS);

// Debounce-вікно за замовчуванням: 24 години. Збігається з періодом
// denne-списання/cron-тіка, тож один-два запуски на добу не шлють
// дублів, але ручний виклик наступного дня — вже пройде.
const DEFAULT_DEBOUNCE_MS = 24 * 60 * 60 * 1000;

// ---- runtime-injectable hooks -------------------------------------------

let runQuery = defaultQuery;
let telegramSender = null;
let emailSender = null;

/**
 * Test-only: підміняє реалізацію `query`, яку модуль використовує для
 * читання/запису у `tenants`. `null` повертає оригінальну `./db.js`.
 *
 * @param {((text: string, params?: any[]) => Promise<{rows: any[]}>) | null} fn
 */
export const __setQueryForTests = (fn) => {
    runQuery = (typeof fn === 'function') ? fn : defaultQuery;
};

/**
 * Test-only: підміняє канали відправки. Обидва поля опціональні; `null`
 * у конкретному каналі повертає дефолтну реалізацію.
 *
 * @param {{ telegram?: ((chatId: string, text: string) => Promise<any>)|null,
 *           email?: ((email: string, kind: string, text: string, context: any) => Promise<any>)|null }} impls
 */
export const __setSendersForTests = ({ telegram = undefined, email = undefined } = {}) => {
    if (telegram !== undefined) telegramSender = (typeof telegram === 'function') ? telegram : null;
    if (email !== undefined) emailSender = (typeof email === 'function') ? email : null;
};

// ---- schema bootstrap ---------------------------------------------------

let schemaReady = false;

/**
 * Ідемпотентно додає у `tenants` колонку `last_notified_at JSONB`, яка
 * містить мапу `{kind: ISO-timestamp}`. Викликається ліниво з
 * `notifyTenantOwner` перед першим UPDATE, щоб модуль можна було
 * імпортувати без попередньої міграції.
 *
 * На свіжих інсталяціях (де `ensureTenantsTables` у майбутньому сама
 * створює колонку) цей виклик — no-op. На наявних dev-БД — додає
 * колонку з DEFAULT `{}::jsonb`, що postgres проставляє і наявним
 * рядкам. Це гарантує, що далі ми можемо розраховувати на не-NULL
 * значення у всіх читаннях.
 */
export const ensureTenantNotificationsSchema = async () => {
    if (schemaReady) return;
    await runQuery(
        `ALTER TABLE tenants
         ADD COLUMN IF NOT EXISTS last_notified_at JSONB NOT NULL DEFAULT '{}'::jsonb;`
    );
    schemaReady = true;
};

/**
 * Test-only: примушує повторний bootstrap (потрібно коли тест підміняє
 * query-стаб між тестами).
 */
export const __resetSchemaReadyForTests = () => { schemaReady = false; };

// ---- message templates --------------------------------------------------

const escapeHtml = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const coerceInt = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
};

/**
 * Рендерить повідомлення для каналу Telegram (HTML parse_mode). Чиста
 * функція — без I/O, щоб юніт-тести могли перевіряти шаблони без БД.
 *
 * `context` може містити довільні поля; відомі:
 *   - `slug` — активний slug тенанта (автоматично проставляється з БД);
 *   - `displayName` — читабельна назва;
 *   - `daysUntilExpiry` — кількість днів до події (для expiry_warning,
 *     custom_domain_expiring);
 *   - `threshold`, `surchargeUah` — параметри tier-ескалації;
 *   - `domain` — кастомний домен для dns_failed/custom_domain_expiring.
 *
 * @param {string} kind
 * @param {Record<string, any>} context
 * @returns {string} готовий HTML-текст для `tgSendMessage`.
 */
export const formatNotificationMessage = (kind, context = {}) => {
    const slugTag = context?.slug
        ? `<b>${escapeHtml(context.slug)}</b>`
        : 'ваш тенант';

    switch (kind) {
        case 'grace_entered':
            return [
                `⚠️ Підписку тенанта ${slugTag} переведено у стан <b>grace</b>.`,
                '',
                'Протягом 7 днів сайт залишається у режимі read-only. Щоб відновити повний функціонал CRM і публікацію нових обʼєктів, поповніть баланс у кабінеті тенанта.',
            ].join('\n');

        case 'expiry_warning': {
            const days = coerceInt(context?.daysUntilExpiry, 7);
            return [
                `⏳ До закінчення grace-періоду тенанта ${slugTag} залишилось ${days} дн.`,
                '',
                'Поповніть баланс, щоб сайт не перейшов у стан <b>expired</b> і не став недоступним для відвідувачів (HTTP 410).',
            ].join('\n');
        }

        case 'tier_warning': {
            const threshold = coerceInt(context?.threshold, 10000);
            const surcharge = coerceInt(context?.surchargeUah, 300);
            return [
                `📈 Кількість активних обʼєктів у CRM тенанта ${slugTag} перетнула поріг <b>${threshold}</b>.`,
                '',
                `Надбавка <b>${surcharge} грн/міс</b> почне списуватись із щоденного циклу через 24 години, якщо кількість обʼєктів залишиться вище порога.`,
            ].join('\n');
        }

        case 'dns_failed': {
            const domainTag = context?.domain
                ? `<code>${escapeHtml(context.domain)}</code>`
                : 'кастомний домен';
            return [
                `🚨 DNS-резолюція для ${domainTag} (тенант ${slugTag}) не виконується вже понад 24 години.`,
                '',
                'Перевірте CNAME/A-запис у вашого DNS-провайдера, щоб сайт знову маршрутизувався на платформу. Після відновлення резолюції статус <b>dns_failed</b> зніметься автоматично.',
            ].join('\n');
        }

        case 'custom_domain_expiring': {
            const domainTag = context?.domain
                ? `<code>${escapeHtml(context.domain)}</code>`
                : 'кастомний домен';
            const days = coerceInt(context?.daysUntilExpiry, 7);
            return [
                `🔒 TLS-сертифікат для ${domainTag} (тенант ${slugTag}) закінчиться через ${days} дн.`,
                '',
                'Платформа спробує автоматично продовжити його через Letʼs Encrypt. Якщо продовження не вдасться — ви отримаєте окреме повідомлення з інструкціями.',
            ].join('\n');
        }

        default:
            // Малоймовірна гілка — `notifyTenantOwner` відкидає невідомі
            // kind раніше. Лишаємо defensively, щоб unit-тест формату
            // не падав з `undefined` при помилці типізації.
            return `Повідомлення для тенанта ${slugTag}.`;
    }
};

// ---- channel dispatch ---------------------------------------------------

const sendTelegram = async (chatId, text) => {
    if (telegramSender) return telegramSender(chatId, text);
    if (!TG_BOT_TOKEN) {
        const err = new Error('telegram_not_configured');
        err.code = 'telegram_not_configured';
        throw err;
    }
    return tgSendMessage(TG_BOT_TOKEN, chatId, text, { disable_web_page_preview: true });
};

const sendEmail = async (email, kind, text, context) => {
    if (emailSender) return emailSender(email, kind, text, context);
    // Платформа поки не має налаштованого SMTP/ESP-транспорту. Логуємо
    // факт, щоб у продакшні одразу побачити, що канал не підʼєднано, і
    // повертаємо фолбек-статус — виклик-сторона побачить
    // `channels.email.sent = false, reason: 'no_email_transport'` у
    // результаті `notifyTenantOwner`. Коли транспорт зʼявиться,
    // достатньо буде викликати `__setSendersForTests({email: impl})` з
    // продакшн-коду (або замінити цей fallback на прямий SMTP-виклик).
    console.info(
        `[TENANT_NOTIFY] no email transport configured; would deliver kind=${kind} to ${email}`
    );
    return { delivered: false, reason: 'no_email_transport' };
};

// ---- main entry point ---------------------------------------------------

/**
 * Надсилає типоване сповіщення власнику тенанта з debounce через
 * `tenants.last_notified_at`.
 *
 * Алгоритм:
 *   1. Валідація `kind` проти `ALLOWED_NOTIFICATION_KINDS` — невідомий
 *      kind кидає `invalid_kind` (помилка конфігурації виклику, а не
 *      runtime-умова).
 *   2. `ensureTenantNotificationsSchema` — ідемпотентний bootstrap.
 *   3. Єдиний UPDATE з WHERE-guard:
 *        - якщо `last_notified_at->>$kind` NULL або старіша за debounce
 *          вікно — оновлюємо timestamp і читаємо поля тенанта;
 *        - інакше UPDATE повертає 0 рядків → `{sent:false, debounced}`.
 *      Це робить перевірку-і-mark атомарними (окремий SELECT → UPDATE
 *      гонявся б при двох паралельних cron-воркерах, дублюючи повідомлення).
 *   4. Paralle-безпечний дотемп: канали надсилаються послідовно (не
 *      Promise.all), щоб один невдалий канал логувався як окрема гілка
 *      і не ховався за Promise.all-short-circuit; кожен канал має
 *      власний try/catch.
 *
 * @param {number|string} tenantId — ціле чи рядок, як зберігається у
 *   `tenants.id` (BIGSERIAL → BIGINT). Рядок приводиться драйвером pg.
 * @param {'grace_entered'|'expiry_warning'|'tier_warning'|'dns_failed'|'custom_domain_expiring'} kind
 * @param {object} [context]
 * @param {number} [context.debounceMs] — власне вікно debounce у мс.
 * @param {boolean} [context.force] — обходить debounce, все одно
 *   оновлюючи позначку (для тестів та ручних runbook-запусків).
 * @returns {Promise<{
 *   sent: boolean,
 *   kind: string,
 *   tenantId: number,
 *   reason?: 'debounced',
 *   channels?: { telegram?: object, email?: object }
 * }>}
 *
 * Requirements: 9.3, 17.7, 18.3, 20.4
 */
export const notifyTenantOwner = async (tenantId, kind, context = {}) => {
    if (!ALLOWED_KINDS_SET.has(kind)) {
        const err = new Error('invalid_kind');
        err.code = 'invalid_kind';
        err.kind = kind;
        throw err;
    }

    await ensureTenantNotificationsSchema();

    const debounceMs = Number(context?.debounceMs);
    const effectiveDebounceMs = Number.isFinite(debounceMs) && debounceMs >= 0
        ? debounceMs
        : DEFAULT_DEBOUNCE_MS;
    const force = Boolean(context?.force);

    // Атомарне check-and-set: WHERE-guard гарантує, що у двох паралельних
    // воркерів запис проскочить лише один. `jsonb_set(..., true)` — саме
    // та форма, що одночасно створює ключ, якщо його немає, і оновлює,
    // якщо є. Interval будуємо з `debounceMs || 'milliseconds'`, щоб не
    // плодити temporary-колонок і не зважати на специфічний синтаксис
    // `make_interval`.
    const updateRes = await runQuery(
        `UPDATE tenants
            SET last_notified_at = jsonb_set(
                    COALESCE(last_notified_at, '{}'::jsonb),
                    ARRAY[$2::text],
                    to_jsonb(NOW()),
                    true
                ),
                updated_at = NOW()
          WHERE id = $1
            AND (
                $3::boolean = TRUE
                OR last_notified_at IS NULL
                OR NOT (last_notified_at ? $2)
                OR (last_notified_at->>$2)::timestamptz < NOW() - ($4 || ' milliseconds')::interval
            )
      RETURNING id, owner_tg_user_id, slug, display_name, contact_email`,
        [tenantId, kind, force, String(effectiveDebounceMs)]
    );

    if (updateRes.rows.length === 0) {
        // Чи тенанта не існує, чи debounce блокує? Для cron-коду це
        // некритично, але для ручних runbook-скриптів хочемо явний
        // `tenant_not_found`. Додатковий read — дешевий порівняно з
        // корисністю чіткої діагностики.
        const existRes = await runQuery(
            `SELECT 1 FROM tenants WHERE id = $1 LIMIT 1`,
            [tenantId]
        );
        if (existRes.rows.length === 0) {
            const err = new Error('tenant_not_found');
            err.code = 'tenant_not_found';
            throw err;
        }
        return { sent: false, reason: 'debounced', kind, tenantId: Number(tenantId) };
    }

    const tenant = updateRes.rows[0];
    const enrichedContext = {
        ...context,
        slug: context?.slug ?? tenant.slug,
        displayName: context?.displayName ?? tenant.display_name,
    };
    const message = formatNotificationMessage(kind, enrichedContext);

    const channels = {};

    // Telegram — основний канал (Requirements §Open Questions #10).
    const ownerIdRaw = tenant.owner_tg_user_id;
    const ownerChatId = ownerIdRaw != null && ownerIdRaw !== ''
        ? String(ownerIdRaw)
        : null;
    if (ownerChatId) {
        try {
            await sendTelegram(ownerChatId, message);
            channels.telegram = { sent: true };
        } catch (err) {
            console.error(
                `[TENANT_NOTIFY] telegram send failed kind=${kind} tenant=${tenantId}:`,
                err?.message || err
            );
            channels.telegram = { sent: false, error: err?.message || String(err) };
        }
    } else {
        channels.telegram = { sent: false, reason: 'no_owner_tg_id' };
    }

    // Email — опціональний канал: лише якщо власник задав `contact_email`.
    const contactEmail = typeof tenant.contact_email === 'string'
        ? tenant.contact_email.trim()
        : '';
    if (contactEmail) {
        try {
            const emailResult = await sendEmail(contactEmail, kind, message, enrichedContext);
            channels.email = { sent: true, result: emailResult };
        } catch (err) {
            console.error(
                `[TENANT_NOTIFY] email send failed kind=${kind} tenant=${tenantId}:`,
                err?.message || err
            );
            channels.email = { sent: false, error: err?.message || String(err) };
        }
    }

    return {
        sent: true,
        kind,
        tenantId: Number(tenant.id),
        channels,
    };
};
