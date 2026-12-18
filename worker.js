const DEFAULT_ODD = 1.85;
const DEFAULT_DEPOSIT_TEXT =
  "Deposita tus fichas en:\n• Cuenta 1: (edita esto desde el bot)\n• Cuenta 2: (opcional)";

function parseAdminIds(env) {
  return String(env.ADMIN_IDS || "").split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
}
function isAdmin(userId, env) {
  return parseAdminIds(env).includes(String(userId));
}
function fmtMoney(n) {
  const num = Number(n || 0);
  return Number.isInteger(num) ? `${num}` : num.toFixed(2).replace(/\.?0+$/, "");
}
function fmtOdd(n) {
  return Number(n || 1).toFixed(2);
}
function roundMoney(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}
function roundOdd(n) {
  return Math.round((Number(n) + Number.EPSILON) * 1000) / 1000;
}
function escapeHtml(str) {
  return String(str || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function calcCombinedOdd(items) {
  if (!items || items.length === 0) return 1;
  return roundOdd(items.reduce((acc, it) => acc * Number(it.odd || 1), 1));
}

async function getSetting(db, key, fallback = "") {
  try {
    const row = await db.prepare(`SELECT value FROM bot_settings WHERE key=?1`).bind(key).first();
    if (row?.value != null) return String(row.value);
  } catch {}
  const row = await db.prepare(`SELECT selections_json FROM draft_bets WHERE user_id=?1`).bind(`setting:${key}`).first();
  if (!row?.selections_json) return fallback;
  try { return JSON.parse(row.selections_json).value ?? fallback; } catch { return fallback; }
}

async function setSetting(db, key, value) {
  try {
    await db.prepare(
      `INSERT INTO bot_settings (key, value) VALUES (?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value=?2`
    ).bind(key, String(value)).run();
    return;
  } catch {}
  await saveDraft(db, `setting:${key}`, { value: String(value) });
}

async function getWithdrawAccount(db, userId) {
  const uid = String(userId);
  try {
    const row = await db.prepare(`SELECT withdraw_account FROM users WHERE user_id=?1`).bind(uid).first();
    if (row?.withdraw_account) return String(row.withdraw_account);
  } catch {}
  const draft = await getDraft(db, uid);
  return draft.withdrawAccount ? String(draft.withdrawAccount) : "";
}

async function setWithdrawAccount(db, userId, account) {
  const uid = String(userId);
  const clean = String(account || "").trim();
  try {
    await db.prepare(`UPDATE users SET withdraw_account=?1 WHERE user_id=?2`).bind(clean, uid).run();
  } catch {}
  const draft = await getDraft(db, uid);
  await saveDraft(db, uid, { ...draft, withdrawAccount: clean });
}

async function createWithdrawalRecord(db, userId, amount, account) {
  const now = new Date().toISOString();
  try {
    const res = await db.prepare(
      `INSERT INTO withdrawals (user_id, amount, account, status, created_at) VALUES (?1, ?2, ?3, 'pending', ?4)`
    ).bind(String(userId), amount, account, now).run();
    if (res?.meta?.last_row_id) return Number(res.meta.last_row_id);
  } catch {}
  const id = Date.now();
  await saveDraft(db, `wd:${id}`, { id, user_id: String(userId), amount, account, status: "pending", created_at: now });
  return id;
}

async function getWithdrawalRecord(db, wdId) {
  try {
    const row = await db.prepare(`SELECT * FROM withdrawals WHERE id=?1`).bind(Number(wdId)).first();
    if (row) return row;
  } catch {}
  const row = await db.prepare(`SELECT selections_json FROM draft_bets WHERE user_id=?1`).bind(`wd:${wdId}`).first();
  if (!row?.selections_json) return null;
  try { return JSON.parse(row.selections_json); } catch { return null; }
}

async function updateWithdrawalStatus(db, wdId, status) {
  try {
    await db.prepare(`UPDATE withdrawals SET status=?1 WHERE id=?2`).bind(status, Number(wdId)).run();
  } catch {}
  const rec = await getWithdrawalRecord(db, wdId);
  if (rec) await saveDraft(db, `wd:${wdId}`, { ...rec, status });
}

async function ensureUser(db, userId, username) {
  const uid = String(userId);
  const cleanUser = username ? `@${String(username).replace(/^@/, "")}` : null;
  await db.prepare(
    `INSERT INTO users (user_id, username, balance) VALUES (?1, ?2, 0)
     ON CONFLICT(user_id) DO UPDATE SET username = COALESCE(?2, users.username)`
  ).bind(uid, cleanUser).run();
  const row = await db.prepare(`SELECT user_id, username, balance FROM users WHERE user_id = ?1`).bind(uid).first();
  return { user_id: String(row.user_id), username: row.username || `ID ${uid}`, balance: roundMoney(row.balance || 0) };
}

async function getDraft(db, userId) {
  const uid = String(userId);
  const row = await db.prepare(`SELECT selections_json FROM draft_bets WHERE user_id = ?1`).bind(uid).first();
  if (!row) {
    await db.prepare(`INSERT INTO draft_bets (user_id, selections_json) VALUES (?1, '{"mode":"simple","items":[]}')`).bind(uid).run();
    return { mode: "simple", items: [] };
  }
  try {
    const p = JSON.parse(row.selections_json || "{}");
    return {
      mode: p.mode || "simple",
      items: Array.isArray(p.items) ? p.items : [],
      prevMode: p.prevMode,
      transferToId: p.transferToId,
      transferToName: p.transferToName,
      withdrawAccount: p.withdrawAccount || "",
    };
  } catch {
    return { mode: "simple", items: [] };
  }
}

async function saveDraft(db, userId, draft) {
  const uid = String(userId);
  const payload = JSON.stringify(draft);
  await db.prepare(
    `INSERT INTO draft_bets (user_id, selections_json) VALUES (?1, ?2)
     ON CONFLICT(user_id) DO UPDATE SET selections_json = ?2`
  ).bind(uid, payload).run();
}

async function setAdminState(db, adminId, stateObj) {
  await saveDraft(db, `admin_state:${adminId}`, stateObj || {});
}
async function getAdminState(db, adminId) {
  const row = await db.prepare(`SELECT selections_json FROM draft_bets WHERE user_id = ?1`).bind(`admin_state:${adminId}`).first();
  if (!row?.selections_json) return null;
  try { return JSON.parse(row.selections_json); } catch { return null; }
}
async function clearAdminState(db, adminId) {
  await db.prepare(`DELETE FROM draft_bets WHERE user_id = ?1`).bind(`admin_state:${adminId}`).run();
}

async function getNodeById(db, id) {
  if (!id || Number(id) === 0) return null;
  return await db.prepare(`SELECT * FROM nodes WHERE id = ?1`).bind(Number(id)).first();
}
async function getChildNodes(db, parentId) {
  if (!parentId || Number(parentId) === 0) {
    return (await db.prepare(`SELECT * FROM nodes WHERE parent_id IS NULL ORDER BY id ASC`).all()).results || [];
  }
  return (await db.prepare(`SELECT * FROM nodes WHERE parent_id = ?1 ORDER BY id ASC`).bind(Number(parentId)).all()).results || [];
}

function mainUserKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "🎯 Crear apuesta", callback_data: "menu:bet:0" }, { text: "💰 Saldo", callback_data: "menu:balance" }],
      [{ text: "➕ Depósito", callback_data: "menu:deposit" }, { text: "➖ Retirada", callback_data: "menu:withdraw" }],
      [{ text: "💸 Transferencias", callback_data: "menu:transfer" }],
      [{ text: "📜 Mis apuestas", callback_data: "menu:mybets" }],
    ],
  };
}
function adminMainKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "🧩 Gestionar botones", callback_data: "adm:nodes:0" }, { text: "💎 Poner fichas", callback_data: "adm:setbal" }],
      [{ text: "🔎 Perfil / Retiros", callback_data: "adm:lookup" }, { text: "🏦 Editar depósito", callback_data: "adm:editdep" }],
      [{ text: "⚖️ Resolver apuestas", callback_data: "adm:bets" }, { text: "📊 Usuarios", callback_data: "adm:users" }],
      [{ text: "🏠 Menú usuario", callback_data: "menu:home" }],
    ],
  };
}

async function tgApi(env, method, body) {
  const resp = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return await resp.json();
}
async function sendText(env, chatId, text, replyMarkup = null) {
  const body = { chat_id: chatId, text, parse_mode: "HTML" };
  if (replyMarkup) body.reply_markup = replyMarkup;
  return await tgApi(env, "sendMessage", body);
}
async function sendPhotoOrText(env, chatId, photoFileId, caption, replyMarkup = null) {
  if (photoFileId) {
    const body = { chat_id: chatId, photo: photoFileId, caption, parse_mode: "HTML" };
    if (replyMarkup) body.reply_markup = replyMarkup;
    const r = await tgApi(env, "sendPhoto", body);
    if (r?.ok) return r;
  }
  return await sendText(env, chatId, caption, replyMarkup);
}
async function answerCb(env, id, text = "", showAlert = false) {
  return await tgApi(env, "answerCallbackQuery", { callback_query_id: id, text, show_alert: showAlert });
}

async function showDepositScreen(env, db, chatId, userId) {
  const depText = await getSetting(db, "deposit_text", DEFAULT_DEPOSIT_TEXT);
  const rows = [];
  if (isAdmin(userId, env)) {
    rows.push([{ text: "✏️ Editar depósito", callback_data: "adm:editdep" }]);
  }
  rows.push([{ text: "💰 Saldo", callback_data: "menu:balance" }, { text: "🏠 Menú", callback_data: "menu:home" }]);
  await sendText(
    env,
    chatId,
    `➕ <b>DEPÓSITO DE FICHAS</b>\n\n${escapeHtml(depText)}\n\n🆔 Tu ID: <code>${userId}</code>`,
    { inline_keyboard: rows }
  );
}

async function showWithdrawScreen(env, db, chatId, userId, username) {
  const u = await ensureUser(db, userId, username);
  const acc = await getWithdrawAccount(db, userId);
  const rows = [];
  if (!acc) {
    const d = await getDraft(db, userId);
    await saveDraft(db, userId, { ...d, mode: "awaiting_withdraw_account" });
    await sendText(
      env,
      chatId,
      `➖ <b>RETIRADA</b>\n💰 Saldo: <b>${fmtMoney(u.balance)} fichas</b>\n\nPrimero escribe tu <b># de cuenta de fichas</b> donde recibirás retiradas:`,
      { inline_keyboard: [[{ text: "🏠 Menú", callback_data: "menu:home" }]] }
    );
    return;
  }
  if (u.balance > 0) {
    rows.push([{ text: "💵 Cifra que desea retirar", callback_data: "wd:ask_amount" }]);
  }
  rows.push([{ text: "✏️ Cambiar cuenta retiro", callback_data: "wd:change_acc" }]);
  rows.push([{ text: "🏠 Menú", callback_data: "menu:home" }]);
  await sendText(
    env,
    chatId,
    `➖ <b>RETIRADA</b>\n💰 Saldo: <b>${fmtMoney(u.balance)} fichas</b>\n🏦 Cuenta registrada: <code>${escapeHtml(acc)}</code>`,
    { inline_keyboard: rows }
  );
}

async function showAdminUserProfile(env, db, chatId, targetQuery) {
  const q = String(targetQuery || "").trim();
  const u = /^\d+$/.test(q)
    ? await db.prepare(`SELECT user_id, username, balance FROM users WHERE user_id=?1`).bind(q).first()
    : await db.prepare(`SELECT user_id, username, balance FROM users WHERE LOWER(username)=LOWER(?1)`).bind(q.startsWith("@") ? q : `@${q}`).first();
  if (!u) {
    await sendText(env, chatId, "⚠️ Usuario no encontrado. Que envíe /start o pon su ID numérico.");
    return;
  }
  const acc = (await getWithdrawAccount(db, u.user_id)) || "Sin cuenta registrada";
  await sendText(
    env,
    chatId,
    `👤 <b>PERFIL USUARIO</b>\n• Usuario: <b>${escapeHtml(u.username || u.user_id)}</b>\n• ID: <code>${u.user_id}</code>\n• Saldo: <b>${fmtMoney(u.balance)} fichas</b>\n• Cuenta retiro: <code>${escapeHtml(acc)}</code>`,
    {
      inline_keyboard: [
        [{ text: "💎 Ajustar fichas", callback_data: `adm:setbal_id:${u.user_id}` }],
        [{ text: "🛠 Panel Admin", callback_data: "adm:home" }],
      ],
    }
  );
}

async function showMainMenu(env, db, chatId, userId, username) {
  const user = await ensureUser(db, userId, username);
  const draft = await getDraft(db, userId);
  const items = Array.isArray(draft.items) ? draft.items : [];
  const odd = calcCombinedOdd(items);
  await sendText(env, chatId,
    `🏆 <b>SPORTPICKS BOT</b>\n👤 ${escapeHtml(user.username)}\n💰 Saldo: <b>${fmtMoney(user.balance)} fichas</b>\n` +
    `🎟 Boleto: <b>${items.length} sel.</b>` + (items.length ? ` | Cuota: <b>@${fmtOdd(odd)}</b>` : "") + `\n\nElige opción:`,
    mainUserKeyboard()
  );
}

async function showBetBuilder(env, db, chatId, userId, username, parentId = 0) {
  const user = await ensureUser(db, userId, username);
  const draft = await getDraft(db, userId);
  const current = await getNodeById(db, parentId);
  const children = await getChildNodes(db, parentId);
  const items = Array.isArray(draft.items) ? draft.items : [];
  const mode = draft.mode === "combo" ? "combo" : "simple";
  const totalOdd = calcCombinedOdd(items);

  let txt = `🎯 <b>CREAR APUESTA</b>\n💰 Saldo: <b>${fmtMoney(user.balance)} fichas</b>\n🔀 Modo: <b>${mode === "combo" ? "Combinada" : "Simple"}</b>\n`;
  if (current) txt += `📌 Sección: <b>${escapeHtml(current.title)}</b>\n`;
  if (!items.length) {
    txt += `🎟 Boleto vacío. Toca una cuota para añadirla.\n`;
  } else {
    txt += `\n<b>🎟 Selecciones (${items.length}):</b>\n`;
    items.forEach((it, i) => { txt += `${i + 1}. ${escapeHtml(it.title)} — <b>@${fmtOdd(it.odd)}</b>\n`; });
    txt += mode === "combo"
      ? `📈 Cuota combinada: <b>@${fmtOdd(totalOdd)}</b>\n`
      : `📌 Cuota simple: <b>@${fmtOdd(items[items.length - 1].odd)}</b>\n`;
  }

  const rows = [];
  for (const ch of children) {
    if (Number(ch.is_open) === 0) rows.push([{ text: `🔒 ${ch.title} (Cerrado)`, callback_data: "noop" }]);
    else if (ch.node_type === "pick") rows.push([{ text: `⚡ ${ch.title} [@${fmtOdd(ch.odd)}]`, callback_data: `pick:add:${ch.id}:${parentId}` }]);
    else rows.push([{ text: `📁 ${ch.title}`, callback_data: `menu:bet:${ch.id}` }]);
  }
  rows.push([
    { text: mode === "combo" ? "✅ Combinada" : "🔀 Combinada", callback_data: `mode:set:combo:${parentId}` },
    { text: mode === "simple" ? "✅ Simple" : "1️⃣ Simple", callback_data: `mode:set:simple:${parentId}` },
  ]);
  if (items.length) {
    rows.push([
      { text: "💵 Apostar", callback_data: `stake:ask:${parentId}` },
      { text: "🗑 Limpiar", callback_data: `draft:clear:${parentId}` },
    ]);
  }
  rows.push(current
    ? [{ text: "⬅️ Atrás", callback_data: `menu:bet:${current.parent_id || 0}` }, { text: "🏠 Menú", callback_data: "menu:home" }]
    : [{ text: "🏠 Menú principal", callback_data: "menu:home" }]
  );
  await sendPhotoOrText(env, chatId, current?.photo_file_id || null, txt, { inline_keyboard: rows });
}

async function showBalanceScreen(env, db, chatId, userId, username) {
  const user = await ensureUser(db, userId, username);
  const p = await db.prepare(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(stake),0) AS staked, COALESCE(SUM(potential_win),0) AS pot
     FROM bets WHERE user_id=?1 AND status='pending'`
  ).bind(String(userId)).first();
  await sendText(env, chatId,
    `💰 <b>TU SALDO</b>\n\n👤 ${escapeHtml(user.username)}\n💵 Disponible: <b>${fmtMoney(user.balance)} fichas</b>\n` +
    `⏳ Pendiente: <b>${fmtMoney(p?.staked || 0)} fichas</b> (${p?.cnt || 0} apuestas)\n🏆 Posible ganancia: <b>${fmtMoney(p?.pot || 0)} fichas</b>`,
    { inline_keyboard: [
      [{ text: "➕ Depósito", callback_data: "menu:deposit" }, { text: "➖ Retirada", callback_data: "menu:withdraw" }],
      [{ text: "💸 Transferencias", callback_data: "menu:transfer" }],
      [{ text: "🏠 Menú principal", callback_data: "menu:home" }],
    ]}
  );
}

async function showAdminPanel(env, db, chatId, adminId) {
  if (!isAdmin(adminId, env)) { await sendText(env, chatId, "⛔ Sin permisos de admin."); return; }
  await clearAdminState(db, adminId);
  const u = await db.prepare(`SELECT COUNT(*) AS c FROM users`).first();
  const n = await db.prepare(`SELECT COUNT(*) AS c FROM nodes`).first();
  const b = await db.prepare(`SELECT COUNT(*) AS c FROM bets WHERE status='pending'`).first();
  await sendText(env, chatId,
    `🛠 <b>PANEL ADMIN</b>\n\n👥 Usuarios: <b>${u?.c || 0}</b> | 🧩 Botones: <b>${n?.c || 0}</b> | ⏳ Pendientes: <b>${b?.c || 0}</b>`,
    adminMainKeyboard()
  );
}

async function showAdminNodes(env, db, chatId, adminId, parentId = 0) {
  if (!isAdmin(adminId, env)) return;
  const current = await getNodeById(db, parentId);
  const children = await getChildNodes(db, parentId);
  let txt = `🧩 <b>BOTONES Y CUOTAS</b>\n`;
  if (current) {
    txt += `📍 <b>${escapeHtml(current.title)}</b> (ID <code>${current.id}</code>) | Cuota: <b>@${fmtOdd(current.odd)}</b> | ` +
           `${Number(current.is_open) === 1 ? "Abierto" : "Cerrado"} | Foto: ${current.photo_file_id ? "✅" : "❌"}\n`;
  } else {
    txt += `📍 <b>Raíz</b>\n`;
  }
  const rows = children.map((ch) => [{
    text: `${ch.node_type === "pick" ? `⚡ [@${fmtOdd(ch.odd)}]` : "📁"} ${ch.title}${Number(ch.is_open) === 1 ? "" : " 🔒"}`,
    callback_data: `adm:node:${ch.id}`,
  }]);
  rows.push([
    { text: "➕ Carpeta/Partido", callback_data: `adm:addnode:folder:${parentId}` },
    { text: "⚡ Botón cuota", callback_data: `adm:addnode:pick:${parentId}` },
  ]);
  if (current) {
    rows.push([
      { text: "✏️ Renombrar", callback_data: `adm:rename:${current.id}` },
      { text: "💹 Cambiar cuota", callback_data: `adm:setodd:${current.id}` },
    ]);
    rows.push([
      { text: "🖼 Subir foto", callback_data: `adm:setphoto:${current.id}` },
      { text: "🗑 Quitar foto", callback_data: `adm:delphoto:${current.id}` },
    ]);
    rows.push([
      { text: Number(current.is_open) === 1 ? "🔒 Cerrar" : "🔓 Abrir", callback_data: `adm:toggle:${current.id}` },
      { text: "❌ Eliminar", callback_data: `adm:delnode:${current.id}` },
    ]);
    rows.push([{ text: "⬅️ Subir", callback_data: `adm:nodes:${current.parent_id || 0}` }]);
  }
  rows.push([{ text: "🛠 Panel Admin", callback_data: "adm:home" }]);
  await sendText(env, chatId, txt, { inline_keyboard: rows });
}

async function handleTextMessage(env, db, msg) {
  const chatId = msg.chat.id;
  const userId = String(msg.from.id);
  const username = msg.from.username || msg.from.first_name || `ID ${userId}`;
  const text = (msg.text || "").trim();
  await ensureUser(db, userId, username);

  if (text.startsWith("/start")) { await clearAdminState(db, userId); await showMainMenu(env, db, chatId, userId, username); return; }
  if (text.startsWith("/admin")) { await showAdminPanel(env, db, chatId, userId); return; }

  if (isAdmin(userId, env)) {
    const st = await getAdminState(db, userId);
    if (st?.step === "edit_deposit") {
      await setSetting(db, "deposit_text", text);
      await clearAdminState(db, userId);
      await sendText(env, chatId, `✅ Depósito actualizado:\n\n${escapeHtml(text)}`, adminMainKeyboard());
      return;
    }
    if (st?.step === "lookup_user") {
      await clearAdminState(db, userId);
      await showAdminUserProfile(env, db, chatId, text);
      return;
    }
    if (st?.step === "add_node_title") {
      const parentVal = Number(st.parentId) > 0 ? Number(st.parentId) : null;
      const nodeType = st.nodeType === "pick" ? "pick" : "folder";
      await db.prepare(`INSERT INTO nodes (parent_id, title, node_type, odd, photo_file_id, is_open) VALUES (?1,?2,?3,?4,NULL,1)`)
        .bind(parentVal, text, nodeType, nodeType === "pick" ? DEFAULT_ODD : 1.0).run();
      await clearAdminState(db, userId);
      await sendText(env, chatId, `✅ Creado: <b>${escapeHtml(text)}</b>`);
      await showAdminNodes(env, db, chatId, userId, Number(st.parentId) || 0);
      return;
    }
    if (st?.step === "rename_node") {
      await db.prepare(`UPDATE nodes SET title=?1 WHERE id=?2`).bind(text, Number(st.nodeId)).run();
      await clearAdminState(db, userId);
      await sendText(env, chatId, `✅ Renombrado a <b>${escapeHtml(text)}</b>`);
      await showAdminNodes(env, db, chatId, userId, Number(st.nodeId));
      return;
    }
    if (st?.step === "set_odd") {
      const odd = Number(text.replace(",", "."));
      if (!Number.isFinite(odd) || odd <= 1) { await sendText(env, chatId, "⚠️ Cuota > 1 (ej. <code>1.90</code>):"); return; }
      await db.prepare(`UPDATE nodes SET odd=?1, node_type='pick' WHERE id=?2`).bind(roundOdd(odd), Number(st.nodeId)).run();
      await clearAdminState(db, userId);
      await sendText(env, chatId, `✅ Cuota: <b>@${fmtOdd(odd
