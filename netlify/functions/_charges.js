// Архив зарядок на 2 месяца.
// Бот-админ служебного канала запоминает каждое видео по порядку пересылки.
// /charges у владельца — первая зарядка сразу, остальные кроном в 7:00 МСК.
// Оплата на сайте сюда пока не подключена: это проверка на себе.

function headers(key) {
  return { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
}

function tg(token, method, params) {
  return fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params)
  }).then((r) => r.json()).catch((e) => {
    console.error('[charges] tg', method, e && e.message);
    return { ok: false };
  });
}

async function sb(env, path, opts) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    headers: headers(env.SUPABASE_SERVICE_KEY),
    ...(opts || {})
  });
  const text = await r.text();
  if (!r.ok) {
    console.error('[charges] sb', r.status, path, text.slice(0, 300));
    return null;
  }
  if (!text) return [];
  try { return JSON.parse(text); } catch (e) { return []; }
}

function mediaOf(msg) {
  if (!msg) return null;
  if (msg.video) return { file_id: msg.video.file_id, kind: 'video' };
  if (msg.animation) return { file_id: msg.animation.file_id, kind: 'animation' };
  if (msg.video_note) return { file_id: msg.video_note.file_id, kind: 'video_note' };
  const doc = msg.document;
  if (doc && doc.file_id) {
    const mime = doc.mime_type || '';
    const name = (doc.file_name || '').toLowerCase();
    if (mime.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/.test(name)) {
      return { file_id: doc.file_id, kind: 'document' };
    }
  }
  return null;
}

async function ownerIds(env) {
  const ids = new Set();
  if (env.SHTAB_OWNER_ID) ids.add(String(env.SHTAB_OWNER_ID));
  if (env.OWNER_CHAT_ID) ids.add(String(env.OWNER_CHAT_ID));
  const rows = await sb(env, 'shtab_state?key=eq.owner_chat_id&select=value');
  if (Array.isArray(rows) && rows[0] && rows[0].value) ids.add(String(rows[0].value));
  return ids;
}

async function notifyOwner(env, text) {
  const ids = await ownerIds(env);
  const token = env.TELEGRAM_BOT_TOKEN;
  for (const id of ids) {
    await tg(token, 'sendMessage', { chat_id: id, text, parse_mode: 'HTML', disable_web_page_preview: true });
  }
}

async function channelId(env) {
  const rows = await sb(env, 'charge_config?key=eq.channel_id&select=value');
  if (Array.isArray(rows) && rows[0] && rows[0].value) return String(rows[0].value);
  if (env.CHARGES_CHANNEL_ID) return String(env.CHARGES_CHANNEL_ID);
  return null;
}

async function lockChannel(env, id) {
  await sb(env, 'charge_config', {
    method: 'POST',
    headers: { ...headers(env.SUPABASE_SERVICE_KEY), Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ key: 'channel_id', value: String(id) })
  });
}

async function listVideos(env) {
  const rows = await sb(env, 'charge_videos?select=n,file_id,kind,chat_id,message_id&order=n.asc&limit=200');
  return Array.isArray(rows) ? rows : [];
}

function plain(s) {
  return String(s || '').replace(/[<>&]/g, '');
}

// file_id с канала Telegram часто не принимает. Копия исходного поста канала
// сохраняет тип файла. День очереди сдвигаем только если отправка удалась.
async function sendOne(token, chatId, video, caption) {
  const errors = [];
  const note = (method, r) => {
    const d = (r && r.description) || 'нет ответа';
    errors.push(method + ': ' + d);
    console.error('[charges] send', method, d);
  };

  if (video.chat_id != null && video.message_id != null) {
    let r = await tg(token, 'copyMessage', {
      chat_id: chatId,
      from_chat_id: video.chat_id,
      message_id: video.message_id,
      caption,
      parse_mode: 'HTML'
    });
    if (r && r.ok) return r;
    note('copyMessage', r);
    r = await tg(token, 'copyMessage', {
      chat_id: chatId,
      from_chat_id: video.chat_id,
      message_id: video.message_id
    });
    if (r && r.ok) {
      await tg(token, 'sendMessage', { chat_id: chatId, text: caption, parse_mode: 'HTML' });
      return r;
    }
    note('copyMessage', r);
  }

  const fileId = video.file_id && String(video.file_id).trim();
  const kind = video.kind;
  const all = [
    ['sendVideo', 'video'],
    ['sendDocument', 'document'],
    ['sendAnimation', 'animation'],
    ['sendVideoNote', 'video_note']
  ];
  const order = kind === 'animation' ? [all[2], all[0], all[1]]
    : kind === 'document' ? [all[1], all[0], all[2]]
    : kind === 'video_note' ? [all[3], all[0]]
    : [all[0], all[1], all[2]];

  if (fileId) {
    for (const [method, field] of order) {
      const params = { chat_id: chatId, [field]: fileId };
      if (method !== 'sendVideoNote') {
        params.caption = caption;
        params.parse_mode = 'HTML';
      }
      const r = await tg(token, method, params);
      if (r && r.ok) return r;
      note(method, r);
    }
  }

  const why = plain(errors[0] || 'неизвестная ошибка');
  await tg(token, 'sendMessage', {
    chat_id: chatId,
    text: caption + '\n\nВидео не открылось (' + why + ').',
    parse_mode: 'HTML'
  });
  return { ok: false, description: errors.join(' | ') };
}

// Новое видео в служебном канале. Чужой канал и повтор того же ролика пропускаем.
async function ingestChannel(env, post) {
  if (!post || !post.chat) return;
  const media = mediaOf(post);
  if (!media) return;
  const chat = String(post.chat.id);
  const locked = await channelId(env);
  if (locked && locked !== chat) return;
  if (!locked) await lockChannel(env, chat);

  const dup = await sb(env, 'charge_videos?file_id=eq.' + encodeURIComponent(media.file_id) + '&select=n&limit=1');
  if (Array.isArray(dup) && dup.length) return;

  const last = await sb(env, 'charge_videos?select=n&order=n.desc&limit=1');
  const n = (Array.isArray(last) && last[0] ? last[0].n : 0) + 1;
  const saved = await sb(env, 'charge_videos', {
    method: 'POST',
    headers: { ...headers(env.SUPABASE_SERVICE_KEY), Prefer: 'return=representation' },
    body: JSON.stringify({
      n,
      file_id: media.file_id,
      kind: media.kind,
      chat_id: post.chat.id,
      message_id: post.message_id
    })
  });
  if (!Array.isArray(saved)) {
    await notifyOwner(env, 'Не смог записать зарядку. Таблицы charge_videos ещё нет — нужен SQL в Supabase.');
    return;
  }
  await notifyOwner(env, `Зарядка <b>${n}</b> сохранена. Можно пересылать следующую.`);
}

async function startFor(env, chatId, fromId) {
  const videos = await listVideos(env);
  if (!videos.length) {
    return 'В очереди пока пусто.\n\nСоздай канал, добавь туда @soma_utro_bot админом и перешли туда зарядки пачкой, по порядку. Каждую я отмечу сообщением «сохранена». Потом снова напиши /charges.';
  }
  const existing = await sb(env, 'charge_members?telegram_user_id=eq.' + fromId + '&select=day_sent&limit=1');
  if (Array.isArray(existing) && existing[0] && existing[0].day_sent >= 1) {
    return `Уже идёт. Сегодняшняя была зарядка <b>${existing[0].day_sent}</b> из ${videos.length}. Следующая завтра в 7:00.\nСначала заново: /charges_restart`;
  }
  const total = videos.length;
  const mskNow = new Date(Date.now() + 3 * 3600 * 1000);
  const weekday = mskNow.getUTCDay();
  const nextLine = (weekday === 5 || weekday === 6 || weekday === 0)
    ? 'Следующая — в понедельник в 7:00 по Москве.'
    : 'Следующая — завтра в 7:00 по Москве. В субботу и воскресенье не присылаю.';
  const cap = `🌿 <b>Зарядка 1 из ${total}</b>`;
  const sent = await sendOne(env.TELEGRAM_BOT_TOKEN, chatId, videos[0], cap);
  if (!sent || !sent.ok) return null;
  const H = headers(env.SUPABASE_SERVICE_KEY);
  const now = new Date().toISOString();
  await sb(env, 'charge_members', {
    method: 'POST',
    headers: { ...H, Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({
      telegram_user_id: fromId,
      chat_id: chatId,
      day_sent: 1,
      started_at: now,
      last_sent_at: now
    })
  });
  await tg(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
    chat_id: chatId,
    text: `Платная очередь открыта. Зарядок: <b>${total}</b>.\nПервая — выше. ${nextLine}`,
    parse_mode: 'HTML'
  });
  return null;
}

async function restart(env, fromId) {
  await sb(env, 'charge_members?telegram_user_id=eq.' + fromId, { method: 'DELETE' });
  return 'Твой прогресс сброшен. Напиши /charges — первая зарядка придёт снова.';
}

async function clearAll(env) {
  await sb(env, 'charge_videos?n=gte.0', { method: 'DELETE' });
  await sb(env, 'charge_members?telegram_user_id=gte.0', { method: 'DELETE' });
  await sb(env, 'charge_config?key=eq.channel_id', { method: 'DELETE' });
  return 'Очередь стёрта: ролики, канал и прогресс. Перешли зарядки в канал заново.';
}

async function status(env, fromId) {
  const videos = await listVideos(env);
  const rows = await sb(env, 'charge_members?telegram_user_id=eq.' + fromId + '&select=day_sent&limit=1');
  const day = Array.isArray(rows) && rows[0] ? rows[0].day_sent : 0;
  const ch = await channelId(env);
  return `В очереди зарядок: <b>${videos.length}</b>.\nТвой день: <b>${day || 'ещё не начат'}</b>.\nКанал: ${ch ? 'привязан' : 'ещё нет'}.`;
}

// Команды лички. Чужим архив не отдаём.
async function command(env, ctx) {
  const text = (ctx.text || '').trim();
  if (!text.startsWith('/charges')) return null;
  const ids = await ownerIds(env);
  if (!ids.has(String(ctx.fromId))) {
    return 'Архив зарядок откроется после оплаты двух месяцев. Пока его проверяем на себе.';
  }
  const cmd = text.split(/\s+/)[0].split('@')[0];
  if (cmd === '/charges_status') return status(env, ctx.fromId);
  if (cmd === '/charges_restart') return restart(env, ctx.fromId);
  if (cmd === '/charges_clear') return clearAll(env);
  if (cmd === '/charges') return startFor(env, ctx.chatId, ctx.fromId);
  return null;
}

function mskThreshold() {
  const mskNow = new Date(Date.now() + 3 * 3600 * 1000);
  const thresholdMs = Date.UTC(mskNow.getUTCFullYear(), mskNow.getUTCMonth(), mskNow.getUTCDate()) - 3 * 3600 * 1000;
  return new Date(thresholdMs).toISOString();
}

function isWeekendMsk() {
  const mskNow = new Date(Date.now() + 3 * 3600 * 1000);
  const day = mskNow.getUTCDay();
  return day === 0 || day === 6;
}

// Старт после оплаты. Повторный заход по ссылке очередь не сбрасывает.
// Первая зарядка приходит сразу, даже в выходной. Дальше только будни, кроном в 7:00.
async function beginPaid(env, chatId, fromId) {
  const videos = await listVideos(env);
  if (!videos.length) return false;
  const existing = await sb(env, 'charge_members?telegram_user_id=eq.' + fromId + '&select=day_sent&limit=1');
  if (Array.isArray(existing) && existing[0] && existing[0].day_sent >= 1) return false;
  await startFor(env, chatId, fromId);
  return true;
}

async function drip(env) {
  if (isWeekendMsk()) return { sent: 0, skipped: 'weekend' };
  const videos = await listVideos(env);
  const total = videos.length;
  if (!total) return { sent: 0, total: 0 };
  const threshold = mskThreshold();
  const rows = await sb(env, 'charge_members?day_sent=lte.' + total + '&last_sent_at=lt.' + encodeURIComponent(threshold) + '&select=telegram_user_id,chat_id,day_sent&limit=1000');
  if (!Array.isArray(rows)) return { sent: 0, error: true };
  let sent = 0;
  for (const m of rows) {
    const next = m.day_sent + 1;
    if (next > total) {
      if (m.day_sent === total) {
        await tg(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
          chat_id: m.chat_id,
          text: 'На этом зарядки двух месяцев закончились 🌿',
          parse_mode: 'HTML'
        });
        await sb(env, 'charge_members?telegram_user_id=eq.' + m.telegram_user_id, {
          method: 'PATCH',
          body: JSON.stringify({ day_sent: total + 1, last_sent_at: new Date().toISOString() })
        });
      }
      continue;
    }
    const video = videos[next - 1];
    if (!video) continue;
    const one = await sendOne(env.TELEGRAM_BOT_TOKEN, m.chat_id, video, `🌿 <b>Зарядка ${next} из ${total}</b>`);
    if (!one || !one.ok) continue;
    await sb(env, 'charge_members?telegram_user_id=eq.' + m.telegram_user_id, {
      method: 'PATCH',
      body: JSON.stringify({ day_sent: next, last_sent_at: new Date().toISOString() })
    });
    sent++;
  }
  return { sent, total };
}

module.exports = { ingestChannel, command, drip, beginPaid };
