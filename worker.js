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
      await sendText(env, chatId, `✅ Cuota: <b>@${fmtOdd(odd)}</b>`);
      await showAdminNodes(env, db, chatId, userId, Number(st.nodeId));
      return;
    }
    if (st?.step === "setbal_target") {
      const u = /^\d+$/.test(text)
        ? await db.prepare(`SELECT user_id, username, balance FROM users WHERE user_id=?1`).bind(text).first()
        : await db.prepare(`SELECT user_id, username, balance FROM users WHERE LOWER(username)=LOWER(?1)`).bind(text.startsWith("@") ? text : `@${text}`).first();
      if (!u) { await sendText(env, chatId, "⚠️ Usuario no encontrado. Que envíe /start o pon su ID numérico."); return; }
      await setAdminState(db, userId, { step: "setbal_amount", targetUserId: String(u.user_id) });
      await sendText(env, chatId, `💎 <b>${escapeHtml(u.username || u.user_id)}</b> (Saldo: <b>${fmtMoney(u.balance)}</b>)\nEscribe fichas a sumar (o <code>-20</code> para restar):`);
      return;
    }
    if (st?.step === "setbal_amount") {
      const delta = Number(text.replace(",", "."));
      if (!Number.isFinite(delta) || delta === 0) { await sendText(env, chatId, "⚠️ Número distinto de 0:"); return; }
      const u = await db.prepare(`SELECT user_id, username, balance FROM users WHERE user_id=?1`).bind(String(st.targetUserId)).first();
      if (!u) { await clearAdminState(db, userId); return; }
      const newBal = Math.max(0, roundMoney(Number(u.balance || 0) + delta));
      await db.prepare(`UPDATE users SET balance=?1 WHERE user_id=?2`).bind(newBal, String(u.user_id)).run();
      await clearAdminState(db, userId);
      await sendText(env, chatId, `✅ Nuevo saldo de <b>${escapeHtml(u.username || u.user_id)}</b>: <b>${fmtMoney(newBal)} fichas</b>`, adminMainKeyboard());
      try { await sendText(env, Number(u.user_id), `💎 Ajuste de saldo (${delta > 0 ? `+${fmtMoney(delta)}` : fmtMoney(delta)}): ahora tienes <b>${fmtMoney(newBal)} fichas</b>.`); } catch {}
      return;
    }
  }

  const draft = await getDraft(db, userId);
  if (draft.mode === "awaiting_withdraw_account") {
    if (text.length < 2) { await sendText(env, chatId, "⚠️ Escribe una cuenta válida:"); return; }
    await setWithdrawAccount(db, userId, text);
    await saveDraft(db, userId, { ...draft, mode: "simple", withdrawAccount: text });
    await sendText(env, chatId, `✅ Cuenta de retiro guardada: <code>${escapeHtml(text)}</code>`);
    await showWithdrawScreen(env, db, chatId, userId, username);
    return;
  }

  if (draft.mode === "awaiting_stake") {
    const stake = Number(text.replace(",", "."));
    const u = await ensureUser(db, userId, username);
    if (!Number.isFinite(stake) || stake <= 0) { await sendText(env, chatId, "⚠️ Importe > 0:"); return; }
    if (stake > u.balance) { await sendText(env, chatId, `❌ Saldo insuficiente (tienes <b>${fmtMoney(u.balance)}</b>).`); return; }
    const items = Array.isArray(draft.items) ? draft.items : [];
    if (!items.length) { await saveDraft(db, userId, { mode: "simple", items: [] }); await showMainMenu(env, db, chatId, userId, username); return; }
    const isCombo = draft.prevMode === "combo" && items.length > 1;
    const betItems = isCombo ? items : [items[items.length - 1]];
    const totalOdd = calcCombinedOdd(betItems);
    const pot = roundMoney(stake * totalOdd);
    const rem = roundMoney(u.balance - stake);
    await db.prepare(`UPDATE users SET balance=?1 WHERE user_id=?2`).bind(rem, userId).run();
    await db.prepare(`INSERT INTO bets (user_id, selections_json, stake, total_odd, potential_win, status, created_at) VALUES (?1,?2,?3,?4,?5,'pending',?6)`)
      .bind(userId, JSON.stringify({ type: isCombo ? "combo" : "simple", items: betItems }), stake, totalOdd, pot, new Date().toISOString()).run();
    await saveDraft(db, userId, { ...draft, mode: draft.prevMode === "combo" ? "combo" : "simple", items: [] });
    await sendText(env, chatId,
      `✅ <b>APUESTA (${isCombo ? "COMBINADA" : "SIMPLE"})</b>\n` +
      betItems.map((x, i) => `${i + 1}. ${escapeHtml(x.title)} (@${fmtOdd(x.odd)})`).join("\n") +
      `\n💵 Stake: <b>${fmtMoney(stake)}</b> | Cuota: <b>@${fmtOdd(totalOdd)}</b>\n🏆 Posible ganancia: <b>${fmtMoney(pot)} fichas</b>\n💰 Saldo restante: <b>${fmtMoney(rem)} fichas</b>`,
      mainUserKeyboard()
    );
    return;
  }

  if (draft.mode === "awaiting_transfer_target") {
    const rec = /^\d+$/.test(text)
      ? await db.prepare(`SELECT user_id, username, balance FROM users WHERE user_id=?1`).bind(text).first()
      : await db.prepare(`SELECT user_id, username, balance FROM users WHERE LOWER(username)=LOWER(?1)`).bind(text.startsWith("@") ? text : `@${text}`).first();
    if (!rec) { await sendText(env, chatId, "⚠️ No encontrado. Debe haber usado /start. Escribe @usuario o ID:"); return; }
    if (String(rec.user_id) === userId) { await sendText(env, chatId, "⚠️ No puedes enviarte a ti mismo:"); return; }
    await saveDraft(db, userId, { ...draft, mode: "awaiting_transfer_amount", transferToId: String(rec.user_id), transferToName: rec.username || `ID ${rec.user_id}` });
    await sendText(env, chatId, `💸 Destinatario: <b>${escapeHtml(rec.username || rec.user_id)}</b>\n¿Cuántas fichas transferir?`);
    return;
  }

  if (draft.mode === "awaiting_transfer_amount") {
    const amt = Number(text.replace(",", "."));
    const sender = await ensureUser(db, userId, username);
    if (!Number.isFinite(amt) || amt <= 0) { await sendText(env, chatId, "⚠️ Cantidad > 0:"); return; }
    if (amt > sender.balance) { await sendText(env, chatId, `❌ Saldo insuficiente (tienes <b>${fmtMoney(sender.balance)}</b>).`); return; }
    const toId = String(draft.transferToId);
    const rec = await ensureUser(db, toId, null);
    const newS = roundMoney(sender.balance - amt);
    const newR = roundMoney(rec.balance + amt);
    await db.prepare(`UPDATE users SET balance=?1 WHERE user_id=?2`).bind(newS, userId).run();
    await db.prepare(`UPDATE users SET balance=?1 WHERE user_id=?2`).bind(newR, toId).run();
    await saveDraft(db, userId, { ...draft, mode: "simple", items: [] });
    await sendText(env, chatId, `✅ Enviaste <b>${fmtMoney(amt)} fichas</b> a <b>${escapeHtml(draft.transferToName)}</b>.\n💰 Nuevo saldo: <b>${fmtMoney(newS)} fichas</b>`, mainUserKeyboard());
    try { await sendText(env, Number(toId), `💸 Recibiste <b>${fmtMoney(amt)} fichas</b> de <b>${escapeHtml(sender.username)}</b>.\n💰 Nuevo saldo: <b>${fmtMoney(newR)} fichas</b>`); } catch {}
    return;
  }

  if (draft.mode === "awaiting_withdraw_amount") {
    const amt = Number(text.replace(",", "."));
    const u = await ensureUser(db, userId, username);
    const acc = await getWithdrawAccount(db, userId);
    if (!acc) {
      await saveDraft(db, userId, { ...draft, mode: "awaiting_withdraw_account" });
      await sendText(env, chatId, "⚠️ Primero escribe tu <b># de cuenta de fichas</b> para retiradas:");
      return;
    }
    if (!Number.isFinite(amt) || amt <= 0) { await sendText(env, chatId, "⚠️ Cantidad > 0:"); return; }
    if (amt > u.balance) { await sendText(env, chatId, `❌ Máximo disponible: <b>${fmtMoney(u.balance)}</b>.`); return; }
    const newBal = roundMoney(u.balance - amt);
    await db.prepare(`UPDATE users SET balance=?1 WHERE user_id=?2`).bind(newBal, userId).run();
    const wdId = await createWithdrawalRecord(db, userId, amt, acc);
    await saveDraft(db, userId, { ...draft, mode: "simple", items: [] });
    await sendText(env, chatId, `✅ Ticket <b>#${wdId}</b> creado por <b>${fmtMoney(amt)} fichas</b> a <code>${escapeHtml(acc)}</code>.\n💰 Nuevo saldo: <b>${fmtMoney(newBal)} fichas</b>`, mainUserKeyboard());
    for (const aid of parseAdminIds(env)) {
      try {
        await sendText(
          env,
          Number(aid),
          `🎫 <b>TICKET RETIRADA #${wdId}</b>\n👤 Usuario: <b>${escapeHtml(u.username)}</b> (<code>${userId}</code>)\n💵 Cifra: <b>${fmtMoney(amt)} fichas</b>\n🏦 Cuenta: <code>${escapeHtml(acc)}</code>\n💰 Resto: <b>${fmtMoney(newBal)}</b>`,
          {
            inline_keyboard: [[
              { text: "✅ Pagada", callback_data: `adm:wd_paid:${wdId}` },
              { text: "↩️ Reembolsar", callback_data: `adm:wd_refund:${wdId}` },
            ]],
          }
        );
      } catch {}
    }
    return;
  }

  await showMainMenu(env, db, chatId, userId, username);
}

async function handlePhotoMessage(env, db, msg) {
  const userId = String(msg.from.id);
  if (!isAdmin(userId, env)) return;
  const st = await getAdminState(db, userId);
  if (st?.step === "set_photo" && msg.photo?.length) {
    const fileId = msg.photo[msg.photo.length - 1].file_id;
    await db.prepare(`UPDATE nodes SET photo_file_id=?1 WHERE id=?2`).bind(fileId, Number(st.nodeId)).run();
    await clearAdminState(db, userId);
    await sendText(env, msg.chat.id, "✅ Foto guardada.");
    await showAdminNodes(env, db, msg.chat.id, userId, Number(st.nodeId));
  }
}

async function handleCallbackQuery(env, db, cq) {
  const cqId = cq.id;
  const chatId = cq.message.chat.id;
  const userId = String(cq.from.id);
  const username = cq.from.username || cq.from.first_name || `ID ${userId}`;
  const data = cq.data || "";
  await ensureUser(db, userId, username);

  if (data === "noop") { await answerCb(env, cqId, "Cerrado."); return; }
  if (data === "menu:home") { await answerCb(env, cqId); await showMainMenu(env, db, chatId, userId, username); return; }
  if (data.startsWith("menu:bet:")) { await answerCb(env, cqId); await showBetBuilder(env, db, chatId, userId, username, Number(data.split(":")[2] || 0)); return; }
  if (data === "menu:balance") { await answerCb(env, cqId); await showBalanceScreen(env, db, chatId, userId, username); return; }
  if (data === "menu:deposit") { await answerCb(env, cqId); await showDepositScreen(env, db, chatId, userId); return; }
  if (data === "menu:withdraw") { await answerCb(env, cqId); await showWithdrawScreen(env, db, chatId, userId, username); return; }
  if (data === "wd:change_acc") {
    const d = await getDraft(db, userId);
    await saveDraft(db, userId, { ...d, mode: "awaiting_withdraw_account" });
    await answerCb(env, cqId);
    await sendText(env, chatId, "✏️ Escribe tu nuevo <b># de cuenta de fichas</b> para retiradas:");
    return;
  }
  if (data === "wd:ask_amount") {
    const u = await ensureUser(db, userId, username);
    if (u.balance <= 0) { await answerCb(env, cqId, "Sin saldo.", true); return; }
    const d = await getDraft(db, userId);
    await saveDraft(db, userId, { ...d, mode: "awaiting_withdraw_amount" });
    await answerCb(env, cqId);
    await sendText(env, chatId, `💵 Saldo: <b>${fmtMoney(u.balance)} fichas</b>\nEscribe la cifra que deseas retirar:`);
    return;
  }
  if (data === "menu:transfer") {
    const u = await ensureUser(db, userId, username);
    if (u.balance <= 0) { await answerCb(env, cqId, "Sin saldo.", true); return; }
    const d = await getDraft(db, userId);
    await saveDraft(db, userId, { ...d, mode: "awaiting_transfer_target" });
    await answerCb(env, cqId);
    await sendText(env, chatId, `💸 Saldo: <b>${fmtMoney(u.balance)} fichas</b>\nEscribe @usuario o ID de destino:`);
    return;
  }
  if (data === "menu:mybets") {
    await answerCb(env, cqId);
    const rows = (await db.prepare(`SELECT * FROM bets WHERE user_id=?1 ORDER BY id DESC LIMIT 6`).bind(userId).all()).results || [];
    if (!rows.length) { await sendText(env, chatId, "📜 Sin apuestas aún.", mainUserKeyboard()); return; }
    const out = rows.map((b) => `#${b.id} [<b>${String(b.status).toUpperCase()}</b>] Stake: <b>${fmtMoney(b.stake)}</b> @<b>${fmtOdd(b.total_odd)}</b> → Posible: <b>${fmtMoney(b.potential_win)}</b>`).join("\n");
    await sendText(env, chatId, `📜 <b>MIS APUESTAS</b>\n\n${out}`, mainUserKeyboard());
    return;
  }
  if (data.startsWith("pick:add:")) {
    const [, , nid, pid] = data.split(":");
    const node = await getNodeById(db, Number(nid));
    if (!node || Number(node.is_open) === 0) { await answerCb(env, cqId, "No disponible.", true); return; }
    const d = await getDraft(db, userId);
    const mode = d.mode === "combo" ? "combo" : "simple";
    const item = { id: Number(node.id), title: String(node.title), odd: roundOdd(node.odd || DEFAULT_ODD) };
    const nextItems = mode === "combo" ? [...(d.items || []), item] : [item];
    await saveDraft(db, userId, { ...d, mode, items: nextItems });
    await answerCb(env, cqId, `+ ${node.title} (@${fmtOdd(item.odd)})`);
    await showBetBuilder(env, db, chatId, userId, username, Number(pid || 0));
    return;
  }
  if (data.startsWith("mode:set:")) {
    const [, , newMode, pid] = data.split(":");
    const d = await getDraft(db, userId);
    const items = newMode === "simple" && (d.items || []).length > 1 ? [d.items[d.items.length - 1]] : (d.items || []);
    await saveDraft(db, userId, { ...d, mode: newMode === "combo" ? "combo" : "simple", items });
    await answerCb(env, cqId, `Modo: ${newMode === "combo" ? "Combinada" : "Simple"}`);
    await showBetBuilder(env, db, chatId, userId, username, Number(pid || 0));
    return;
  }
  if (data.startsWith("draft:clear:")) {
    const pid = Number(data.split(":")[2] || 0);
    const d = await getDraft(db, userId);
    await saveDraft(db, userId, { ...d, mode: d.mode === "combo" ? "combo" : "simple", items: [] });
    await answerCb(env, cqId, "Boleto limpio.");
    await showBetBuilder(env, db, chatId, userId, username, pid);
    return;
  }
  if (data.startsWith("stake:ask:")) {
    const d = await getDraft(db, userId);
    const u = await ensureUser(db, userId, username);
    if (!d.items?.length) { await answerCb(env, cqId, "Añade una cuota primero.", true); return; }
    const isCombo = d.mode === "combo" && d.items.length > 1;
    const odd = calcCombinedOdd(isCombo ? d.items : [d.items[d.items.length - 1]]);
    await saveDraft(db, userId, { ...d, mode: "awaiting_stake", prevMode: d.mode === "combo" ? "combo" : "simple", items: d.items });
    await answerCb(env, cqId);
    await sendText(env, chatId, `💵 Saldo: <b>${fmtMoney(u.balance)}</b> | Cuota: <b>@${fmtOdd(odd)}</b>\nEscribe cuántas fichas apuestas:`);
    return;
  }

  if (data.startsWith("adm:")) {
    if (!isAdmin(userId, env)) { await answerCb(env, cqId, "Solo admin.", true); return; }
    const parts = data.split(":");
    if (data === "adm:home") { await answerCb(env, cqId); await showAdminPanel(env, db, chatId, userId); return; }
    if (data === "adm:editdep") {
      const cur = await getSetting(db, "deposit_text", DEFAULT_DEPOSIT_TEXT);
      await setAdminState(db, userId, { step: "edit_deposit" });
      await answerCb(env, cqId);
      await sendText(env, chatId, `🏦 Texto actual:\n<code>${escapeHtml(cur)}</code>\n\nEscribe el nuevo texto de depósito:`);
      return;
    }
    if (data === "adm:lookup") {
      await setAdminState(db, userId, { step: "lookup_user" });
      await answerCb(env, cqId);
      await sendText(env, chatId, "🔎 Escribe el # de ID o @usuario:");
      return;
    }
    if (data.startsWith("adm:setbal_id:")) {
      const targetId = String(parts[2]);
      const u = await db.prepare(`SELECT user_id, username, balance FROM users WHERE user_id=?1`).bind(targetId).first();
      if (!u) { await answerCb(env, cqId, "No encontrado.", true); return; }
      await setAdminState(db, userId, { step: "setbal_amount", targetUserId: String(u.user_id) });
      await answerCb(env, cqId);
      await sendText(env, chatId, `💎 <b>${escapeHtml(u.username || u.user_id)}</b> (Saldo: <b>${fmtMoney(u.balance)}</b>)\nEscribe fichas a sumar (o <code>-20</code> para restar):`);
      return;
    }
    if (data.startsWith("adm:wd_paid:")) {
      const wdId = Number(parts[2]);
      const rec = await getWithdrawalRecord(db, wdId);
      if (!rec || rec.status !== "pending") { await answerCb(env, cqId, "Ya gestionado.", true); return; }
      await updateWithdrawalStatus(db, wdId, "paid");
      await answerCb(env, cqId, "Marcada como pagada.");
      await sendText(env, chatId, `✅ Ticket <b>#${wdId}</b> marcado como <b>PAGADA</b>.`);
      try { await sendText(env, Number(rec.user_id), `✅ Tu retirada <b>#${wdId}</b> de <b>${fmtMoney(rec.amount)} fichas</b> fue enviada a <code>${escapeHtml(rec.account)}</code>.`); } catch {}
      return;
    }
    if (data.startsWith("adm:wd_refund:")) {
      const wdId = Number(parts[2]);
      const rec = await getWithdrawalRecord(db, wdId);
      if (!rec || rec.status !== "pending") { await answerCb(env, cqId, "Ya gestionado.", true); return; }
      await updateWithdrawalStatus(db, wdId, "refunded");
      const u = await db.prepare(`SELECT balance FROM users WHERE user_id=?1`).bind(String(rec.user_id)).first();
      const newBal = roundMoney(Number(u?.balance || 0) + Number(rec.amount || 0));
      await db.prepare(`UPDATE users SET balance=?1 WHERE user_id=?2`).bind(newBal, String(rec.user_id)).run();
      await answerCb(env, cqId, "Reembolsada.");
      await sendText(env, chatId, `↩️ Ticket <b>#${wdId}</b> reembolsado. Saldo de <code>${rec.user_id}</code>: <b>${fmtMoney(newBal)}</b>.`);
      try { await sendText(env, Number(rec.user_id), `↩️ Retirada <b>#${wdId}</b> cancelada: se devolvieron <b>${fmtMoney(rec.amount)} fichas</b>. Saldo: <b>${fmtMoney(newBal)}</b>.`); } catch {}
      return;
    }
    if (data.startsWith("adm:nodes:")) { await answerCb(env, cqId); await showAdminNodes(env, db, chatId, userId, Number(parts[2] || 0)); return; }
    if (data.startsWith("adm:node:")) { await answerCb(env, cqId); await showAdminNodes(env, db, chatId, userId, Number(parts[2] || 0)); return; }
    if (data.startsWith("adm:addnode:")) {
      await setAdminState(db, userId, { step: "add_node_title", nodeType: parts[2] === "pick" ? "pick" : "folder", parentId: Number(parts[3] || 0) });
      await answerCb(env, cqId);
      await sendText(env, chatId, "✍️ Escribe el nombre del botón:");
      return;
    }
    if (data.startsWith("adm:rename:")) {
      await setAdminState(db, userId, { step: "rename_node", nodeId: Number(parts[2]) });
      await answerCb(env, cqId);
      await sendText(env, chatId, "✏️ Nuevo nombre:");
      return;
    }
    if (data.startsWith("adm:setodd:")) {
      await setAdminState(db, userId, { step: "set_odd", nodeId: Number(parts[2]) });
      await answerCb(env, cqId);
      await sendText(env, chatId, "💹 Nueva cuota (ej. <code>1.95</code>):");
      return;
    }
    if (data.startsWith("adm:setphoto:")) {
      await setAdminState(db, userId, { step: "set_photo", nodeId: Number(parts[2]) });
      await answerCb(env, cqId);
      await sendText(env, chatId, "🖼 Envía la foto/captura ahora:");
      return;
    }
    if (data.startsWith("adm:delphoto:")) {
      await db.prepare(`UPDATE nodes SET photo_file_id=NULL WHERE id=?1`).bind(Number(parts[2])).run();
      await answerCb(env, cqId, "Foto quitada.");
      await showAdminNodes(env, db, chatId, userId, Number(parts[2]));
      return;
    }
    if (data.startsWith("adm:toggle:")) {
      const n = await getNodeById(db, Number(parts[2]));
      if (n) await db.prepare(`UPDATE nodes SET is_open=?1 WHERE id=?2`).bind(Number(n.is_open) === 1 ? 0 : 1, Number(n.id)).run();
      await answerCb(env, cqId, "Actualizado.");
      await showAdminNodes(env, db, chatId, userId, Number(parts[2]));
      return;
    }
    if (data.startsWith("adm:delnode:")) {
      const n = await getNodeById(db, Number(parts[2]));
      const pid = n?.parent_id || 0;
      await db.prepare(`DELETE FROM nodes WHERE id=?1 OR parent_id=?1`).bind(Number(parts[2])).run();
      await answerCb(env, cqId, "Eliminado.");
      await showAdminNodes(env, db, chatId, userId, Number(pid));
      return;
    }
    if (data === "adm:setbal") {
      await setAdminState(db, userId, { step: "setbal_target" });
      await answerCb(env, cqId);
      await sendText(env, chatId, "💎 Escribe @usuario o ID numérico:");
      return;
    }
    if (data === "adm:users") {
      await answerCb(env, cqId);
      const list = (await db.prepare(`SELECT user_id, username, balance FROM users ORDER BY balance DESC LIMIT 20`).all()).results || [];
      await sendText(env, chatId, "👥 <b>USUARIOS</b>\n\n" + (list.map((u) => `• <b>${escapeHtml(u.username || u.user_id)}</b> (<code>${u.user_id}</code>): <b>${fmtMoney(u.balance)}</b>`).join("\n") || "Vacío"), adminMainKeyboard());
      return;
    }
    if (data === "adm:bets") {
      await answerCb(env, cqId);
      const pending = (await db.prepare(`SELECT * FROM bets WHERE status='pending' ORDER BY id ASC LIMIT 8`).all()).results || [];
      if (!pending.length) { await sendText(env, chatId, "✅ Sin apuestas pendientes.", adminMainKeyboard()); return; }
      for (const b of pending) {
        await sendText(env, chatId, `⏳ #${b.id} | ID <code>${b.user_id}</code> | Stake: <b>${fmtMoney(b.stake)}</b> @<b>${fmtOdd(b.total_odd)}</b> | Posible: <b>${fmtMoney(b.potential_win)}</b>`, {
          inline_keyboard: [[
            { text: "✅ Ganada", callback_data: `adm:settle:${b.id}:won` },
            { text: "❌ Perdida", callback_data: `adm:settle:${b.id}:lost` },
            { text: "↩️ Anular", callback_data: `adm:settle:${b.id}:void` },
          ]],
        });
      }
      return;
    }
    if (data.startsWith("adm:settle:")) {
      const betId = Number(parts[2]);
      const outcome = parts[3];
      const bet = await db.prepare(`SELECT * FROM bets WHERE id=?1`).bind(betId).first();
      if (!bet || bet.status !== "pending") { await answerCb(env, cqId, "Ya resuelta.", true); return; }
      await db.prepare(`UPDATE bets SET status=?1 WHERE id=?2`).bind(outcome, betId).run();
      const u = await db.prepare(`SELECT balance FROM users WHERE user_id=?1`).bind(String(bet.user_id)).first();
      const credit = outcome === "won" ? roundMoney(bet.potential_win) : (outcome === "void" ? roundMoney(bet.stake) : 0);
      const newBal = roundMoney(Number(u?.balance || 0) + credit);
      if (credit > 0) await db.prepare(`UPDATE users SET balance=?1 WHERE user_id=?2`).bind(newBal, String(bet.user_id)).run();
      await answerCb(env, cqId, "Resuelta.");
      await sendText(env, chatId, `✅ Apuesta #${betId} → <b>${outcome.toUpperCase()}</b>.`);
      try { await sendText(env, Number(bet.user_id), `📣 Apuesta #${betId}: <b>${outcome.toUpperCase()}</b>. Saldo: <b>${fmtMoney(newBal)} fichas</b>.`); } catch {}
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const db = env.DB;
    if (!db) return new Response("Falta binding DB", { status: 500 });
    if (request.method === "GET") {
      if (url.pathname === "/setup-webhook") {
        const res = await tgApi(env, "setWebhook", { url: `${url.origin}/webhook` });
        return new Response(JSON.stringify(res, null, 2), { headers: { "Content-Type": "application/json" } });
      }
      return new Response("SportPicks Bot Worker activo.", { status: 200 });
    }
    if (request.method === "POST") {
      try {
        const update = await request.json();
        if (update.message?.photo?.length) await handlePhotoMessage(env, db, update.message);
        else if (update.message?.text) await handleTextMessage(env, db, update.message);
        else if (update.callback_query) await handleCallbackQuery(env, db, update.callback_query);
      } catch (e) { console.error(e); }
      return new Response("OK", { status: 200 });
    }
    return new Response("Method Not Allowed", { status: 405 });
  },
};
