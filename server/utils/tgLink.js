/**
 * server/utils/tgLink.js
 *
 * Единственная точка формирования Telegram-ссылок.
 *
 * Почему существует этот модуль:
 *   ─ 13–14 июля 2026 года реестр доменной зоны .me (Черногория, doMEn /
 *      Identity Digital) перевёл домен `t.me` в статус `serverHold` — домен
 *      исчез из глобального DNS, и все `https://t.me/...` ссылки перестали
 *      открываться в браузерах по всему миру. Приложение Telegram при этом
 *      продолжало перехватывать `t.me/...` deeplink'и внутри себя (по
 *      шаблону, без DNS), но любой клик в браузере (share-ссылки, пересылки
 *      в другие мессенджеры, email) — ломался.
 *
 *   Согласно официальной документации Telegram (core.telegram.org/api/links):
 *     "Where `t.me` can also be `telegram.me`, `telegram.dog`, and the domain
 *      specified in the `me_url_prefix` field of the global configuration."
 *   То есть Telegram-клиенты регистрируют OS-обработчики для `telegram.me`
 *   ровно так же, как для `t.me` — переключение безопасно и внутри приложения,
 *   и в браузере (где `telegram.me` остался активен).
 *
 * Управление:
 *   Базу можно переопределить переменной окружения `TG_LINK_BASE`
 *   (например, `TG_LINK_BASE=https://t.me`), чтобы мгновенно вернуться к
 *   `t.me`, если реестр снимет `serverHold`. Меняется одна строка — ни одного
 *   правки в вызывающем коде не требуется.
 */

const TG_LINK_BASE = (process.env.TG_LINK_BASE || 'https://telegram.me').replace(/\/+$/, '');

/**
 * Строит Telegram-ссылку.
 *
 * @param {string} path — путь после домена, БЕЗ ведущего слэша
 *                        (например `mapestbot?start=share_xyz` или
 *                        `share/url?url=...&text=...`).
 * @returns {string} полный URL вида `https://telegram.me/<path>`.
 */
const tgLink = (path) => `${TG_LINK_BASE}/${String(path).replace(/^\/+/, '')}`;

export { tgLink, TG_LINK_BASE };
