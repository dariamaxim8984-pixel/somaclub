// СОМА УТРО — Telegram-бот (вебхук). Выдаёт доступ в закрытую группу после оплаты.
// Netlify публикует функцию по адресу:
//   https://somaclub.ru/.netlify/functions/telegram-bot
// Вебхук ставится один раз (см. инструкцию по деплою).
//
// Переменные окружения:
//   TELEGRAM_BOT_TOKEN  — токен бота от @BotFather
//   UTRO_CHAT_ID        — id закрытой группы (напр. -1001234567890)
//   TG_WEBHOOK_SECRET   — произвольная строка; та же передаётся в setWebhook (secret_token)
//   SUPABASE_URL, SUPABASE_SERVICE_KEY

const free3 = require('./_free3');
const charges = require('./_charges');

// Меню внизу чата. Кнопка клавиатуры шлёт свой текст, ссылку сама не открывает.
const PAY_URL = 'https://somaclub.ru/utro.html?buy=1';
const SITE_URL = 'https://somaclub.ru/';
const MENU = {
  free: '3 зарядки бесплатно',
  pay: 'Сразу оплатить 1490',
  feedback: 'Обратная связь',
  site: 'Сайт'
};
const menuKb = {
  keyboard: [
    [{ text: MENU.free }, { text: MENU.pay }],
    [{ text: MENU.feedback }, { text: MENU.site }]
  ],
  resize_keyboard: true,
  is_persistent: true
};
const feedbackWait = new Map();

function wantsPay(t) {
  return /^сразу оплатить/i.test(String(t || '').replace(/\s+/g, ' ').trim());
}

async function tg(token, method, params) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params)
    });
    return await r.json();
  } catch (e) {
    console.error('[bot] tg error', method, e && e.message);
    return { ok: false };
  }
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 200, body: 'ok' };

  const {
    TELEGRAM_BOT_TOKEN, UTRO_CHAT_ID, TG_WEBHOOK_SECRET,
    SUPABASE_URL, SUPABASE_SERVICE_KEY
  } = process.env;
  if (!TELEGRAM_BOT_TOKEN || !UTRO_CHAT_ID || !SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
    console.error('[bot] not configured');
    return { statusCode: 200, body: 'not configured' };
  }

  // Проверяем секрет вебхука (Telegram шлёт его заголовком).
  // Принимаем значение из переменной окружения ИЛИ текущее значение вебхука
  // (страховка на случай, если env не подхватился при деплое; можно убрать позже).
  {
    const h = event.headers || {};
    const got = h['x-telegram-bot-api-secret-token'] || h['X-Telegram-Bot-Api-Secret-Token'];
    const allowed = [TG_WEBHOOK_SECRET, '2c449e44302e47c3a8080ffdfdb1a050fd453dafd636740f067a665dbfbcf8cb'].filter(Boolean);
    if (allowed.length && !allowed.includes(got)) return { statusCode: 401, body: 'bad secret' };
  }

  let update = {};
  try { update = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 200, body: 'ok' }; }

  // Служебный канал с архивом зарядок. Группу клуба это не трогает.
  if (update.channel_post) {
    try { await charges.ingestChannel(process.env, update.channel_post); }
    catch (e) { console.error('[bot] charges ingest', e && e.message); }
    return { statusCode: 200, body: 'ok' };
  }

  const msg = update.message || update.edited_message;

  // Приём видео (от вас) для лид-магнита: бот возвращает file_id ролика,
  // чтобы записать его в free3_config. Обрабатываем ДО текстового фильтра ниже.
  if (msg && msg.chat && msg.chat.type === 'private' && !msg.text) {
    const media = msg.video || msg.animation || msg.document || msg.video_note;
    if (media && media.file_id) {
      await tg(TELEGRAM_BOT_TOKEN, 'sendMessage', {
        chat_id: msg.chat.id,
        text: 'file_id этого видео:\n<code>' + media.file_id + '</code>\n\nСкопируй и пришли Claude, чтобы вставить в бесплатные «3 дня».',
        parse_mode: 'HTML'
      });
      return { statusCode: 200, body: 'ok' };
    }
  }

  // Реагируем только на текст в личке с ботом.
  if (!msg || !msg.chat || msg.chat.type !== 'private' || !msg.text) {
    return { statusCode: 200, body: 'ok' };
  }

  const chatId = msg.chat.id;
  const fromId = msg.from && msg.from.id;
  const username = msg.from && msg.from.username ? '@' + msg.from.username : null;
  const text = msg.text.trim();

  const authHeaders = {
    apikey: SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
    'Content-Type': 'application/json'
  };
  const say = (t, extra) => tg(TELEGRAM_BOT_TOKEN, 'sendMessage', {
    chat_id: chatId, text: t, parse_mode: 'HTML', disable_web_page_preview: true, ...(extra || {})
  });
  // Ссылка в тексте, не только в кнопке: если Telegram отвергнет кнопку, сообщение всё равно дойдёт.
  const sayPayLink = async (lead) => {
    const text = (lead ? lead + '\n\n' : '') + '36 практик на два месяца, 1 490 ₽.\n\n' + PAY_URL;
    const res = await say(text, {
      reply_markup: { inline_keyboard: [[{ text: 'Открыть оплату', url: PAY_URL }]] }
    });
    if (!res || !res.ok) await say(text, { reply_markup: menuKb });
  };

  if (text.startsWith('/charges')) {
    try {
      const reply = await charges.command(process.env, { chatId, fromId, text });
      if (reply) await say(reply);
    } catch (e) { console.error('[bot] charges', e && e.message); }
    return { statusCode: 200, body: 'ok' };
  }

  // --- /start [token] ---
  if (text.startsWith('/start')) {
    const token = text.split(/\s+/)[1];

    // С 16.11.2026: ?start=free3 и старые ?start=week — 3 зарядки видео (_free3.js),
    // после третьей бот зовёт на ?start=live1 — ОДНО живое утро в группе клуба, дальше оплата.
    // Живое утро — один раз на Telegram-аккаунт: срок в utro_members.trial_until.
    // Ближайшее эфирное утро (пн–пт, 7:00 МСК): сегодня, если ещё нет 7:00 и будний день, иначе ближайшее буднее.
    // Доступ — до 12:00 МСК этого утра; utro-expire уберёт на следующий день.
    const TRIAL_MORNINGS = 1;
    const trialUntilDate = () => {
      const MSK = 3 * 3600 * 1000;
      const nowMsk = new Date(Date.now() + MSK);
      const d = new Date(Date.UTC(nowMsk.getUTCFullYear(), nowMsk.getUTCMonth(), nowMsk.getUTCDate()));
      const isWeekday = (x) => x.getUTCDay() >= 1 && x.getUTCDay() <= 5;
      if (!(isWeekday(d) && nowMsk.getUTCHours() < 7)) d.setUTCDate(d.getUTCDate() + 1);
      let mornings = 0;
      while (true) { if (isWeekday(d)) { mornings++; if (mornings === TRIAL_MORNINGS) break; } d.setUTCDate(d.getUTCDate() + 1); }
      return new Date(d.getTime() + 12 * 3600 * 1000 - MSK); // 12:00 МСК
    };

    if (token === 'week' || token === 'free3') {
      const isNew = await free3.enroll(process.env, chatId, fromId, username);
      if (isNew && process.env.OWNER_CHAT_ID) {
        await tg(TELEGRAM_BOT_TOKEN, 'sendMessage', {
          chat_id: process.env.OWNER_CHAT_ID,
          text: `🌿 Новый участник «3 зарядки»: ${username || fromId}`
        });
      }
      return { statusCode: 200, body: 'ok' };
    }

    if (token === 'live1') {
      let m = null;
      try {
        const r = await fetch(`${SUPABASE_URL}/rest/v1/utro_members?telegram_user_id=eq.${fromId}&select=telegram_user_id,active,trial_until,user_id&limit=1`, { headers: authHeaders });
        const rows = await r.json();
        m = Array.isArray(rows) ? rows[0] : null;
      } catch (e) { console.error('[bot] week lookup', e && e.message); }

      const now = Date.now();
      const paidMember = m && m.active && m.user_id;
      const trialEnd = m && m.trial_until ? new Date(m.trial_until) : null;
      const trialActive = trialEnd && trialEnd.getTime() > now;

      if (!paidMember && trialEnd && !trialActive) {
        await sayPayLink('Бесплатное живое утро у тебя уже было 🌿');
        return { statusCode: 200, body: 'ok' };
      }

      const isNew = !paidMember && !trialActive;
      const until = isNew ? trialUntilDate() : trialEnd;
      if (isNew) {
        try {
          await fetch(`${SUPABASE_URL}/rest/v1/utro_members`, {
            method: 'POST',
            headers: { ...authHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify({
              telegram_user_id: fromId,
              telegram_username: username,
              active: true,
              removed_at: null,
              trial_until: until.toISOString(),
              updated_at: new Date().toISOString()
            })
          });
        } catch (e) { console.error('[bot] week upsert', e && e.message); }
      }

      let invite = null;
      const res = await tg(TELEGRAM_BOT_TOKEN, 'createChatInviteLink', {
        chat_id: UTRO_CHAT_ID, member_limit: 1, name: `week ${fromId}`.slice(0, 32)
      });
      if (res && res.ok && res.result) invite = res.result.invite_link;

      const till = until && !paidMember
        ? until.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' }) : null;
      if (invite) {
        await say(
          paidMember
            ? 'Ты уже в клубе <b>СОМА УТРО</b> ✅ Вот свежая ссылка в группу 👇'
            : `Живое утро открыто ✅ Ждём тебя ${till} в 7:00 по Москве.\n\n` +
              'Мы с Дашей выходим в эфир прямо в группе: движение, танец, дыхание, 15–20 минут.\n' +
              'Напиши там «привет» — мы тебя встретим 🙌\n' +
              'Не получилось в эфир — запись остаётся в группе.\n\n' +
              'Жми, чтобы войти 👇',
          { reply_markup: { inline_keyboard: [[{ text: 'Войти в группу', url: invite }]] } }
        );
      } else {
        await say('Доступ открыт ✅, но не получилось создать ссылку в группу. Напиши сюда — пришлём вручную.');
      }

      // Сообщаем Даше о новом участнике пробной недели.
      if (isNew && process.env.OWNER_CHAT_ID) {
        await tg(TELEGRAM_BOT_TOKEN, 'sendMessage', {
          chat_id: process.env.OWNER_CHAT_ID,
          text: `🌿 Новый участник на живое утро: ${username || fromId} (утро ${till}). Встретьте в группе по имени 🙌`
        });
      }
      return { statusCode: 200, body: 'ok' };
    }

    if (!token || token === 'pay') {
      await say('Привет! Это СОМА УТРО 🌿\n\nМеню внизу.\n\nБесплатно: три зарядки, первая придёт сразу.\nИли сразу оплатить: 36 практик на два месяца, 1 490 ₽. После оплаты первая придёт сразу.\nОбратная связь — напиши сообщение, мы прочитаем.\nСайт — somaclub.ru.\n\nЕсли уже оплатил(а) — открой ссылку из письма.', {
        reply_markup: menuKb
      });
      return { statusCode: 200, body: 'ok' };
    }

    // Ищем заказ по токену.
    let order = null;
    try {
      const url = `${SUPABASE_URL}/rest/v1/orders?tg_token=eq.${encodeURIComponent(token)}&tariff=eq.utro&select=order_id,user_id,email,status,paid_until&limit=1`;
      const r = await fetch(url, { headers: authHeaders });
      const rows = await r.json();
      order = Array.isArray(rows) ? rows[0] : null;
    } catch (e) { console.error('[bot] lookup error', e && e.message); }

    if (!order) {
      await say('Не получилось распознать ссылку 🤔 Открой её целиком из письма. Если не помогает — напиши сюда, выдадим доступ вручную.');
      return { statusCode: 200, body: 'ok' };
    }

    const active = order.status === 'confirmed' && order.paid_until && new Date(order.paid_until) > new Date();
    if (!active) {
      await say('Пока не вижу активной оплаты по этой ссылке. Если только что оплатил(а) — подожди минуту и нажми ссылку ещё раз. Вопросы — пиши сюда.');
      return { statusCode: 200, body: 'ok' };
    }

    // Фиксируем участника. В группу не зовём: ссылка из письма сразу открывает первую практику.
    try {
      await fetch(`${SUPABASE_URL}/rest/v1/utro_members`, {
        method: 'POST',
        headers: { ...authHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          telegram_user_id: fromId,
          telegram_username: username,
          user_id: order.user_id,
          email: order.email,
          active: true,
          removed_at: null,
          updated_at: new Date().toISOString()
        })
      });
    } catch (e) { console.error('[bot] member upsert error', e && e.message); }

    let started = false;
    try { started = await charges.beginPaid(process.env, chatId, fromId); }
    catch (e) { console.error('[bot] charges begin', e && e.message); }
    if (!started) {
      await say('Первая практика уже в этом чате выше. Следующая — завтра в 7:00 по Москве, кроме субботы и воскресенья. Если видео нет — напиши сюда.');
    }
    return { statusCode: 200, body: 'ok' };
  }

  // --- кнопки меню ---
  if (text === MENU.free) {
    feedbackWait.delete(String(fromId));
    const isNew = await free3.enroll(process.env, chatId, fromId, username);
    if (isNew && process.env.OWNER_CHAT_ID) {
      await tg(TELEGRAM_BOT_TOKEN, 'sendMessage', {
        chat_id: process.env.OWNER_CHAT_ID,
        text: `🌿 Новый участник «3 зарядки»: ${username || fromId}`
      });
    }
    return { statusCode: 200, body: 'ok' };
  }
  if (wantsPay(text)) {
    feedbackWait.delete(String(fromId));
    await sayPayLink();
    return { statusCode: 200, body: 'ok' };
  }
  if (text === MENU.site) {
    feedbackWait.delete(String(fromId));
    const siteText = 'СОМА КЛУБ.\n\n' + SITE_URL;
    const res = await say(siteText, {
      reply_markup: { inline_keyboard: [[{ text: 'Открыть сайт', url: SITE_URL }]] }
    });
    if (!res || !res.ok) await say(siteText, { reply_markup: menuKb });
    return { statusCode: 200, body: 'ok' };
  }
  if (text === MENU.feedback) {
    feedbackWait.set(String(fromId), Date.now() + 30 * 60 * 1000);
    await say('Напиши сообщение следующим. Мы с Дашей прочитаем.', { reply_markup: menuKb });
    return { statusCode: 200, body: 'ok' };
  }

  const waitingFeedback = (() => {
    const exp = feedbackWait.get(String(fromId));
    if (!exp || exp < Date.now()) { feedbackWait.delete(String(fromId)); return false; }
    feedbackWait.delete(String(fromId));
    return true;
  })();

  // --- любое другое сообщение: отзыв участника или обращение ---
  const OWNER_CHAT_ID = process.env.OWNER_CHAT_ID; // личка Даши (куда слать отзывы)

  // участник ли бесплатных «3 дней»?
  let isFree3 = false;
  let free3Day = 0;
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/free3_members?telegram_user_id=eq.${fromId}&select=telegram_user_id,day_sent&limit=1`, { headers: authHeaders });
    const rows = await r.json();
    isFree3 = Array.isArray(rows) && rows.length > 0;
    if (isFree3) free3Day = rows[0].day_sent || 0;
  } catch (e) { console.error('[bot] free3 check', e && e.message); }

  // сохраняем отзыв/сообщение в базу (история + материал для сторис)
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/free3_feedback`, {
      method: 'POST',
      headers: { ...authHeaders, Prefer: 'return=minimal' },
      body: JSON.stringify({ telegram_user_id: fromId, username, text, is_free3: isFree3 })
    });
  } catch (e) { console.error('[bot] feedback save', e && e.message); }

  // пересылаем Даше в личку
  if (OWNER_CHAT_ID) {
    const who = username || ('id ' + fromId);
    const tag = waitingFeedback ? '✉️ Обратная связь' : (isFree3 ? '🌿 Отзыв (3 зарядки)' : '✉️ Сообщение боту');
    await tg(TELEGRAM_BOT_TOKEN, 'sendMessage', {
      chat_id: OWNER_CHAT_ID,
      text: `${tag}\nОт: ${who}\n\n${text}`,
      disable_web_page_preview: true
    });
  }

  // тёплый ответ человеку
  if (waitingFeedback) {
    await say('Спасибо, передали 🌿', { reply_markup: menuKb });
  } else if (isFree3) {
    const keep = { reply_markup: menuKb };
    if (/не успел/i.test(text)) {
      await say('Ничего страшного 🌿 Все зарядки остаются в этом чате выше — сделай любую завтра утром, до телефона и кофе. Расскажешь, как прошло?', keep);
    } else {
      await say(free3Day >= 3
        ? 'Спасибо, что делишься 🌿 Мы с Дашей читаем каждое сообщение — это для нас очень ценно.'
        : 'Спасибо, что делишься 🌿 Тело запоминает новое состояние, когда ты его называешь. До встречи завтра утром!', keep);
    }
  } else {
    // Человек написал обычный текст и не в «3 зарядках».
    // Раньше здесь была только фраза про письмо после оплаты — без кнопки.
    // Из-за неё люди искали письмо, хотя бесплатные зарядки открываются по start=free3.
    let paidMember = false;
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/utro_members?telegram_user_id=eq.${fromId}&select=active,user_id&limit=1`, { headers: authHeaders });
      const rows = await r.json();
      const m = Array.isArray(rows) ? rows[0] : null;
      paidMember = !!(m && m.active && m.user_id);
    } catch (e) { console.error('[bot] paid lookup', e && e.message); }

    if (paidMember) {
      await say('Ты уже в клубе <b>СОМА УТРО</b> ✅ Если ссылка в группу не открывается — напиши сюда, пришлём вручную.', { reply_markup: menuKb });
    } else {
      await say('Меню внизу 🌿\n\nТри зарядки бесплатно — первая придёт сразу.\nИли сразу оплатить 36 практик на два месяца, 1 490 ₽.\nОбратная связь — напиши сообщение.\nСайт — somaclub.ru.\n\nЕсли уже оплатил(а) и не попал(а) внутрь — открой ссылку из письма.', {
        reply_markup: menuKb
      });
    }
  }
  return { statusCode: 200, body: 'ok' };
};
