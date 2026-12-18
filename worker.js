const DEFAULT_ODD = 1.85;
const DEFAULT_DEPOSIT_TEXT =
  "Deposita tus fichas en:\n• Cuenta 1: (edita esto desde el bot)\n• Cuenta 2: (opcional)";
const DEFAULT_TICKETS_CHANNEL = "-1005685468299";
const DEFAULT_WINNERS_CHANNEL = "-1005977157418";

const DEFAULT_LIMITS = {
  min_deposit_cup: 500,
  max_deposit_cup: 500000,
  min_deposit_fx: 10,
  max_deposit_fx: 5000,
  min_withdraw_cup: 500,
  max_withdraw_cup: 500000,
  min_withdraw_fx: 10,
  max_withdraw_fx: 5000,
  min_bet: 250,
  max_bet_simple: 50000,
  max_bet_combo: 20000,
  min_combo_legs: 2,
};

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
function secureRandom() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return arr[0] / 4294967296;
}
function normalizeCurrency(raw) {
  const c = String(raw || "CUP").trim().toUpperCase();
  if (c === "EUR" || c === "€") return "EUR";
  if (c === "USD" || c === "$") return "USD";
  return "CUP";
}
function parseKickoffTs(val) {
  if (!val) return null;
  if (typeof val === "number" && Number.isFinite(val)) return val > 1e12 ? Math.floor(val / 1000) : val;
  const s = String(val).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n > 1e12 ? Math.floor(n / 1000) : n;
  }
  const iso = s.includes("T") ? s : s.replace(" ", "T") + "Z";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

async function getSettingRow(db, key, fallbackValue, fallbackEnabled = 1) {
  try {
    const row = await db.prepare(`SELECT value, enabled FROM bot_settings WHERE key=?1`).bind(key).first();
    if (row) {
      return { value: String(row.value ?? fallbackValue), enabled: Number(row.enabled ?? 1) === 1 };
    }
  } catch {}
  try {
    const row = await db.prepare(`SELECT value FROM app_settings WHERE key=?1`).bind(key).first();
    if (row) return { value: String(row.value ?? fallbackValue), enabled: true };
  } catch {}
  return { value: String(fallbackValue), enabled: Boolean(fallbackEnabled) };
}

async function getSetting(db, key, fallback = "") {
  const row = await getSettingRow(db, key, fallback, 1);
  return row.enabled ? row.value : fallback;
}

async function setSetting(db, key, value, enabled = 1) {
  try {
    await db.prepare(
      `INSERT INTO bot_settings (key, value, enabled, updated_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(key) DO UPDATE SET value=?2, enabled=?3, updated_at=?4`
    ).bind(key, String(value), Number(enabled) ? 1 : 0, new Date().toISOString()).run();
  } catch {}
  try {
    await db.prepare(
      `INSERT INTO app_settings (key, value) VALUES (?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value=?2`
    ).bind(key, String(value)).run();
  } catch {}
}

async function getLimitsConfig(db) {
  const out = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    const row = await getSettingRow(db, key, String(DEFAULT_LIMITS[key]), 1);
    const val = Number(String(row.value || "").replace(",", "."));
    if (row.enabled && Number.isFinite(val) && val > 0) out[key] = val;
  }
  return out;
}

function validateCashAmount(limits, reqType, currency, amount) {
  const c = normalizeCurrency(currency);
  const isFx = c === "EUR" || c === "USD";
  const isWithdraw = String(reqType).toUpperCase().includes("WITHDRAW") || String(reqType).toUpperCase().includes("RET");
  const min = isWithdraw
    ? (isFx ? limits.min_withdraw_fx : limits.min_withdraw_cup)
    : (isFx ? limits.min_deposit_fx : limits.min_deposit_cup);
  const max = isWithdraw
    ? (isFx ? limits.max_withdraw_fx : limits.max_withdraw_cup)
    : (isFx ? limits.max_deposit_fx : limits.max_deposit_cup);

  if (!Number.isFinite(amount) || amount < min) {
    return { ok: false, reason: `Mínimo ${fmtMoney(min)} ${c}.` };
  }
  if (amount > max) {
    return { ok: false, reason: `Máximo ${fmtMoney(max)} ${c}.` };
  }
  return { ok: true, currency: c, min, max };
}

async function validateBetStake(db, stake, isCombo, legsCount = 1) {
  const limits = await getLimitsConfig(db);
  if (!Number.isFinite(stake) || stake < limits.min_bet) {
    return { ok: false, reason: `⚠️ Apuesta mínima: <b>${fmtMoney(limits.min_bet)} fichas</b>.` };
  }
  if (isCombo) {
    if (legsCount < limits.min_combo_legs) {
      return { ok: false, reason: `⚠️ Mínimo de combinada: <b>${limits.min_combo_legs}</b> selecciones.` };
    }
    if (stake > limits.max_bet_combo) {
      return { ok: false, reason: `⚠️ Máximo combinada: <b>${fmtMoney(limits.max_bet_combo)} fichas</b>.` };
    }
  } else if (stake > limits.max_bet_simple) {
    return { ok: false, reason: `⚠️ Máximo sencilla: <b>${fmtMoney(limits.max_bet_simple)} fichas</b>.` };
  }
  return { ok: true, limits };
}

async function hasPriorFxDeposit(db, userId, currency) {
  const c = normalizeCurrency(currency);
  try {
    const r = await db.prepare(
      `SELECT id FROM cash_requests WHERE user_id=?1 AND UPPER(req_type) LIKE '%DEP%' AND UPPER(currency)=?2 AND status='APPROVED' LIMIT 1`
    ).bind(String(userId), c).first();
    if (r) return true;
  } catch {}
  try {
    const r = await db.prepare(
      `SELECT id FROM ledger WHERE user_id=?1 AND ref_type='deposit' AND note LIKE ?2 LIMIT 1`
    ).bind(String(userId), `%${c}%`).first();
    if (r) return true;
  } catch {}
  return false;
}

async function writeLedger(db, entry) {
  try {
    await db.prepare(
      `INSERT INTO ledger (user_id, ref_type, ref_id, delta_balance, stake_amount, gross_amount, net_profit, note, created_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)`
    ).bind(
      String(entry.userId),
      String(entry.refType),
      entry.refId != null ? String(entry.refId) : null,
      roundMoney(entry.deltaBalance || 0),
      roundMoney(entry.stakeAmount || 0),
      roundMoney(entry.grossAmount || 0),
      roundMoney(entry.netProfit || 0),
      entry.note || "",
      new Date().toISOString()
    ).run();
  } catch (e) { console.error("ledger error:", e); }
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
  try { await db.prepare(`UPDATE users SET withdraw_account=?1 WHERE user_id=?2`).bind(clean, uid).run(); } catch {}
  const draft = await getDraft(db, uid);
  await saveDraft(db, uid, { ...draft, withdrawAccount: clean });
}

async function createWithdrawalRecord(db, userId, amount, account, currency = "CUP") {
  const now = new Date().toISOString();
  const c = normalizeCurrency(currency);
  try {
    const res = await db.prepare(
      `INSERT INTO withdrawals (user_id, amount, account, status, created_at) VALUES (?1, ?2, ?3, 'pending', ?4)`
    ).bind(String(userId), amount, `${account} (${c})`, now).run();
    if (res?.meta?.last_row_id) return Number(res.meta.last_row_id);
  } catch {}
  const id = Date.now();
  await saveDraft(db, `wd:${id}`, { id, user_id: String(userId), amount, account, currency: c, status: "pending", created_at: now });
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
  try { await db.prepare(`UPDATE withdrawals SET status=?1 WHERE id=?2`).bind(status, Number(wdId)).run(); } catch {}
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
      slipReturnMatchId: p.slipReturnMatchId || 0,
      cashCurrency: p.cashCurrency || "CUP",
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
  const orderClause = `ORDER BY COALESCE(sort_order, id) ASC, id ASC`;
  try {
    if (!parentId || Number(parentId) === 0) {
      return (await db.prepare(`SELECT * FROM nodes WHERE parent_id IS NULL ${orderClause}`).all()).results || [];
    }
    return (await db.prepare(`SELECT * FROM nodes WHERE parent_id = ?1 ${orderClause}`).bind(Number(parentId)).all()).results || [];
  } catch {
    if (!parentId || Number(parentId) === 0) {
      return (await db.prepare(`SELECT * FROM nodes WHERE parent_id IS NULL ORDER BY id ASC`).all()).results || [];
    }
    return (await db.prepare(`SELECT * FROM nodes WHERE parent_id = ?1 ORDER BY id ASC`).bind(Number(parentId)).all()).results || [];
  }
}

async function moveNodeOrder(db, nodeId, direction) {
  const node = await getNodeById(db, nodeId);
  if (!node) return false;
  const siblings = await getChildNodes(db, node.parent_id || 0);
  const idx = siblings.findIndex((s) => Number(s.id) === Number(node.id));
  if (idx < 0) return false;
  const swapIdx = direction === "up" ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= siblings.length) return false;

  try {
    for (let i = 0; i < siblings.length; i++) {
      await db.prepare(`UPDATE nodes SET sort_order=?1 WHERE id=?2`).bind(i + 1, Number(siblings[i].id)).run();
    }
    const a = siblings[idx];
    const b = siblings[swapIdx];
    await db.batch([
      db.prepare(`UPDATE nodes SET sort_order=?1 WHERE id=?2`).bind(swapIdx + 1, Number(a.id)),
      db.prepare(`UPDATE nodes SET sort_order=?1 WHERE id=?2`).bind(idx + 1, Number(b.id)),
    ]);
    return true;
  } catch {
    return false;
  }
}

function detectConflicts(items) {
  const warnings = [];
  const byMatch = new Map();
  for (const it of items || []) {
    const key = String(it.parentId || it.id || "general");
    const list = byMatch.get(key) || [];
    list.push(it);
    byMatch.set(key, list);
  }
  for (const [, list] of byMatch.entries()) {
    if (list.length < 2) continue;
    const titles = list.map((x) => String(x.title || "").toLowerCase());
    if (titles.some((t) => t.includes("local") || t.includes("1")) && titles.some((t) => t.includes("empate") || t.includes("x"))) {
      warnings.push("Posible choque 1 / X en el mismo evento (sub-combo a revisar).");
    }
    if (titles.some((t) => t.includes("over") || t.includes("más")) && titles.some((t) => t.includes("under") || t.includes("menos"))) {
      warnings.push("Posible choque Over/Under en el mismo evento.");
    }
  }
  return warnings;
}

function parseMatchCaption(caption) {
  const parts = String(caption || "").split("|").map((s) => s.trim());
  if (parts.length < 5) return null;

  const [league, teamsRaw, kickoffAt, ...oddsRaw] = parts;
  const teams = teamsRaw.split(/\s+vs\s+/i).map((s) => s.trim());
  if (teams.length !== 2 || !teams[0] || !teams[1]) return null;

  const odds = oddsRaw.slice(0, 3).map((x) => Number(String(x).replace(",", ".")));
  if (odds.length === 3) {
    if (!odds.every((n) => Number.isFinite(n) && n > 1)) return null;
    return {
      marketCode: "1X2",
      league: league || "General",
      homeTeam: teams[0],
      awayTeam: teams[1],
      kickoffAt: kickoffAt || new Date().toISOString().slice(0, 16).replace("T", " "),
      odd1: roundOdd(odds[0]),
      oddX: roundOdd(odds[1]),
      odd2: roundOdd(odds[2]),
    };
  }

  if (odds.length === 2) {
    if (!odds.every((n) => Number.isFinite(n) && n > 1)) return null;
    return {
      marketCode: "ML",
      league: league || "General",
      homeTeam: teams[0],
      awayTeam: teams[1],
      kickoffAt: kickoffAt || new Date().toISOString().slice(0, 16).replace("T", " "),
      odd1: roundOdd(odds[0]),
      oddX: null,
      odd2: roundOdd(odds[1]),
    };
  }

  return null;
}

async function createMatchFromPhoto(db, parsed, photoFileId) {
  const res = await db.prepare(
    `INSERT INTO matches (league, home_team, away_team, kickoff_at, photo_file_id, status)
     VALUES (?1, ?2, ?3, ?4, ?5, 'open')`
  ).bind(parsed.league, parsed.homeTeam, parsed.awayTeam, parsed.kickoffAt, photoFileId).run();

  const matchId = Number(res?.meta?.last_row_id || 0);
  if (!matchId) return null;

  const statements = [
    db.prepare(
      `INSERT INTO match_markets (match_id, market_code, selection_key, label, odds, is_active)
       VALUES (?1, ?2, 'HOME', ?3, ?4, 1)`
    ).bind(matchId, parsed.marketCode, parsed.homeTeam, parsed.odd1),
  ];

  if (parsed.marketCode === "1X2" && parsed.oddX != null) {
    statements.push(
      db.prepare(
        `INSERT INTO match_markets (match_id, market_code, selection_key, label, odds, is_active)
         VALUES (?1, '1X2', 'DRAW', 'Empate', ?2, 1)`
      ).bind(matchId, parsed.oddX)
    );
  }

  statements.push(
    db.prepare(
      `INSERT INTO match_markets (match_id, market_code, selection_key, label, odds, is_active)
       VALUES (?1, ?2, 'AWAY', ?3, ?4, 1)`
    ).bind(matchId, parsed.marketCode, parsed.awayTeam, parsed.odd2)
  );

  await db.batch(statements);
  return matchId;
}

async function getSlipItems(db, userId) {
  const res = await db.prepare(
    `SELECT s.id, s.user_id, s.match_id, s.market_id, s.selection_key, s.odds_snapshot,
            m.league, m.home_team, m.away_team, m.kickoff_at, m.photo_file_id, m.status AS match_status,
            mk.market_code, mk.label, mk.odds, mk.is_active
     FROM bet_slip_items s
     JOIN matches m ON m.id = s.match_id
     JOIN match_markets mk ON mk.id = s.market_id
     WHERE s.user_id = ?1
     ORDER BY s.id ASC`
  ).bind(String(userId)).all();
  return res?.results || [];
}

function buildMatchKeyboard(match, markets, slipCount = 0, mode = "simple") {
  const m1 = markets.find((m) => m.selection_key === "HOME");
  const mx = markets.find((m) => m.selection_key === "DRAW");
  const m2 = markets.find((m) => m.selection_key === "AWAY");

  const row1 = [];
  if (m1) row1.push({ text: `${match.home_team} (${fmtOdd(m1.odds)})`, callback_data: `mpick:${match.id}:${m1.id}` });
  if (mx) row1.push({ text: `Empate (${fmtOdd(mx.odds)})`, callback_data: `mpick:${match.id}:${mx.id}` });
  if (m2) row1.push({ text: `${match.away_team} (${fmtOdd(m2.odds)})`, callback_data: `mpick:${match.id}:${m2.id}` });

  return {
    inline_keyboard: [
      row1,
      [
        { text: mode === "combo" ? "✅ Modo Combinada" : "🔀 Combinada", callback_data: `mmode:${match.id}:${mode === "combo" ? "simple" : "combo"}` },
        { text: `🎟 Boleto (${slipCount})`, callback_data: `mslip:open:${match.id}` },
      ],
      [{ text: "📋 Ver partidos", callback_data: "menu:matches" }, { text: "🏠 Menú", callback_data: "menu:home" }],
    ],
  };
}

async function showMatchCard(env, db, chatId, userId, matchId) {
  const match = await db.prepare(`SELECT * FROM matches WHERE id=?1 AND status='open'`).bind(Number(matchId)).first();
  if (!match) { await sendText(env, chatId, "⚠️ Partido no disponible."); return; }
  const markets = (await db.prepare(
    `SELECT * FROM match_markets WHERE match_id=?1 AND is_active=1 ORDER BY id ASC`
  ).bind(Number(matchId)).all()).results || [];
  const draft = await getDraft(db, userId);
  const slipCountRow = await db.prepare(
    `SELECT COUNT(*) AS cnt FROM bet_slip_items WHERE user_id=?1`
  ).bind(String(userId)).first();
  const caption =
    `⚽ <b>${escapeHtml(match.league)}</b>\n` +
    `<b>${escapeHtml(match.home_team)} vs ${escapeHtml(match.away_team)}</b>\n` +
    `🕒 ${escapeHtml(match.kickoff_at)}`;
  await sendPhotoOrText(
    env,
    chatId,
    match.photo_file_id,
    caption,
    buildMatchKeyboard(match, markets, Number(slipCountRow?.cnt || 0), draft.mode || "simple")
  );
}

async function showMatchesList(env, db, chatId, userId) {
  const rows = (await db.prepare(
    `SELECT id, league, home_team, away_team, kickoff_at FROM matches WHERE status='open' ORDER BY id DESC LIMIT 10`
  ).all()).results || [];
  if (!rows.length) {
    await sendText(env, chatId, "📭 No hay partidos abiertos ahora mismo.", mainUserKeyboard());
    return;
  }
  const kb = rows.map((m) => [{
    text: `⚽ ${m.home_team} vs ${m.away_team} (${m.league})`,
    callback_data: `mshow:${m.id}`,
  }]);
  kb.push([{ text: "🏠 Menú", callback_data: "menu:home" }]);
  await sendText(env, chatId, "📋 <b>PARTIDOS ABIERTOS</b>\nElige uno para ver su captura y cuotas:", { inline_keyboard: kb });
}

async function showMatchSlip(env, db, chatId, userId, returnMatchId = 0) {
  const draft = await getDraft(db, userId);
  const mode = draft.mode === "combo" ? "combo" : "simple";
  const slip = await getSlipItems(db, userId);
  const limits = await getLimitsConfig(db);

  if (!slip.length) {
    await sendText(env, chatId, "🎟 <b>TU BOLETO ESTÁ VACÍO</b>", {
      inline_keyboard: [
        [{ text: "📋 Ver partidos", callback_data: "menu:matches" }, { text: "🏠 Menú", callback_data: "menu:home" }],
      ],
    });
    return;
  }

  const activeItems = mode === "combo" ? slip : [slip[slip.length - 1]];
  const totalOdd = calcCombinedOdd(activeItems.map((x) => ({ odd: x.odds_snapshot ?? x.odds })));

  let txt = `🎟 <b>BOLETO (${mode === "combo" ? `COMBINADA · mín. ${limits.min_combo_legs}` : "SIMPLE"})</b>\n\n`;
  activeItems.forEach((it, idx) => {
    const odd = roundOdd(it.odds_snapshot ?? it.odds);
    txt += `${idx + 1}. <b>${escapeHtml(it.home_team)} vs ${escapeHtml(it.away_team)}</b>\n    └ ${escapeHtml(it.label)} @<b>${fmtOdd(odd)}</b>\n`;
  });
  txt += `\n📈 Cuota total: <b>@${fmtOdd(totalOdd)}</b>`;

  const kb = [
    [
      { text: mode === "combo" ? "✅ Combinada" : "🔀 Combinada", callback_data: `mslip:mode:${returnMatchId || 0}:combo` },
      { text: mode === "simple" ? "✅ Simple" : "1️⃣ Simple", callback_data: `mslip:mode:${returnMatchId || 0}:simple` },
    ],
    [
      { text: "💵 Apostar boleto", callback_data: `mslip:stake:${returnMatchId || 0}` },
      { text: "🗑 Limpiar", callback_data: `mslip:clear:${returnMatchId || 0}` },
    ],
  ];
  if (returnMatchId) kb.push([{ text: "⬅️ Volver al partido", callback_data: `mshow:${returnMatchId}` }]);
  kb.push([{ text: "📋 Partidos", callback_data: "menu:matches" }, { text: "🏠 Menú", callback_data: "menu:home" }]);

  await sendText(env, chatId, txt, { inline_keyboard: kb });
}

async function showRulesScreen(env, db, chatId) {
  let rows = [];
  try {
    rows = (await db.prepare(
      `SELECT title, body FROM rules WHERE active=1 ORDER BY sort_order ASC, id ASC`
    ).all()).results || [];
  } catch {}

  if (!rows.length) {
    await sendText(
      env,
      chatId,
      "📜 <b>REGLAS DEL GRUPO</b>\n\n" +
        "• Apuesta mínima: <b>250 fichas</b>. Máximos: <b>50 000</b> (simple) / <b>20 000</b> (combinada).\n" +
        "• Depósito mínimo: <b>500 CUP</b> o <b>10 EUR/USD</b>.\n" +
        "• Cierre automático: <b>5 minutos</b> antes de cada partido.\n" +
        "• Cualquier intento de fraude conlleva baneo inmediato.",
      { inline_keyboard: [[{ text: "🏠 Menú", callback_data: "menu:home" }]] }
    );
    return;
  }

  const txt =
    "📜 <b>REGLAS DEL GRUPO</b>\n\n" +
    rows.map((r, i) => `${i + 1}. <b>${escapeHtml(r.title)}</b>: ${escapeHtml(r.body)}`).join("\n\n");
  await sendText(env, chatId, txt, { inline_keyboard: [[{ text: "🏠 Menú", callback_data: "menu:home" }]] });
}

function mainUserKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "🎯 Crear apuesta", callback_data: "menu:bet:0" }, { text: "⚽ Partidos", callback_data: "menu:matches" }],
      [{ text: "🎰 Casino", callback_data: "menu:casino" }, { text: "💰 Saldo", callback_data: "menu:balance" }],
      [{ text: "📊 Estadísticas", callback_data: "menu:stats" }, { text: "📜 Mis apuestas", callback_data: "menu:mybets:all" }],
      [{ text: "➕ Depósito", callback_data: "menu:deposit" }, { text: "➖ Retirada", callback_data: "menu:withdraw" }],
      [{ text: "💸 Transferencias", callback_data: "menu:transfer" }, { text: "📖 Reglas", callback_data: "menu:rules" }],
    ],
  };
}

function adminMainKeyboard(maintOn = false) {
  return {
    inline_keyboard: [
      [{ text: maintOn ? "🟢 Apagar Mantenimiento" : "🔴 Activar Mantenimiento", callback_data: "adm:maint_toggle" }],
      [{ text: "📸 Subir partido", callback_data: "adm:upload_match" }, { text: "🧩 Gestionar botones", callback_data: "adm:nodes:0" }],
      [{ text: "⚙️ Reglas D1", callback_data: "adm:settings" }, { text: "💎 Ajustar saldo", callback_data: "adm:setbal" }],
      [{ text: "🔎 Perfil / Retiros", callback_data: "adm:lookup" }, { text: "⚖️ Resolver / Revisión", callback_data: "adm:bets:pending" }],
      [{ text: "🏦 Caja / Solicitudes", callback_data: "adm:cash" }, { text: "📈 Métricas hoy", callback_data: "adm:metrics" }],
      [{ text: "📣 Difusión", callback_data: "adm:broadcast_ask" }, { text: "🏦 Editar depósito", callback_data: "adm:editdep" }],
      [{ text: "👥 Usuarios", callback_data: "adm:users" }, { text: "🏠 Menú usuario", callback_data: "menu:home" }],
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
async function editText(env, chatId, messageId, text, replyMarkup = null) {
  if (!chatId || !messageId) return null;
  const body = { chat_id: chatId, message_id: Number(messageId), text, parse_mode: "HTML" };
  if (replyMarkup) body.reply_markup = replyMarkup;
  return await tgApi(env, "editMessageText", body);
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

function ticketsChannelId(env) {
  return String(env.TICKETS_CHANNEL_ID || DEFAULT_TICKETS_CHANNEL);
}
function winnersChannelId(env) {
  return String(env.WINNERS_CHANNEL_ID || DEFAULT_WINNERS_CHANNEL);
}

async function publishTicketToChannel(env, betId, user, items, stake, totalOdd, pot, isCombo, photoFileId = null) {
  const ch = ticketsChannelId(env);
  const txt =
    `🎟 <b>TICKET #${betId}</b> [PENDIENTE]\n` +
    `👤 ${escapeHtml(user.username)} (<code>${user.user_id}</code>)\n` +
    `🔀 Tipo: <b>${isCombo ? "COMBINADA" : "SIMPLE"}</b>\n` +
    items.map((x, i) => `${i + 1}. ${escapeHtml(x.title)} (@${fmtOdd(x.odd)})`).join("\n") +
    `\n💵 Stake: <b>${fmtMoney(stake)} fichas</b> | Cuota: <b>@${fmtOdd(totalOdd)}</b>\n🏆 Retorno bruto: <b>${fmtMoney(pot)} fichas</b>`;
  const r = await sendPhotoOrText(env, ch, photoFileId, txt);
  return r?.ok && r.result?.message_id ? String(r.result.message_id) : null;
}

async function publishWinnerToChannel(env, bet, outcome) {
  const ch = winnersChannelId(env);
  const stake = Number(bet.stake || 0);
  const gross = outcome === "won" ? Number(bet.potential_win || 0) : stake;
  const net = roundMoney(gross - stake);
  const txt =
    `🏆 <b>TICKET #${bet.id} — ${outcome === "won" ? "GANADA" : "ANULADA"}</b>\n` +
    `👤 Usuario: <code>${bet.user_id}</code>\n` +
    `💵 Stake: <b>${fmtMoney(stake)} fichas</b> | Cuota: <b>@${fmtOdd(bet.total_odd)}</b>\n` +
    `💎 Retorno bruto: <b>${fmtMoney(gross)} fichas</b>` + (outcome === "won" ? ` (Neto: +${fmtMoney(net)})` : "");
  const r = await sendText(env, ch, txt);
  return r?.ok && r.result?.message_id ? String(r.result.message_id) : null;
}

async function settleBetAtomic(env, db, betId, outcome, actorNote = "admin") {
  const valid = ["won", "lost", "void", "review"];
  if (!valid.includes(outcome)) return { ok: false, reason: "invalid_outcome" };

  const bet = await db.prepare(`SELECT * FROM bets WHERE id=?1`).bind(Number(betId)).first();
  if (!bet) return { ok: false, reason: "not_found" };
  if (bet.status !== "pending" && bet.status !== "review") {
    return { ok: false, reason: "already_settled", status: bet.status };
  }

  const now = new Date().toISOString();
  const upd = await db.prepare(
    `UPDATE bets SET status=?1, settled_at=?2 WHERE id=?3 AND status IN ('pending','review')`
  ).bind(outcome, now, Number(betId)).run();
  if (!upd?.meta?.changes) {
    return { ok: false, reason: "race_blocked" };
  }

  let credit = 0;
  let refType = "bet_lost";
  if (outcome === "won") {
    credit = roundMoney(bet.potential_win || 0);
    refType = "payout_gross";
  } else if (outcome === "void") {
    credit = roundMoney(bet.stake || 0);
    refType = "refund";
  }

  let newBal = null;
  if (credit > 0) {
    const u = await db.prepare(`SELECT balance FROM users WHERE user_id=?1`).bind(String(bet.user_id)).first();
    newBal = roundMoney(Number(u?.balance || 0) + credit);
    await db.prepare(`UPDATE users SET balance=?1 WHERE user_id=?2`).bind(newBal, String(bet.user_id)).run();
    const stake = roundMoney(bet.stake || 0);
    await writeLedger(db, {
      userId: bet.user_id,
      refType,
      refId: String(betId),
      deltaBalance: credit,
      stakeAmount: stake,
      grossAmount: credit,
      netProfit: outcome === "won" ? roundMoney(credit - stake) : 0,
      note: `${actorNote}:${outcome}`,
    });
  } else if (outcome === "lost") {
    await writeLedger(db, {
      userId: bet.user_id,
      refType: "bet_lost",
      refId: String(betId),
      deltaBalance: 0,
      stakeAmount: roundMoney(bet.stake || 0),
      grossAmount: 0,
      netProfit: -roundMoney(bet.stake || 0),
      note: `${actorNote}:lost`,
    });
  }

  if (bet.ticket_msg_id) {
    const label = outcome === "won" ? "✅ GANADA" : outcome === "void" ? "↩️ ANULADA" : outcome === "review" ? "🕵️ REVISIÓN" : "❌ PERDIDA";
    await editText(
      env,
      ticketsChannelId(env),
      bet.ticket_msg_id,
      `🎟 <b>TICKET #${bet.id}</b> [${label}]\n💵 Stake: <b>${fmtMoney(bet.stake)} fichas</b> @<b>${fmtOdd(bet.total_odd)}</b> | Bruto: <b>${fmtMoney(bet.potential_win)} fichas</b>`
    ).catch(() => {});
  }

  let winnerMsgId = bet.winner_msg_id || null;
  if (outcome === "won" || outcome === "void") {
    winnerMsgId = await publishWinnerToChannel(env, bet, outcome).catch(() => null);
    if (winnerMsgId) {
      await db.prepare(`UPDATE bets SET winner_msg_id=?1 WHERE id=?2`).bind(winnerMsgId, Number(betId)).run().catch(() => {});
    }
  }

  return { ok: true, bet, credit, newBal };
}

async function isMaintenanceOn(db) {
  const row = await getSettingRow(db, "maintenance_mode", "0", 1);
  if (!row.enabled) return false;
  const v = String(row.value).toUpperCase();
  return v === "1" || v === "ON" || v === "TRUE";
}

async function showDepositScreen(env, db, chatId, userId) {
  const depText = await getSetting(db, "deposit_text", DEFAULT_DEPOSIT_TEXT);
  const limits = await getLimitsConfig(db);
  const rows = [
    [
      { text: "CUP", callback_data: "dep:cur:CUP" },
      { text: "EUR", callback_data: "dep:cur:EUR" },
      { text: "USD", callback_data: "dep:cur:USD" },
    ],
  ];
  if (isAdmin(userId, env)) rows.push([{ text: "✏️ Editar depósito", callback_data: "adm:editdep" }]);
  rows.push([{ text: "💰 Saldo", callback_data: "menu:balance" }, { text: "🏠 Menú", callback_data: "menu:home" }]);
  await sendText(
    env,
    chatId,
    `➕ <b>DEPÓSITO</b>\n\n${escapeHtml(depText)}\n\n` +
      `• <b>CUP</b>: mín. <b>${fmtMoney(limits.min_deposit_cup)}</b> · máx. <b>${fmtMoney(limits.max_deposit_cup)}</b>\n` +
      `• <b>EUR / USD</b>: mín. <b>${fmtMoney(limits.min_deposit_fx)}</b> · máx. <b>${fmtMoney(limits.max_deposit_fx)}</b>\n` +
      `Elige la moneda para registrar tu solicitud:`,
    { inline_keyboard: rows }
  );
}

async function showWithdrawScreen(env, db, chatId, userId, username) {
  const u = await ensureUser(db, userId, username);
  const limits = await getLimitsConfig(db);
  const acc = await getWithdrawAccount(db, userId);
  if (!acc) {
    const d = await getDraft(db, userId);
    await saveDraft(db, userId, { ...d, mode: "awaiting_withdraw_account" });
    await sendText(
      env,
      chatId,
      `➖ <b>RETIRADA</b>\n💰 Saldo: <b>${fmtMoney(u.balance)} fichas</b>\n\nEscribe tu <b># de cuenta</b>:`,
      { inline_keyboard: [[{ text: "🏠 Menú", callback_data: "menu:home" }]] }
    );
    return;
  }
  const rows = [];
  if (u.balance > 0) {
    rows.push([
      { text: "CUP", callback_data: "wd:cur:CUP" },
      { text: "EUR", callback_data: "wd:cur:EUR" },
      { text: "USD", callback_data: "wd:cur:USD" },
    ]);
  }
  rows.push([{ text: "✏️ Cambiar cuenta retiro", callback_data: "wd:change_acc" }]);
  rows.push([{ text: "🏠 Menú", callback_data: "menu:home" }]);
  await sendText(
    env,
    chatId,
    `➖ <b>RETIRADA</b>\n💰 Saldo: <b>${fmtMoney(u.balance)} fichas</b>\n🏦 Cuenta: <code>${escapeHtml(acc)}</code>\n` +
      `• <b>CUP</b>: mín. <b>${fmtMoney(limits.min_withdraw_cup)}</b> · máx. <b>${fmtMoney(limits.max_withdraw_cup)}</b>\n` +
      `• <b>EUR / USD</b>: mín. <b>${fmtMoney(limits.min_withdraw_fx)}</b> · máx. <b>${fmtMoney(limits.max_withdraw_fx)}</b> (requiere depósito previo en esa moneda)`,
    { inline_keyboard: rows }
  );
}

async function showCasinoScreen(env, db, chatId, userId, username) {
  const enabledRow = await getSettingRow(db, "casino_enabled", "1", 1);
  if (!enabledRow.enabled || String(enabledRow.value) !== "1") {
    await sendText(env, chatId, "🎰 Casino desactivado temporalmente.", mainUserKeyboard());
    return;
  }
  const u = await ensureUser(db, userId, username);
  await sendText(
    env,
    chatId,
    `🎰 <b>CASINO — TRAGAMONEDAS</b>\n💰 Saldo: <b>${fmtMoney(u.balance)} fichas</b>\nElige tu tirada (descuento previo + retorno bruto al ganar):`,
    {
      inline_keyboard: [
        [{ text: "🎲 Tirar 10", callback_data: "casino:spin:10" }, { text: "🎲 Tirar 50", callback_data: "casino:spin:50" }],
        [{ text: "🎲 Tirar 100", callback_data: "casino:spin:100" }, { text: "🎲 Tirar 500", callback_data: "casino:spin:500" }],
        [{ text: "🏠 Menú", callback_data: "menu:home" }],
      ],
    }
  );
}

async function playCasinoSpin(env, db, chatId, userId, username, stake) {
  const enabledRow = await getSettingRow(db, "casino_enabled", "1", 1);
  if (!enabledRow.enabled || String(enabledRow.value) !== "1") {
    await sendText(env, chatId, "🎰 Casino desactivado.", mainUserKeyboard());
    return;
  }
  stake = roundMoney(stake);
  if (stake <= 0) return;

  const houseWinRow = await getSettingRow(db, "casino_house_win_pct", "75", 1);
  const houseWinPct = houseWinRow.enabled ? Math.min(99, Math.max(0, Number(houseWinRow.value || 75))) : 75;

  const debit = await db.prepare(
    `UPDATE users SET balance = ROUND(balance - ?1, 2) WHERE user_id=?2 AND balance >= ?1`
  ).bind(stake, String(userId)).run();
  if (!debit?.meta?.changes) {
    await sendText(env, chatId, "❌ Saldo insuficiente para esa tirada.", mainUserKeyboard());
    return;
  }

  await writeLedger(db, {
    userId,
    refType: "casino_bet",
    refId: `spin_${Date.now()}`,
    deltaBalance: -stake,
    stakeAmount: stake,
    grossAmount: 0,
    netProfit: -stake,
    note: "slots_stake",
  });

  const r = secureRandom() * 100;
  let mult = 0;
  let reels = ["🍋", "🍒", "🔔"];
  if (r >= houseWinPct) {
    const winRoll = secureRandom();
    if (winRoll < 0.65) { mult = 2; reels = ["🍒", "🍒", "🍒"]; }
    else if (winRoll < 0.92) { mult = 3; reels = ["💎", "💎", "💎"]; }
    else { mult = 5; reels = ["👑", "👑", "👑"]; }
  }

  const grossPayout = roundMoney(stake * mult);
  if (grossPayout > 0) {
    await db.prepare(`UPDATE users SET balance = ROUND(balance + ?1, 2) WHERE user_id=?2`).bind(grossPayout, String(userId)).run();
    await writeLedger(db, {
      userId,
      refType: "casino_win",
      refId: `spin_${Date.now()}`,
      deltaBalance: grossPayout,
      stakeAmount: stake,
      grossAmount: grossPayout,
      netProfit: roundMoney(grossPayout - stake),
      note: `slots_x${mult}`,
    });
  }

  await db.prepare(
    `INSERT INTO casino_spins (user_id, game, stake, payout_gross, house_win_pct, result_json, created_at)
     VALUES (?1,'slots',?2,?3,?4,?5,?6)`
  ).bind(String(userId), stake, grossPayout, houseWinPct, JSON.stringify({ reels, mult }), new Date().toISOString()).run().catch(() => {});

  const u = await ensureUser(db, userId, username);
  const msg = grossPayout > 0
    ? `🎰 <b>[ ${reels.join(" | ")} ]</b>\n🎉 ¡Premio x${mult}! Retorno bruto: <b>${fmtMoney(grossPayout)} fichas</b>\n💰 Saldo: <b>${fmtMoney(u.balance)} fichas</b>`
    : `🎰 <b>[ ${reels.join(" | ")} ]</b>\nSin premio (-${fmtMoney(stake)} fichas)\n💰 Saldo: <b>${fmtMoney(u.balance)} fichas</b>`;
  await sendText(env, chatId, msg, {
    inline_keyboard: [
      [{ text: `🔁 Repetir ${fmtMoney(stake)}`, callback_data: `casino:spin:${fmtMoney(stake)}` }],
      [{ text: "🎰 Cambiar importe", callback_data: "menu:casino" }, { text: "🏠 Menú", callback_data: "menu:home" }],
    ],
  });
}

async function showStatsScreen(env, db, chatId, userId, username) {
  const u = await ensureUser(db, userId, username);
  const agg = await db.prepare(
    `SELECT COUNT(*) AS total_bets,
            COALESCE(SUM(stake),0) AS staked,
            COALESCE(SUM(CASE WHEN status='won' THEN potential_win WHEN status='void' THEN stake ELSE 0 END),0) AS returned_gross,
            SUM(CASE WHEN status='won' THEN 1 ELSE 0 END) AS wins,
            SUM(CASE WHEN status IN ('won','lost') THEN 1 ELSE 0 END) AS settled
     FROM bets WHERE user_id=?1`
  ).bind(String(userId)).first();
  const staked = Number(agg?.staked || 0);
  const ret = Number(agg?.returned_gross || 0);
  const net = roundMoney(ret - staked);
  const settled = Number(agg?.settled || 0);
  const wins = Number(agg?.wins || 0);
  const winRate = settled > 0 ? ((wins / settled) * 100).toFixed(1) : "0.0";
  await sendText(
    env,
    chatId,
    `📊 <b>TUS ESTADÍSTICAS</b>\n👤 ${escapeHtml(u.username)}\n• Tickets: <b>${agg?.total_bets || 0}</b> | Acierto: <b>${winRate}%</b>\n• Apostado: <b>${fmtMoney(staked)} fichas</b>\n• Retorno bruto: <b>${fmtMoney(ret)} fichas</b>\n• Neto: <b>${net >= 0 ? `+${fmtMoney(net)}` : fmtMoney(net)} fichas</b>`,
    mainUserKeyboard()
  );
}

async function showAdminUserProfile(env, db, chatId, targetQuery) {
  const q = String(targetQuery || "").trim();
  const u = /^\d+$/.test(q)
    ? await db.prepare(`SELECT user_id, username, balance FROM users WHERE user_id=?1`).bind(q).first()
    : await db.prepare(`SELECT user_id, username, balance FROM users WHERE LOWER(username)=LOWER(?1)`).bind(q.startsWith("@") ? q : `@${q}`).first();
  if (!u) { await sendText(env, chatId, "⚠️ Usuario no encontrado."); return; }
  const acc = (await getWithdrawAccount(db, u.user_id)) || "Sin cuenta";
  await sendText(
    env,
    chatId,
    `👤 <b>PERFIL</b>\n• ${escapeHtml(u.username || u.user_id)} (<code>${u.user_id}</code>)\n• Saldo: <b>${fmtMoney(u.balance)} fichas</b>\n• Retiro: <code>${escapeHtml(acc)}</code>`,
    { inline_keyboard: [[{ text: "💎 Ajustar saldo", callback_data: `adm:setbal_id:${u.user_id}` }], [{ text: "🛠 Admin", callback_data: "adm:home" }]] }
  );
}

async function showAdminCashRequests(env, db, chatId) {
  let rows = [];
  try {
    rows = (await db.prepare(
      `SELECT * FROM cash_requests WHERE status='PENDING' ORDER BY id ASC LIMIT 8`
    ).all()).results || [];
  } catch {}

  if (!rows.length) {
    await sendText(env, chatId, "🏦 <b>CAJA / SOLICITUDES</b>\n\nNo hay solicitudes pendientes.", {
      inline_keyboard: [[{ text: "🛠 Admin", callback_data: "adm:home" }]],
    });
    return;
  }

  for (const r of rows) {
    await sendText(
      env,
      chatId,
      `🏦 <b>#${r.id} · ${escapeHtml(r.req_type)}</b>\n👤 ${escapeHtml(r.username || r.user_id)} (<code>${r.user_id}</code>)\n💵 <b>${fmtMoney(r.amount)} ${escapeHtml(r.currency)}</b> (${escapeHtml(r.method)})`,
      {
        inline_keyboard: [[
          { text: "✅ Aprobar", callback_data: `adm:cash_ok:${r.id}` },
          { text: "❌ Rechazar", callback_data: `adm:cash_no:${r.id}` },
        ]],
      }
    );
  }
}

async function runBroadcast(env, db, adminChatId, text) {
  const users = (await db.prepare(`SELECT user_id FROM users`).all()).results || [];
  let sent = 0;
  let failed = 0;
  for (const u of users) {
    try {
      const r = await sendText(env, Number(u.user_id), `📣 <b>AVISO</b>\n\n${escapeHtml(text)}`);
      if (r?.ok) sent++;
      else failed++;
    } catch { failed++; }
  }
  await sendText(env, adminChatId, `✅ Difusión completada: <b>${sent}</b> enviados, <b>${failed}</b> fallidos.`);
}

async function showMainMenu(env, db, chatId, userId, username) {
  const user = await ensureUser(db, userId, username);
  const draft = await getDraft(db, userId);
  const items = Array.isArray(draft.items) ? draft.items : [];
  const odd = calcCombinedOdd(items);
  const slipRow = await db.prepare(`SELECT COUNT(*) AS cnt FROM bet_slip_items WHERE user_id=?1`).bind(String(userId)).first();
  const slipCnt = Number(slipRow?.cnt || 0);
  await sendText(
    env,
    chatId,
    `🏆 <b>SPORTPICKS BOT</b>\n👤 ${escapeHtml(user.username)}\n💰 Saldo: <b>${fmtMoney(user.balance)} fichas</b>\n` +
      `🎟 Boleto D1: <b>${slipCnt} sel.</b> | Borrador: <b>${items.length} sel.</b>` + (items.length ? ` | Cuota: <b>@${fmtOdd(odd)}</b>` : ""),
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
  const limits = await getLimitsConfig(db);
  const totalOdd = calcCombinedOdd(items);
  const conflicts = detectConflicts(items);

  let txt = `🎯 <b>CREAR APUESTA</b>\n💰 Saldo: <b>${fmtMoney(user.balance)} fichas</b> | Modo: <b>${mode === "combo" ? `Combinada (mín. ${limits.min_combo_legs})` : "Simple"}</b>\n`;
  if (current) txt += `📌 <b>${escapeHtml(current.title)}</b>\n`;
  if (!items.length) {
    txt += `🎟 Boleto vacío.\n`;
  } else {
    txt += `\n<b>🎟 Selecciones (${items.length}):</b>\n`;
    items.forEach((it, i) => { txt += `${i + 1}. ${escapeHtml(it.title)} — <b>@${fmtOdd(it.odd)}</b>\n`; });
    txt += mode === "combo" ? `📈 Cuota: <b>@${fmtOdd(totalOdd)}</b>\n` : `📌 Cuota: <b>@${fmtOdd(items[items.length - 1].odd)}</b>\n`;
    if (conflicts.length) txt += `⚠️ ${conflicts.join(" ")}\n`;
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
    : [{ text: "🏠 Menú", callback_data: "menu:home" }]
  );
  await sendPhotoOrText(env, chatId, current?.photo_file_id || null, txt, { inline_keyboard: rows });
}

async function showBalanceScreen(env, db, chatId, userId, username) {
  const user = await ensureUser(db, userId, username);
  const p = await db.prepare(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(stake),0) AS staked, COALESCE(SUM(potential_win),0) AS pot
     FROM bets WHERE user_id=?1 AND status IN ('pending','review')`
  ).bind(String(userId)).first();
  await sendText(
    env,
    chatId,
    `💰 <b>TU SALDO</b>\n👤 ${escapeHtml(user.username)}\n💵 Disponible: <b>${fmtMoney(user.balance)} fichas</b>\n` +
      `⏳ Pendiente: <b>${fmtMoney(p?.staked || 0)} fichas</b> (${p?.cnt || 0})\n🏆 Retorno bruto posible: <b>${fmtMoney(p?.pot || 0)} fichas</b>`,
    { inline_keyboard: [
      [{ text: "➕ Depósito", callback_data: "menu:deposit" }, { text: "➖ Retirada", callback_data: "menu:withdraw" }],
      [{ text: "🏠 Menú", callback_data: "menu:home" }],
    ]}
  );
}

async function showAdminPanel(env, db, chatId, adminId) {
  if (!isAdmin(adminId, env)) { await sendText(env, chatId, "⛔ Sin permisos."); return; }
  await clearAdminState(db, adminId);
  const maint = await isMaintenanceOn(db);
  const u = await db.prepare(`SELECT COUNT(*) AS c FROM users`).first();
  const b = await db.prepare(`SELECT COUNT(*) AS c FROM bets WHERE status='pending'`).first();
  const r = await db.prepare(`SELECT COUNT(*) AS c FROM bets WHERE status='review'`).first();
  const m = await db.prepare(`SELECT COUNT(*) AS c FROM matches WHERE status='open'`).first();
  await sendText(
    env,
    chatId,
    `🛠 <b>PANEL ADMIN</b> | Mantenimiento: <b>${maint ? "🔴 ON" : "🟢 OFF"}</b>\n` +
      `👥 Usuarios: <b>${u?.c || 0}</b> | ⚽ Partidos: <b>${m?.c || 0}</b> | ⏳ Pendientes: <b>${b?.c || 0}</b> | 🕵️ Revisión: <b>${r?.c || 0}</b>`,
    adminMainKeyboard(maint)
  );
}

async function showAdminNodes(env, db, chatId, adminId, parentId = 0) {
  if (!isAdmin(adminId, env)) return;
  const current = await getNodeById(db, parentId);
  const children = await getChildNodes(db, parentId);
  let txt = `🧩 <b>BOTONES Y CUOTAS</b>\n` + (current ? `📍 <b>${escapeHtml(current.title)}</b> (@${fmtOdd(current.odd)})\n` : `📍 <b>Raíz</b>\n`);
  const rows = children.map((ch) => ([
    {
      text: `${ch.node_type === "pick" ? `⚡ [@${fmtOdd(ch.odd)}]` : "📁"} ${ch.title}${Number(ch.is_open) === 1 ? "" : " 🔒"}`,
      callback_data: `adm:node:${ch.id}`,
    },
    { text: "↑", callback_data: `adm:move:${ch.id}:up:${parentId}` },
    { text: "↓", callback_data: `adm:move:${ch.id}:down:${parentId}` },
  ]));
  rows.push([
    { text: "➕ Carpeta/Partido", callback_data: `adm:addnode:folder:${parentId}` },
    { text: "⚡ Botón cuota", callback_data: `adm:addnode:pick:${parentId}` },
  ]);
  if (current) {
    rows.push([
      { text: "✏️ Renombrar", callback_data: `adm:rename:${current.id}` },
      { text: "💹 Cuota", callback_data: `adm:setodd:${current.id}` },
    ]);
    rows.push([
      { text: "🖼 Foto", callback_data: `adm:setphoto:${current.id}` },
      { text: Number(current.is_open) === 1 ? "🔒 Cerrar" : "🔓 Abrir", callback_data: `adm:toggle:${current.id}` },
    ]);
    rows.push([{ text: "❌ Confirmar borrar", callback_data: `adm:confirm_delnode:${current.id}` }]);
    rows.push([{ text: "⬅️ Subir", callback_data: `adm:nodes:${current.parent_id || 0}` }]);
  }
  rows.push([{ text: "🛠 Admin", callback_data: "adm:home" }]);
  await sendText(env, chatId, txt, { inline_keyboard: rows });
}

async function handleTextMessage(env, db, msg) {
  const chatId = msg.chat.id;
  const userId = String(msg.from.id);
  const username = msg.from.username || msg.from.first_name || `ID ${userId}`;
  const text = (msg.text || "").trim();
  await ensureUser(db, userId, username);

  if (text.startsWith("/admin")) { await showAdminPanel(env, db, chatId, userId); return; }

  const maint = await isMaintenanceOn(db);
  if (maint && !isAdmin(userId, env)) {
    await sendText(env, chatId, "🛠 El bot está en mantenimiento. Inténtalo más tarde.");
    return;
  }

  if (text.startsWith("/start")) { await clearAdminState(db, userId); await showMainMenu(env, db, chatId, userId, username); return; }
  if (text.startsWith("/rules")) { await showRulesScreen(env, db, chatId); return; }

  if (isAdmin(userId, env)) {
    if (text.startsWith("/dm ")) {
      const rest = text.slice(4).trim();
      const sp = rest.indexOf(" ");
      if (sp <= 0) { await sendText(env, chatId, "Uso: <code>/dm ID_O_USUARIO mensaje</code>"); return; }
      const target = rest.slice(0, sp).trim();
      const body = rest.slice(sp + 1).trim();
      const u = /^\d+$/.test(target)
        ? await db.prepare(`SELECT user_id FROM users WHERE user_id=?1`).bind(target).first()
        : await db.prepare(`SELECT user_id FROM users WHERE LOWER(username)=LOWER(?1)`).bind(target.startsWith("@") ? target : `@${target}`).first();
      if (!u) { await sendText(env, chatId, "⚠️ Usuario no encontrado."); return; }
      const r = await sendText(env, Number(u.user_id), `✉️ <b>Mensaje del admin:</b>\n\n${escapeHtml(body)}`);
      await sendText(env, chatId, r?.ok ? "✅ DM enviado." : "❌ No se pudo enviar el DM.");
      return;
    }

    if (text.startsWith("/broadcast ")) {
      const body = text.slice(11).trim();
      if (!body) { await sendText(env, chatId, "Uso: <code>/broadcast mensaje</code>"); return; }
      await setAdminState(db, userId, { step: "confirm_broadcast", text: body });
      await sendText(env, chatId, `📣 <b>Confirmar difusión</b>:\n\n${escapeHtml(body)}`, {
        inline_keyboard: [[
          { text: "✅ Enviar a todos", callback_data: "adm:broadcast_go" },
          { text: "❌ Cancelar", callback_data: "adm:home" },
        ]],
      });
      return;
    }

    const st = await getAdminState(db, userId);
    if (st?.step === "broadcast_text") {
      await setAdminState(db, userId, { step: "confirm_broadcast", text });
      await sendText(env, chatId, `📣 <b>Confirmar difusión</b>:\n\n${escapeHtml(text)}`, {
        inline_keyboard: [[
          { text: "✅ Enviar a todos", callback_data: "adm:broadcast_go" },
          { text: "❌ Cancelar", callback_data: "adm:home" },
        ]],
      });
      return;
    }
    if (st?.step === "edit_deposit") {
      await setSetting(db, "deposit_text", text, 1);
      await clearAdminState(db, userId);
      await sendText(env, chatId, "✅ Depósito actualizado.", adminMainKeyboard(maint));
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
      await showAdminNodes(env, db, chatId, userId, Number(st.parentId) || 0);
      return;
    }
    if (st?.step === "rename_node") {
      await db.prepare(`UPDATE nodes SET title=?1 WHERE id=?2`).bind(text, Number(st.nodeId)).run();
      await clearAdminState(db, userId);
      await showAdminNodes(env, db, chatId, userId, Number(st.nodeId));
      return;
    }
    if (st?.step === "set_odd") {
      const odd = Number(text.replace(",", "."));
      if (!Number.isFinite(odd) || odd <= 1) { await sendText(env, chatId, "⚠️ Cuota > 1:"); return; }
      await db.prepare(`UPDATE nodes SET odd=?1, node_type='pick' WHERE id=?2`).bind(roundOdd(odd), Number(st.nodeId)).run();
      await clearAdminState(db, userId);
      await showAdminNodes(env, db, chatId, userId, Number(st.nodeId));
      return;
    }
    if (st?.step === "set_setting_val") {
      await setSetting(db, st.key, text, 1);
      await clearAdminState(db, userId);
      await sendText(env, chatId, `✅ <code>${escapeHtml(st.key)}</code> = <b>${escapeHtml(text)}</b>`, adminMainKeyboard(maint));
      return;
    }
    if (st?.step === "setbal_target") {
      const u = /^\d+$/.test(text)
        ? await db.prepare(`SELECT user_id, username, balance FROM users WHERE user_id=?1`).bind(text).first()
        : await db.prepare(`SELECT user_id, username, balance FROM users WHERE LOWER(username)=LOWER(?1)`).bind(text.startsWith("@") ? text : `@${text}`).first();
      if (!u) { await sendText(env, chatId, "⚠️ Usuario no encontrado."); return; }
      await setAdminState(db, userId, { step: "setbal_amount", targetUserId: String(u.user_id) });
      await sendText(env, chatId, `💎 <b>${escapeHtml(u.username || u.user_id)}</b> (Saldo: <b>${fmtMoney(u.balance)} fichas</b>)\nEscribe delta (ej. <code>500</code> o <code>-100</code>):`);
      return;
    }
    if (st?.step === "setbal_amount") {
      const delta = Number(text.replace(",", "."));
      if (!Number.isFinite(delta) || delta === 0) { await sendText(env, chatId, "⚠️ Número distinto de 0:"); return; }
      await setAdminState(db, userId, { step: "setbal_reason", targetUserId: String(st.targetUserId), delta });
      await sendText(env, chatId, "📝 Motivo obligatorio del ajuste de saldo:");
      return;
    }
    if (st?.step === "setbal_reason") {
      if (text.length < 2) { await sendText(env, chatId, "⚠️ Escribe un motivo:"); return; }
      const u = await db.prepare(`SELECT user_id, username, balance FROM users WHERE user_id=?1`).bind(String(st.targetUserId)).first();
      if (!u) { await clearAdminState(db, userId); return; }
      const delta = roundMoney(st.delta);
      const newBal = Math.max(0, roundMoney(Number(u.balance || 0) + delta));
      await db.prepare(`UPDATE users SET balance=?1 WHERE user_id=?2`).bind(newBal, String(u.user_id)).run();
      await writeLedger(db, {
        userId: u.user_id,
        refType: "admin_adj",
        refId: `adm_${userId}_${Date.now()}`,
        deltaBalance: roundMoney(newBal - Number(u.balance || 0)),
        stakeAmount: 0,
        grossAmount: Math.max(0, delta),
        netProfit: delta,
        note: `admin:${userId}:${text}`,
      });
      await clearAdminState(db, userId);
      await sendText(env, chatId, `✅ Saldo de <b>${escapeHtml(u.username || u.user_id)}</b>: <b>${fmtMoney(newBal)} fichas</b>`, adminMainKeyboard(maint));
      try { await sendText(env, Number(u.user_id), `💎 Ajuste de saldo (${delta > 0 ? `+${fmtMoney(delta)}` : fmtMoney(delta)}): <b>${fmtMoney(newBal)} fichas</b>.`); } catch {}
      return;
    }
  }

  const draft = await getDraft(db, userId);
  if (draft.mode === "awaiting_withdraw_account") {
    await setWithdrawAccount(db, userId, text);
    await saveDraft(db, userId, { ...draft, mode: "simple", withdrawAccount: text });
    await showWithdrawScreen(env, db, chatId, userId, username);
    return;
  }

  if (draft.mode === "awaiting_deposit_amount") {
    const amt = roundMoney(Number(text.replace(",", ".")));
    const cur = normalizeCurrency(draft.cashCurrency || "CUP");
    const limits = await getLimitsConfig(db);
    const check = validateCashAmount(limits, "DEPOSIT", cur, amt);
    if (!check.ok) {
      await sendText(env, chatId, `⚠️ ${check.reason} Inténtalo de nuevo en <b>${cur}</b>:`);
      return;
    }
    try {
      await db.prepare(
        `INSERT INTO cash_requests (user_id, username, req_type, currency, method, amount, status)
         VALUES (?1, ?2, 'DEPOSIT', ?3, 'MANUAL', ?4, 'PENDING')`
      ).bind(userId, username, cur, amt).run();
    } catch {}
    await saveDraft(db, userId, { ...draft, mode: "simple", items: [] });
    await sendText(env, chatId, `✅ Solicitud de depósito registrada por <b>${fmtMoney(amt)} ${cur}</b>. Queda pendiente de revisión.`, mainUserKeyboard());
    for (const aid of parseAdminIds(env)) {
      try {
        await sendText(env, Number(aid), `🏦 <b>DEPÓSITO PENDIENTE</b>\n👤 ${escapeHtml(username)} (<code>${userId}</code>)\n💵 <b>${fmtMoney(amt)} ${cur}</b>`);
      } catch {}
    }
    return;
  }

  if (draft.mode === "awaiting_slip_stake") {
    const stake = roundMoney(Number(text.replace(",", ".")));
    const slip = await getSlipItems(db, userId);
    if (!slip.length) {
      await saveDraft(db, userId, { ...draft, mode: draft.prevMode || "simple" });
      await showMainMenu(env, db, chatId, userId, username);
      return;
    }
    const isCombo = draft.prevMode === "combo" && slip.length > 1;
    const check = await validateBetStake(db, stake, isCombo, slip.length);
    if (!check.ok) { await sendText(env, chatId, check.reason); return; }

    const activeSlip = isCombo ? slip : [slip[slip.length - 1]];
    const betItems = activeSlip.map((x) => ({
      id: Number(x.market_id),
      parentId: Number(x.match_id),
      title: `${x.home_team} vs ${x.away_team} — ${x.label}`,
      odd: roundOdd(x.odds_snapshot ?? x.odds),
    }));
    const totalOdd = calcCombinedOdd(betItems);
    const pot = roundMoney(stake * totalOdd);

    const debit = await db.prepare(
      `UPDATE users SET balance = ROUND(balance - ?1, 2) WHERE user_id=?2 AND balance >= ?1`
    ).bind(stake, userId).run();
    if (!debit?.meta?.changes) {
      await sendText(env, chatId, "❌ Saldo insuficiente.");
      return;
    }

    const now = new Date().toISOString();
    const ins = await db.prepare(
      `INSERT INTO bets (user_id, selections_json, stake, total_odd, potential_win, status, created_at)
       VALUES (?1,?2,?3,?4,?5,'pending',?6)`
    ).bind(userId, JSON.stringify({ type: isCombo ? "combo" : "simple", items: betItems }), stake, totalOdd, pot, now).run();
    const betId = Number(ins?.meta?.last_row_id || 0);

    for (const it of betItems) {
      await db.prepare(
        `INSERT INTO ticket_legs (bet_id, sport, match_id, market_type, metric_key, selection, odd, status, created_at)
         VALUES (?1,'general',?2,'1X2','default',?3,?4,'pending',?5)`
      ).bind(betId, String(it.parentId), String(it.title), Number(it.odd || 1), now).run().catch(() => {});
    }

    await writeLedger(db, {
      userId,
      refType: "bet",
      refId: String(betId),
      deltaBalance: -stake,
      stakeAmount: stake,
      grossAmount: 0,
      netProfit: -stake,
      note: isCombo ? "combo_slip_stake" : "simple_slip_stake",
    });

    const user = await ensureUser(db, userId, username);
    const photoFileId = activeSlip[0]?.photo_file_id || null;
    const ticketMsgId = await publishTicketToChannel(env, betId, user, betItems, stake, totalOdd, pot, isCombo, photoFileId).catch(() => null);
    if (ticketMsgId) {
      await db.prepare(`UPDATE bets SET ticket_msg_id=?1 WHERE id=?2`).bind(ticketMsgId, betId).run().catch(() => {});
    }

    await db.prepare(`DELETE FROM bet_slip_items WHERE user_id=?1`).bind(userId).run();
    await saveDraft(db, userId, { ...draft, mode: draft.prevMode === "combo" ? "combo" : "simple", items: [] });

    await sendText(
      env,
      chatId,
      `✅ <b>APUESTA #${betId} (${isCombo ? "COMBINADA" : "SIMPLE"})</b>\n` +
        betItems.map((x, i) => `${i + 1}. ${escapeHtml(x.title)} (@${fmtOdd(x.odd)})`).join("\n") +
        `\n💵 Stake: <b>${fmtMoney(stake)} fichas</b> @<b>${fmtOdd(totalOdd)}</b>\n🏆 Retorno bruto: <b>${fmtMoney(pot)} fichas</b>\n💰 Saldo: <b>${fmtMoney(user.balance)} fichas</b>`,
      mainUserKeyboard()
    );
    return;
  }

  if (draft.mode === "awaiting_stake") {
    const stake = roundMoney(Number(text.replace(",", ".")));
    const items = Array.isArray(draft.items) ? draft.items : [];
    if (!items.length) { await saveDraft(db, userId, { mode: "simple", items: [] }); await showMainMenu(env, db, chatId, userId, username); return; }

    const isCombo = draft.prevMode === "combo" && items.length > 1;
    const check = await validateBetStake(db, stake, isCombo, items.length);
    if (!check.ok) { await sendText(env, chatId, check.reason); return; }

    const betItems = isCombo ? items : [items[items.length - 1]];
    const totalOdd = calcCombinedOdd(betItems);
    const pot = roundMoney(stake * totalOdd);

    const debit = await db.prepare(
      `UPDATE users SET balance = ROUND(balance - ?1, 2) WHERE user_id=?2 AND balance >= ?1`
    ).bind(stake, userId).run();
    if (!debit?.meta?.changes) {
      await sendText(env, chatId, "❌ Saldo insuficiente.");
      return;
    }

    const now = new Date().toISOString();
    const ins = await db.prepare(
      `INSERT INTO bets (user_id, selections_json, stake, total_odd, potential_win, status, created_at)
       VALUES (?1,?2,?3,?4,?5,'pending',?6)`
    ).bind(userId, JSON.stringify({ type: isCombo ? "combo" : "simple", items: betItems }), stake, totalOdd, pot, now).run();
    const betId = Number(ins?.meta?.last_row_id || 0);

    for (const it of betItems) {
      await db.prepare(
        `INSERT INTO ticket_legs (bet_id, sport, match_id, market_type, metric_key, selection, odd, status, created_at)
         VALUES (?1,'general',?2,'pick','default',?3,?4,'pending',?5)`
      ).bind(betId, String(it.parentId || it.id || ""), String(it.title), Number(it.odd || 1), now).run().catch(() => {});
    }

    await writeLedger(db, {
      userId,
      refType: "bet",
      refId: String(betId),
      deltaBalance: -stake,
      stakeAmount: stake,
      grossAmount: 0,
      netProfit: -stake,
      note: isCombo ? "combo_stake" : "simple_stake",
    });

    const user = await ensureUser(db, userId, username);
    const ticketMsgId = await publishTicketToChannel(env, betId, user, betItems, stake, totalOdd, pot, isCombo).catch(() => null);
    if (ticketMsgId) {
      await db.prepare(`UPDATE bets SET ticket_msg_id=?1 WHERE id=?2`).bind(ticketMsgId, betId).run().catch(() => {});
    }

    await saveDraft(db, userId, { ...draft, mode: draft.prevMode === "combo" ? "combo" : "simple", items: [] });
    await sendText(
      env,
      chatId,
      `✅ <b>APUESTA #${betId} (${isCombo ? "COMBINADA" : "SIMPLE"})</b>\n` +
        betItems.map((x, i) => `${i + 1}. ${escapeHtml(x.title)} (@${fmtOdd(x.odd)})`).join("\n") +
        `\n💵 Stake: <b>${fmtMoney(stake)} fichas</b> @<b>${fmtOdd(totalOdd)}</b>\n🏆 Retorno bruto: <b>${fmtMoney(pot)} fichas</b>\n💰 Saldo: <b>${fmtMoney(user.balance)} fichas</b>`,
      mainUserKeyboard()
    );
    return;
  }

  if (draft.mode === "awaiting_transfer_target") {
    const rec = /^\d+$/.test(text)
      ? await db.prepare(`SELECT user_id, username, balance FROM users WHERE user_id=?1`).bind(text).first()
      : await db.prepare(`SELECT user_id, username, balance FROM users WHERE LOWER(username)=LOWER(?1)`).bind(text.startsWith("@") ? text : `@${text}`).first();
    if (!rec || String(rec.user_id) === userId) { await sendText(env, chatId, "⚠️ Destino no válido:"); return; }
    await saveDraft(db, userId, { ...draft, mode: "awaiting_transfer_amount", transferToId: String(rec.user_id), transferToName: rec.username || `ID ${rec.user_id}` });
    await sendText(env, chatId, `💸 Destino: <b>${escapeHtml(rec.username || rec.user_id)}</b>. ¿Cuántas fichas?`);
    return;
  }

  if (draft.mode === "awaiting_transfer_amount") {
    const amt = roundMoney(Number(text.replace(",", ".")));
    if (!Number.isFinite(amt) || amt <= 0) { await sendText(env, chatId, "⚠️ Cantidad > 0:"); return; }
    const debit = await db.prepare(`UPDATE users SET balance = ROUND(balance - ?1, 2) WHERE user_id=?2 AND balance >= ?1`).bind(amt, userId).run();
    if (!debit?.meta?.changes) { await sendText(env, chatId, "❌ Saldo insuficiente."); return; }
    const toId = String(draft.transferToId);
    await ensureUser(db, toId, null);
    await db.prepare(`UPDATE users SET balance = ROUND(balance + ?1, 2) WHERE user_id=?2`).bind(amt, toId).run();
    await writeLedger(db, { userId, refType: "transfer_out", refId: toId, deltaBalance: -amt, note: `to:${toId}` });
    await writeLedger(db, { userId: toId, refType: "transfer_in", refId: userId, deltaBalance: amt, note: `from:${userId}` });
    await saveDraft(db, userId, { ...draft, mode: "simple", items: [] });
    const sender = await ensureUser(db, userId, username);
    await sendText(env, chatId, `✅ Enviaste <b>${fmtMoney(amt)} fichas</b>. Saldo: <b>${fmtMoney(sender.balance)} fichas</b>`, mainUserKeyboard());
    try { await sendText(env, Number(toId), `💸 Recibiste <b>${fmtMoney(amt)} fichas</b> de <b>${escapeHtml(sender.username)}</b>.`); } catch {}
    return;
  }

  if (draft.mode === "awaiting_withdraw_amount") {
    const amt = roundMoney(Number(text.replace(",", ".")));
    const cur = normalizeCurrency(draft.cashCurrency || "CUP");
    const limits = await getLimitsConfig(db);
    const check = validateCashAmount(limits, "WITHDRAW", cur, amt);
    if (!check.ok) { await sendText(env, chatId, `⚠️ ${check.reason}`); return; }
    const acc = await getWithdrawAccount(db, userId);
    if (!acc) { await sendText(env, chatId, "⚠️ Cuenta inválida."); return; }
    const debit = await db.prepare(`UPDATE users SET balance = ROUND(balance - ?1, 2) WHERE user_id=?2 AND balance >= ?1`).bind(amt, userId).run();
    if (!debit?.meta?.changes) { await sendText(env, chatId, "❌ Saldo insuficiente."); return; }
    const wdId = await createWithdrawalRecord(db, userId, amt, acc, cur);
    await writeLedger(db, { userId, refType: "withdraw", refId: String(wdId), deltaBalance: -amt, note: `wd:${cur}:${acc}` });
    await saveDraft(db, userId, { ...draft, mode: "simple", items: [] });
    const u = await ensureUser(db, userId, username);
    await sendText(env, chatId, `✅ Retirada #${wdId} por <b>${fmtMoney(amt)} ${cur}</b>. Saldo: <b>${fmtMoney(u.balance)} fichas</b>`, mainUserKeyboard());
    for (const aid of parseAdminIds(env)) {
      try {
        await sendText(env, Number(aid), `🎫 <b>RETIRADA #${wdId}</b>\n👤 ${escapeHtml(u.username)} (<code>${userId}</code>)\n💵 <b>${fmtMoney(amt)} ${cur}</b> → <code>${escapeHtml(acc)}</code>`, {
          inline_keyboard: [[{ text: "✅ Pagada", callback_data: `adm:wd_paid:${wdId}` }, { text: "↩️ Reembolsar", callback_data: `adm:wd_refund:${wdId}` }]],
        });
      } catch {}
    }
    return;
  }

  await showMainMenu(env, db, chatId, userId, username);
}

async function handlePhotoMessage(env, db, msg) {
  const userId = String(msg.from.id);
  if (!isAdmin(userId, env)) return;
  const fileId = msg.photo?.[msg.photo.length - 1]?.file_id;
  if (!fileId) return;

  const st = await getAdminState(db, userId);
  if (st?.step === "set_photo") {
    await db.prepare(`UPDATE nodes SET photo_file_id=?1 WHERE id=?2`).bind(fileId, Number(st.nodeId)).run();
    await clearAdminState(db, userId);
    await showAdminNodes(env, db, msg.chat.id, userId, Number(st.nodeId));
    return;
  }

  if (st?.step === "upload_match" || (msg.caption && msg.caption.includes("|"))) {
    const parsed = parseMatchCaption(msg.caption);
    if (!parsed) {
      await sendText(
        env,
        msg.chat.id,
        "⚠️ Formato inválido. Usa:\n" +
          "• 1X2 (3 cuotas): <code>Liga | Local vs Visitante | 2026-12-20 21:00 | 1.85 | 3.60 | 4.20</code>\n" +
          "• ML (2 cuotas): <code>NBA | Local vs Visitante | 2026-12-23 02:00 | 1.90 | 1.95</code>"
      );
      return;
    }
    const matchId = await createMatchFromPhoto(db, parsed, fileId);
    await clearAdminState(db, userId);
    if (!matchId) { await sendText(env, msg.chat.id, "❌ Error guardando partido."); return; }
    await sendText(env, msg.chat.id, `✅ Partido #${matchId} (${parsed.marketCode}) creado. Vista previa:`);
    await showMatchCard(env, db, msg.chat.id, userId, matchId);
  }
}

async function handleCallbackQuery(env, db, cq) {
  const cqId = cq.id;
  const chatId = cq.message.chat.id;
  const userId = String(cq.from.id);
  const username = cq.from.username || cq.from.first_name || `ID ${userId}`;
  const data = cq.data || "";
  await ensureUser(db, userId, username);

  const maint = await isMaintenanceOn(db);
  if (maint && !isAdmin(userId, env) && !data.startsWith("adm:")) {
    await answerCb(env, cqId, "Bot en mantenimiento.", true);
    return;
  }

  if (data === "noop") { await answerCb(env, cqId, "Cerrado."); return; }
  if (data === "menu:home") { await answerCb(env, cqId); await showMainMenu(env, db, chatId, userId, username); return; }
  if (data === "menu:rules") { await answerCb(env, cqId); await showRulesScreen(env, db, chatId); return; }
  if (data === "menu:matches") { await answerCb(env, cqId); await showMatchesList(env, db, chatId, userId); return; }
  if (data.startsWith("mshow:")) {
    await answerCb(env, cqId);
    await showMatchCard(env, db, chatId, userId, Number(data.split(":")[1] || 0));
    return;
  }
  if (data.startsWith("mmode:")) {
    const [, matchIdStr, newMode] = data.split(":");
    const d = await getDraft(db, userId);
    const mode = newMode === "combo" ? "combo" : "simple";
    await saveDraft(db, userId, { ...d, mode });
    await answerCb(env, cqId, mode === "combo" ? "Modo Combinada" : "Modo Simple");
    await showMatchCard(env, db, chatId, userId, Number(matchIdStr || 0));
    return;
  }
  if (data.startsWith("mpick:")) {
    const [, matchIdStr, marketIdStr] = data.split(":");
    const matchId = Number(matchIdStr || 0);
    const marketId = Number(marketIdStr || 0);
    const mk = await db.prepare(
      `SELECT mk.*, m.status FROM match_markets mk JOIN matches m ON m.id = mk.match_id
       WHERE mk.id=?1 AND mk.match_id=?2 AND mk.is_active=1 AND m.status='open'`
    ).bind(marketId, matchId).first();
    if (!mk) { await answerCb(env, cqId, "Mercado no disponible.", true); return; }

    const d = await getDraft(db, userId);
    const mode = d.mode === "combo" ? "combo" : "simple";
    const existing = await db.prepare(
      `SELECT id, market_id FROM bet_slip_items WHERE user_id=?1 AND match_id=?2`
    ).bind(userId, matchId).first();

    if (mode === "combo" && existing && Number(existing.market_id) !== marketId) {
      await answerCb(env, cqId, "Ya tienes una selección de este partido en la combinada.", true);
      return;
    }

    if (mode === "simple") {
      await db.prepare(`DELETE FROM bet_slip_items WHERE user_id=?1`).bind(userId).run();
    }

    await db.prepare(
      `INSERT INTO bet_slip_items (user_id, match_id, market_id, selection_key, odds_snapshot)
       VALUES (?1,?2,?3,?4,?5)
       ON CONFLICT(user_id, match_id, market_id) DO UPDATE SET odds_snapshot=?5`
    ).bind(userId, matchId, marketId, String(mk.selection_key), roundOdd(mk.odds)).run();

    await answerCb(env, cqId, `+ ${mk.label} (@${fmtOdd(mk.odds)})`);
    await showMatchCard(env, db, chatId, userId, matchId);
    return;
  }
  if (data.startsWith("mslip:open:")) {
    const matchId = Number(data.split(":")[2] || 0);
    await answerCb(env, cqId);
    await showMatchSlip(env, db, chatId, userId, matchId);
    return;
  }
  if (data.startsWith("mslip:mode:")) {
    const [, , matchIdStr, newMode] = data.split(":");
    const d = await getDraft(db, userId);
    await saveDraft(db, userId, { ...d, mode: newMode === "combo" ? "combo" : "simple" });
    await answerCb(env, cqId, "Modo actualizado.");
    await showMatchSlip(env, db, chatId, userId, Number(matchIdStr || 0));
    return;
  }
  if (data.startsWith("mslip:clear:")) {
    const matchId = Number(data.split(":")[2] || 0);
    await db.prepare(`DELETE FROM bet_slip_items WHERE user_id=?1`).bind(userId).run();
    await answerCb(env, cqId, "Boleto limpiado.");
    await showMatchSlip(env, db, chatId, userId, matchId);
    return;
  }
  if (data.startsWith("mslip:stake:")) {
    const matchId = Number(data.split(":")[2] || 0);
    const slip = await getSlipItems(db, userId);
    if (!slip.length) { await answerCb(env, cqId, "Boleto vacío.", true); return; }
    const d = await getDraft(db, userId);
    const mode = d.mode === "combo" ? "combo" : "simple";
    const active = mode === "combo" ? slip : [slip[slip.length - 1]];
    const odd = calcCombinedOdd(active.map((x) => ({ odd: x.odds_snapshot ?? x.odds })));
    await saveDraft(db, userId, { ...d, mode: "awaiting_slip_stake", prevMode: mode, slipReturnMatchId: matchId });
    await answerCb(env, cqId);
    await sendText(env, chatId, `💵 Cuota: <b>@${fmtOdd(odd)}</b>. Escribe tu stake en fichas:`);
    return;
  }

  if (data.startsWith("menu:bet:")) { await answerCb(env, cqId); await showBetBuilder(env, db, chatId, userId, username, Number(data.split(":")[2] || 0)); return; }
  if (data === "menu:casino") { await answerCb(env, cqId); await showCasinoScreen(env, db, chatId, userId, username); return; }
  if (data.startsWith("casino:spin:")) { await answerCb(env, cqId); await playCasinoSpin(env, db, chatId, userId, username, Number(data.split(":")[2] || 0)); return; }
  if (data === "menu:balance") { await answerCb(env, cqId); await showBalanceScreen(env, db, chatId, userId, username); return; }
  if (data === "menu:stats") { await answerCb(env, cqId); await showStatsScreen(env, db, chatId, userId, username); return; }
  if (data === "menu:deposit") { await answerCb(env, cqId); await showDepositScreen(env, db, chatId, userId); return; }
  if (data === "dep:cur:") {}
  if (data.startsWith("dep:cur:")) {
    const cur = normalizeCurrency(data.split(":")[2]);
    const limits = await getLimitsConfig(db);
    const d = await getDraft(db, userId);
    await saveDraft(db, userId, { ...d, mode: "awaiting_deposit_amount", cashCurrency: cur });
    await answerCb(env, cqId);
    const min = cur === "CUP" ? limits.min_deposit_cup : limits.min_deposit_fx;
    const max = cur === "CUP" ? limits.max_deposit_cup : limits.max_deposit_fx;
    await sendText(env, chatId, `➕ Escribe el importe a depositar en <b>${cur}</b> (mín. ${fmtMoney(min)} · máx. ${fmtMoney(max)}):`);
    return;
  }
  if (data === "menu:withdraw") { await answerCb(env, cqId); await showWithdrawScreen(env, db, chatId, userId, username); return; }
  if (data.startsWith("wd:cur:")) {
    const cur = normalizeCurrency(data.split(":")[2]);
    if (cur === "EUR" || cur === "USD") {
      const okFx = await hasPriorFxDeposit(db, userId, cur);
      if (!okFx) {
        await answerCb(env, cqId, `Necesitas un depósito previo en ${cur}. Retira en CUP.`, true);
        return;
      }
    }
    const limits = await getLimitsConfig(db);
    const d = await getDraft(db, userId);
    await saveDraft(db, userId, { ...d, mode: "awaiting_withdraw_amount", cashCurrency: cur });
    await answerCb(env, cqId);
    const min = cur === "CUP" ? limits.min_withdraw_cup : limits.min_withdraw_fx;
    const max = cur === "CUP" ? limits.max_withdraw_cup : limits.max_withdraw_fx;
    await sendText(env, chatId, `➖ Escribe la cifra a retirar en <b>${cur}</b> (mín. ${fmtMoney(min)} · máx. ${fmtMoney(max)}):`);
    return;
  }
  if (data === "wd:change_acc") {
    const d = await getDraft(db, userId);
    await saveDraft(db, userId, { ...d, mode: "awaiting_withdraw_account" });
    await answerCb(env, cqId);
    await sendText(env, chatId, "✏️ Nueva cuenta de retiro:");
    return;
  }
  if (data === "wd:ask_amount") {
    const d = await getDraft(db, userId);
    await saveDraft(db, userId, { ...d, mode: "awaiting_withdraw_amount", cashCurrency: "CUP" });
    await answerCb(env, cqId);
    await sendText(env, chatId, "💵 Cifra a retirar en CUP:");
    return;
  }
  if (data === "menu:transfer") {
    const d = await getDraft(db, userId);
    await saveDraft(db, userId, { ...d, mode: "awaiting_transfer_target" });
    await answerCb(env, cqId);
    await sendText(env, chatId, "💸 @usuario o ID destino:");
    return;
  }
  if (data.startsWith("menu:mybets:")) {
    await answerCb(env, cqId);
    const filter = data.split(":")[2] || "all";
    const rows = filter === "all"
      ? (await db.prepare(`SELECT * FROM bets WHERE user_id=?1 ORDER BY id DESC LIMIT 8`).bind(userId).all()).results || []
      : (await db.prepare(`SELECT * FROM bets WHERE user_id=?1 AND status=?2 ORDER BY id DESC LIMIT 8`).bind(userId, filter).all()).results || [];
    const out = rows.length
      ? rows.map((b) => `#${b.id} [<b>${String(b.status).toUpperCase()}</b>] ${fmtMoney(b.stake)} @${fmtOdd(b.total_odd)} → <b>${fmtMoney(b.potential_win)} fichas</b>`).join("\n")
      : "Sin apuestas en ese filtro.";
    await sendText(env, chatId, `📜 <b>MIS APUESTAS (${filter.toUpperCase()})</b>\n\n${out}`, {
      inline_keyboard: [
        [{ text: "Todas", callback_data: "menu:mybets:all" }, { text: "Pendientes", callback_data: "menu:mybets:pending" }, { text: "Ganadas", callback_data: "menu:mybets:won" }],
        [{ text: "🏠 Menú", callback_data: "menu:home" }],
      ],
    });
    return;
  }
  if (data.startsWith("pick:add:")) {
    const [, , nid, pid] = data.split(":");
    const node = await getNodeById(db, Number(nid));
    if (!node || Number(node.is_open) === 0) { await answerCb(env, cqId, "Cerrado.", true); return; }
    const d = await getDraft(db, userId);
    const mode = d.mode === "combo" ? "combo" : "simple";
    const item = { id: Number(node.id), parentId: Number(node.parent_id || 0), title: String(node.title), odd: roundOdd(node.odd || DEFAULT_ODD) };
    const nextItems = mode === "combo" ? [...(d.items || []), item] : [item];
    await saveDraft(db, userId, { ...d, mode, items: nextItems });
    await answerCb(env, cqId, `+ ${node.title}`);
    await showBetBuilder(env, db, chatId, userId, username, Number(pid || 0));
    return;
  }
  if (data.startsWith("mode:set:")) {
    const [, , newMode, pid] = data.split(":");
    const d = await getDraft(db, userId);
    const items = newMode === "simple" && (d.items || []).length > 1 ? [d.items[d.items.length - 1]] : (d.items || []);
    await saveDraft(db, userId, { ...d, mode: newMode === "combo" ? "combo" : "simple", items });
    await answerCb(env, cqId, "Modo actualizado.");
    await showBetBuilder(env, db, chatId, userId, username, Number(pid || 0));
    return;
  }
  if (data.startsWith("draft:clear:")) {
    const pid = Number(data.split(":")[2] || 0);
    const d = await getDraft(db, userId);
    await saveDraft(db, userId, { ...d, mode: d.mode === "combo" ? "combo" : "simple", items: [] });
    await answerCb(env, cqId, "Limpio.");
    await showBetBuilder(env, db, chatId, userId, username, pid);
    return;
  }
  if (data.startsWith("stake:ask:")) {
    const d = await getDraft(db, userId);
    if (!d.items?.length) { await answerCb(env, cqId, "Boleto vacío.", true); return; }
    const isCombo = d.mode === "combo" && d.items.length > 1;
    const odd = calcCombinedOdd(isCombo ? d.items : [d.items[d.items.length - 1]]);
    await saveDraft(db, userId, { ...d, mode: "awaiting_stake", prevMode: d.mode === "combo" ? "combo" : "simple", items: d.items });
    await answerCb(env, cqId);
    await sendText(env, chatId, `💵 Cuota: <b>@${fmtOdd(odd)}</b>. Escribe tu stake en fichas:`);
    return;
  }

  if (data.startsWith("adm:")) {
    if (!isAdmin(userId, env)) { await answerCb(env, cqId, "Solo admin.", true); return; }
    const parts = data.split(":");
    if (data === "adm:home") { await answerCb(env, cqId); await showAdminPanel(env, db, chatId, userId); return; }
    if (data === "adm:cash") { await answerCb(env, cqId); await showAdminCashRequests(env, db, chatId); return; }
    if (data === "adm:broadcast_ask") {
      await setAdminState(db, userId, { step: "broadcast_text" });
      await answerCb(env, cqId);
      await sendText(env, chatId, "📣 Escribe el mensaje para difundir a todos los usuarios:");
      return;
    }
    if (data === "adm:broadcast_go") {
      const st = await getAdminState(db, userId);
      await clearAdminState(db, userId);
      await answerCb(env, cqId, "Enviando...");
      if (st?.text) await runBroadcast(env, db, chatId, st.text);
      return;
    }
    if (data.startsWith("adm:cash_ok:") || data.startsWith("adm:cash_no:")) {
      const approve = data.startsWith("adm:cash_ok:");
      const reqId = Number(parts[2]);
      const reqRow = await db.prepare(`SELECT * FROM cash_requests WHERE id=?1 AND status='PENDING'`).bind(reqId).first();
      if (!reqRow) { await answerCb(env, cqId, "Ya gestionada.", true); return; }
      await db.prepare(`UPDATE cash_requests SET status=?1 WHERE id=?2`).bind(approve ? "APPROVED" : "REJECTED", reqId).run();
      if (approve && String(reqRow.req_type).toUpperCase().includes("DEP")) {
        const amt = roundMoney(reqRow.amount || 0);
        const cur = normalizeCurrency(reqRow.currency || "CUP");
        await db.prepare(`UPDATE users SET balance = ROUND(balance + ?1, 2) WHERE user_id=?2`).bind(amt, String(reqRow.user_id)).run();
        await writeLedger(db, { userId: reqRow.user_id, refType: "deposit", refId: `cash_${reqId}`, deltaBalance: amt, grossAmount: amt, netProfit: amt, note: `cash_approved:${cur}` });
      }
      await answerCb(env, cqId, approve ? "Aprobada." : "Rechazada.");
      try { await sendText(env, Number(reqRow.user_id), approve ? `✅ Solicitud de caja #${reqId} aprobada.` : `❌ Solicitud de caja #${reqId} rechazada.`); } catch {}
      return;
    }
    if (data === "adm:upload_match") {
      await setAdminState(db, userId, { step: "upload_match" });
      await answerCb(env, cqId);
      await sendText(
        env,
        chatId,
        "📸 Envía la captura recortada con el caption:\n" +
          "• 1X2 (3 cuotas): <code>Liga | Local vs Visitante | 2026-12-20 21:00 | 1.85 | 3.60 | 4.20</code>\n" +
          "• ML (2 cuotas): <code>NBA | Local vs Visitante | 2026-12-23 02:00 | 1.90 | 1.95</code>"
      );
      return;
    }
    if (data === "adm:maint_toggle") {
      const next = maint ? "0" : "1";
      await setSetting(db, "maintenance_mode", next, 1);
      await answerCb(env, cqId, next === "1" ? "Mantenimiento ON" : "Mantenimiento OFF");
      await showAdminPanel(env, db, chatId, userId);
      return;
    }
    if (data === "adm:settings") {
      await answerCb(env, cqId);
      const rows = (await db.prepare(`SELECT key, value, enabled FROM bot_settings ORDER BY key`).all()).results || [];
      const kb = rows.map((r) => ([
        { text: `${Number(r.enabled) ? "🟢" : "⚪"} ${r.key}: ${r.value}`, callback_data: `adm:set_edit:${r.key}` },
        { text: Number(r.enabled) ? "OFF" : "ON", callback_data: `adm:set_tog:${r.key}` },
      ]));
      kb.push([{ text: "🛠 Admin", callback_data: "adm:home" }]);
      await sendText(env, chatId, "⚙️ <b>REGLAS D1</b> (toca para editar o apagar):", { inline_keyboard: kb });
      return;
    }
    if (data.startsWith("adm:set_edit:")) {
      const key = parts[2];
      await setAdminState(db, userId, { step: "set_setting_val", key });
      await answerCb(env, cqId);
      await sendText(env, chatId, `✏️ Nuevo valor para <code>${escapeHtml(key)}</code>:`);
      return;
    }
    if (data.startsWith("adm:set_tog:")) {
      const key = parts[2];
      const cur = await getSettingRow(db, key, "0", 1);
      await setSetting(db, key, cur.value, cur.enabled ? 0 : 1);
      await answerCb(env, cqId, "Actualizado.");
      await handleCallbackQuery(env, db, { ...cq, data: "adm:settings" });
      return;
    }
    if (data === "adm:metrics") {
      await answerCb(env, cqId);
      const day = new Date().toISOString().slice(0, 10);
      const m = await db.prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(stake),0) AS vol,
                COALESCE(SUM(CASE WHEN status='won' THEN potential_win WHEN status='void' THEN stake ELSE 0 END),0) AS paid
         FROM bets WHERE created_at LIKE ?1`
      ).bind(`${day}%`).first();
      const net = roundMoney(Number(m?.vol || 0) - Number(m?.paid || 0));
      await sendText(env, chatId, `📈 <b>MÉTRICAS (${day})</b>\n• Tickets: <b>${m?.cnt || 0}</b>\n• Volumen: <b>${fmtMoney(m?.vol || 0)} fichas</b>\n• Pagado bruto: <b>${fmtMoney(m?.paid || 0)} fichas</b>\n• Neto casa: <b>${fmtMoney(net)} fichas</b>`, adminMainKeyboard(maint));
      return;
    }
    if (data === "adm:editdep") {
      await setAdminState(db, userId, { step: "edit_deposit" });
      await answerCb(env, cqId);
      await sendText(env, chatId, "🏦 Nuevo texto de depósito:");
      return;
    }
    if (data === "adm:lookup") {
      await setAdminState(db, userId, { step: "lookup_user" });
      await answerCb(env, cqId);
      await sendText(env, chatId, "🔎 @usuario o ID:");
      return;
    }
    if (data.startsWith("adm:setbal_id:")) {
      await setAdminState(db, userId, { step: "setbal_amount", targetUserId: String(parts[2]) });
      await answerCb(env, cqId);
      await sendText(env, chatId, "💎 Delta (ej. <code>500</code> o <code>-100</code>):");
      return;
    }
    if (data.startsWith("adm:wd_paid:")) {
      const wdId = Number(parts[2]);
      const rec = await getWithdrawalRecord(db, wdId);
      if (!rec || rec.status !== "pending") { await answerCb(env, cqId, "Ya gestionado.", true); return; }
      await updateWithdrawalStatus(db, wdId, "paid");
      await answerCb(env, cqId, "Pagada.");
      await sendText(env, chatId, `✅ Retirada #${wdId} pagada.`);
      try { await sendText(env, Number(rec.user_id), `✅ Retirada #${wdId} enviada a <code>${escapeHtml(rec.account)}</code>.`); } catch {}
      return;
    }
    if (data.startsWith("adm:wd_refund:")) {
      const wdId = Number(parts[2]);
      const rec = await getWithdrawalRecord(db, wdId);
      if (!rec || rec.status !== "pending") { await answerCb(env, cqId, "Ya gestionado.", true); return; }
      await updateWithdrawalStatus(db, wdId, "refunded");
      await db.prepare(`UPDATE users SET balance = ROUND(balance + ?1, 2) WHERE user_id=?2`).bind(roundMoney(rec.amount || 0), String(rec.user_id)).run();
      await writeLedger(db, { userId: rec.user_id, refType: "refund", refId: `wd_${wdId}`, deltaBalance: roundMoney(rec.amount || 0), note: "wd_refund" });
      await answerCb(env, cqId, "Reembolsada.");
      try { await sendText(env, Number(rec.user_id), `↩️ Retirada #${wdId} reembolsada.`); } catch {}
      return;
    }
    if (data.startsWith("adm:move:")) {
      const nodeId = Number(parts[2] || 0);
      const dir = parts[3] === "up" ? "up" : "down";
      const parentId = Number(parts[4] || 0);
      const ok = await moveNodeOrder(db, nodeId, dir);
      await answerCb(env, cqId, ok ? "Orden actualizado." : "No se puede mover más.");
      await showAdminNodes(env, db, chatId, userId, parentId);
      return;
    }
    if (data.startsWith("adm:nodes:")) { await answerCb(env, cqId); await showAdminNodes(env, db, chatId, userId, Number(parts[2] || 0)); return; }
    if (data.startsWith("adm:node:")) { await answerCb(env, cqId); await showAdminNodes(env, db, chatId, userId, Number(parts[2] || 0)); return; }
    if (data.startsWith("adm:addnode:")) {
      await setAdminState(db, userId, { step: "add_node_title", nodeType: parts[2] === "pick" ? "pick" : "folder", parentId: Number(parts[3] || 0) });
      await answerCb(env, cqId);
      await sendText(env, chatId, "✍️ Nombre del botón:");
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
      await sendText(env, chatId, "💹 Nueva cuota:");
      return;
    }
    if (data.startsWith("adm:setphoto:")) {
      await setAdminState(db, userId, { step: "set_photo", nodeId: Number(parts[2]) });
      await answerCb(env, cqId);
      await sendText(env, chatId, "🖼 Envía la foto:");
      return;
    }
    if (data.startsWith("adm:toggle:")) {
      const n = await getNodeById(db, Number(parts[2]));
      if (n) await db.prepare(`UPDATE nodes SET is_open=?1 WHERE id=?2`).bind(Number(n.is_open) === 1 ? 0 : 1, Number(n.id)).run();
      await answerCb(env, cqId, "Actualizado.");
      await showAdminNodes(env, db, chatId, userId, Number(parts[2]));
      return;
    }
    if (data.startsWith("adm:confirm_delnode:")) {
      const nid = Number(parts[2]);
      await answerCb(env, cqId);
      await sendText(env, chatId, `⚠️ ¿Eliminar nodo #${nid} y sus hijos?`, {
        inline_keyboard: [[{ text: "✅ Sí, borrar", callback_data: `adm:delnode:${nid}` }, { text: "❌ Cancelar", callback_data: `adm:nodes:${nid}` }]],
      });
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
      await sendText(env, chatId, "💎 @usuario o ID:");
      return;
    }
    if (data === "adm:users") {
      await answerCb(env, cqId);
      const list = (await db.prepare(`SELECT user_id, username, balance FROM users ORDER BY balance DESC LIMIT 20`).all()).results || [];
      await sendText(env, chatId, "👥 <b>USUARIOS</b>\n\n" + (list.map((u) => `• ${escapeHtml(u.username || u.user_id)} (<code>${u.user_id}</code>): <b>${fmtMoney(u.balance)} fichas</b>`).join("\n") || "Vacío"), adminMainKeyboard(maint));
      return;
    }
    if (data.startsWith("adm:bets:")) {
      await answerCb(env, cqId);
      const stFilter = parts[2] === "review" ? "review" : "pending";
      const rows = (await db.prepare(`SELECT * FROM bets WHERE status=?1 ORDER BY id ASC LIMIT 8`).bind(stFilter).all()).results || [];
      if (!rows.length) {
        await sendText(env, chatId, `✅ Sin apuestas en ${stFilter}.`, {
          inline_keyboard: [[{ text: "Ver revisión", callback_data: "adm:bets:review" }, { text: "Ver pendientes", callback_data: "adm:bets:pending" }, { text: "🛠 Admin", callback_data: "adm:home" }]],
        });
        return;
      }
      for (const b of rows) {
        await sendText(env, chatId, `#${b.id} | <code>${b.user_id}</code> | ${fmtMoney(b.stake)} fichas @${fmtOdd(b.total_odd)} | Bruto: <b>${fmtMoney(b.potential_win)} fichas</b>`, {
          inline_keyboard: [[
            { text: "✅ Ganada", callback_data: `adm:settle:${b.id}:won` },
            { text: "❌ Perdida", callback_data: `adm:settle:${b.id}:lost` },
            { text: "↩️ Anular", callback_data: `adm:settle:${b.id}:void` },
            { text: "🕵️ Revisar", callback_data: `adm:settle:${b.id}:review` },
          ]],
        });
      }
      return;
    }
    if (data.startsWith("adm:settle:")) {
      const betId = Number(parts[2]);
      const outcome = parts[3];
      const res = await settleBetAtomic(env, db, betId, outcome, `admin:${userId}`);
      if (!res.ok) { await answerCb(env, cqId, "Ya resuelto o bloqueado.", true); return; }
      await answerCb(env, cqId, "Resuelto.");
      await sendText(env, chatId, `✅ Apuesta #${betId} → <b>${outcome.toUpperCase()}</b>.`);
      if (outcome !== "review") {
        try { await sendText(env, Number(res.bet.user_id), `📣 Apuesta #${betId}: <b>${outcome.toUpperCase()}</b>.` + (res.newBal != null ? ` Saldo: <b>${fmtMoney(res.newBal)} fichas</b>` : "")); } catch {}
      }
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
        if (update.chat_join_request) {
          const req = update.chat_join_request;
          const uid = String(req.from?.id || "");
          const uname = req.from?.username || req.from?.first_name || null;
          if (uid) {
            await ensureUser(db, uid, uname);
            await db.prepare(
              `INSERT INTO join_requests (chat_id, user_id, username, status) VALUES (?1, ?2, ?3, 'PENDING')`
            ).bind(Number(req.chat?.id || 0), uid, uname ? `@${uname}` : null).run().catch(() => {});
          }
        } else if (update.message?.photo?.length) await handlePhotoMessage(env, db, update.message);
        else if (update.message?.text) await handleTextMessage(env, db, update.message);
        else if (update.callback_query) await handleCallbackQuery(env, db, update.callback_query);
      } catch (e) { console.error(e); }
      return new Response("OK", { status: 200 });
    }
    return new Response("Method Not Allowed", { status: 405 });
  },

  async scheduled(event, env, ctx) {
    const db = env.DB;
    if (!db) return;

    try {
      const closeMinRow = await getSettingRow(db, "close_before_minutes", "5", 1);
      const closeBeforeSec = Math.max(0, Number(closeMinRow.value || 5)) * 60;
      const nowSec = Math.floor(Date.now() / 1000);
      const openMatches = (await db.prepare(`SELECT id, kickoff_at FROM matches WHERE status='open'`).all()).results || [];
      for (const m of openMatches) {
        const ts = parseKickoffTs(m.kickoff_at);
        if (ts && nowSec >= ts - closeBeforeSec) {
          await db.prepare(`UPDATE matches SET status='closed' WHERE id=?1`).bind(Number(m.id)).run();
          await db.prepare(`UPDATE match_markets SET is_active=0 WHERE match_id=?1`).bind(Number(m.id)).run().catch(() => {});
        }
      }
    } catch (e) { console.error("auto close error:", e); }

    if (!env.SPORTS_RESULTS_URL) return;
    try {
      const resp = await fetch(env.SPORTS_RESULTS_URL);
      if (!resp.ok) return;
      const data = await resp.json();
      if (!Array.isArray(data?.settlements)) return;
      for (const s of data.settlements) {
        if (!s?.bet_id || !["won", "lost", "void", "review"].includes(s.outcome)) continue;
        await settleBetAtomic(env, db, Number(s.bet_id), s.outcome, "cron");
      }
    } catch (e) { console.error("cron error:", e); }
  },
};
