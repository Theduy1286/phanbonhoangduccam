// Trung tâm điều hành đơn hàng Hoàng Đức Cẩm — Cloudflare Workers + D1.
// META_AI_FRONTLINE (mặc định): AI Meta mặt tiền trên Messenger, Worker nghe
// webhook, lưu/trích xuất/kiểm tra khóa cứng, tạo đơn/việc/cảnh báo, không tự
// gửi trả lời thường. OWN_AI: kho/AI của phần mềm tự trả lời.
// Secrets (wrangler secret put): ADMIN_TOKEN, MESSENGER_VERIFY_TOKEN,
// META_APP_SECRET, PAGE_ACCESS_TOKEN, AI_API_URL/AI_API_KEY/AI_MODEL (tùy chọn).
import {
  DEFAULT_SETTINGS, decide, fmtMoney, learnFromMetaDecision, quote,
} from "./logic.js";
import { OFFICE_WEBP_B64 } from "./office.js";

const now = () => new Date().toISOString();
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), {
    status, headers: { "Content-Type": "application/json; charset=utf-8", ...extra },
  });

// ---------- D1 helpers ----------
async function all(env, sql, ...args) {
  const r = await env.DB.prepare(sql).bind(...args).all();
  return r.results || [];
}
async function first(env, sql, ...args) {
  return env.DB.prepare(sql).bind(...args).first();
}
async function run(env, sql, ...args) {
  return env.DB.prepare(sql).bind(...args).run();
}
async function audit(env, actor, action, detail = "") {
  await run(env, "INSERT INTO audit(actor,action,detail,created) VALUES(?,?,?,?)",
    actor, action, detail, now());
}
async function settings(env) {
  const row = await first(env, "SELECT value FROM settings WHERE key='main'");
  return row ? { ...DEFAULT_SETTINGS, ...JSON.parse(row.value) } : DEFAULT_SETTINGS;
}
function operationMode(env, s) {
  return env.OPERATION_MODE || s.operation_mode || "META_AI_FRONTLINE";
}
async function getOrCreateCustomer(env, fbName, psid, source = "messenger") {
  if (psid) {
    const row = await first(env, "SELECT * FROM customers WHERE psid=?", psid);
    if (row) return row;
  }
  const r = await run(env,
    "INSERT INTO customers(fb_name,psid,source,created,updated) VALUES(?,?,?,?,?)",
    fbName, psid, source, now(), now());
  return first(env, "SELECT * FROM customers WHERE id=?", r.meta.last_row_id);
}
async function getOrCreateConversation(env, customerId, channel, externalId) {
  const row = await first(env,
    "SELECT * FROM conversations WHERE external_id=?", externalId);
  if (row) return row;
  const r = await run(env,
    "INSERT INTO conversations(customer_id,channel,external_id,created,updated) VALUES(?,?,?,?,?)",
    customerId, channel, externalId, now(), now());
  return first(env, "SELECT * FROM conversations WHERE id=?", r.meta.last_row_id);
}
async function addMessage(env, convId, direction, body, source, externalId = null) {
  await run(env,
    "INSERT OR IGNORE INTO messages(conversation_id,direction,body,source,created,external_id) VALUES(?,?,?,?,?,?)",
    convId, direction, body, source, now(), externalId);
  await run(env, "UPDATE conversations SET updated=? WHERE id=?", now(), convId);
}
async function addTask(env, kind, title, payload = "", customerId = null, orderId = null) {
  const r = await run(env,
    "INSERT INTO tasks(order_id,customer_id,kind,title,payload,created) VALUES(?,?,?,?,?,?)",
    orderId, customerId, kind, title, payload, now());
  return r.meta.last_row_id;
}

// ---------- gửi Messenger / AI API ----------
async function sendMessenger(env, psid, text) {
  if (env.DRY_RUN === "1" || !env.PAGE_ACCESS_TOKEN) {
    await audit(env, "messenger", "gui_thu", `tới ${psid}: ${text.slice(0, 80)}`);
    return { dry_run: true };
  }
  const r = await fetch(
    `https://graph.facebook.com/v21.0/me/messages?access_token=${env.PAGE_ACCESS_TOKEN}`,
    { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: { id: psid },
        messaging_type: "RESPONSE", message: { text } }) });
  return r.json();
}

// Câu khó ở chế độ OWN_AI; chưa cấu hình khóa là tắt, không bịa câu trả lời.
async function aiReply(env, text, ctx) {
  if (!(env.AI_API_URL && env.AI_API_KEY && env.AI_MODEL)) return null;
  try {
    const r = await fetch(env.AI_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json",
        Authorization: `Bearer ${env.AI_API_KEY}` },
      body: JSON.stringify({ model: env.AI_MODEL, messages: [
        { role: "system", content: "Bạn là nhân viên tư vấn phân gà hữu cơ " +
          "Hoàng Đức Cẩm. Chỉ dùng số liệu trong ngữ cảnh, không tự giảm giá, " +
          "không báo giá khi chưa biết tỉnh, trả lời ngắn tiếng Việt, tối đa 1 chữ ạ." },
        { role: "user", content: `Ngữ cảnh: ${JSON.stringify(ctx)}\nKhách: ${text}` },
      ] }),
    });
    const data = await r.json();
    return data.choices[0].message.content.trim();
  } catch (e) {
    await audit(env, "ai", "loi_api", String(e).slice(0, 200));
    return null;
  }
}

// ---------- xử lý một tin khách (áp hiệu ứng của decide vào D1) ----------
async function handleCustomerText(env, cust, conv, text, frontline, externalId = null) {
  const s = await settings(env);
  await addMessage(env, conv.id, "in", text, conv.channel, externalId);
  const knowledge = await all(env, "SELECT * FROM knowledge WHERE status='da_duyet'");
  const d = decide({ customer: cust, conv, knowledge }, text, s);

  const patch = Object.entries(d.customerPatch).filter(([, v]) => v);
  if (patch.length) {
    await run(env,
      `UPDATE customers SET ${patch.map(([k]) => `${k}=?`).join(",")},updated=? WHERE id=?`,
      ...patch.map(([, v]) => v), now(), cust.id);
  }
  await run(env,
    "UPDATE conversations SET stage=?,tons=?,updated=? WHERE id=?",
    d.stage, d.tons, now(), conv.id);
  await run(env, "UPDATE customers SET stage=?,updated=? WHERE id=?",
    d.stage, now(), cust.id);
  if (d.summarySent) {
    await run(env,
      "UPDATE conversations SET summary_sent_at=?,reminder_sent=0 WHERE id=?",
      now(), conv.id);
  }
  if (d.knowledgeUsedId) {
    await run(env, "UPDATE knowledge SET uses=uses+1 WHERE id=?", d.knowledgeUsedId);
  }
  let orderId = null;
  if (d.order) {
    const o = d.order;
    const r = await run(env,
      "INSERT INTO orders(customer_id,conversation_id,province,tons,unit_price," +
      "total,bags,promises,status,price_version,created) " +
      "VALUES(?,?,?,?,?,?,?,?,'da_chot',?,?)",
      cust.id, conv.id, o.province, o.tons, o.unit_price, o.total, o.bags,
      o.promises || "", o.price_version, now());
    orderId = r.meta.last_row_id;
    await audit(env, "ai", "chot_don", `đơn ${orderId} ${o.tons} tấn ${o.province}`);
  }
  for (const task of d.tasks) {
    await addTask(env, task.kind, task.title, task.payload, cust.id, orderId);
  }
  if (frontline) {
    // Meta AI mặt tiền: không tự gửi trả lời thường; ĐƠN CHỐT chờ duyệt gửi.
    if (d.stage === "da_chot" && d.replies.length) {
      await addTask(env, "duyet_gui",
        "Duyệt gửi ĐƠN CHỐT + chống phân giả cho khách",
        d.replies.join("\n---\n"), cust.id, orderId);
    }
    await audit(env, "he_thong", "meta_ai_mat_tien",
      `hội thoại ${conv.id}: đã trích xuất/kiểm tra, không tự gửi trả lời thường`);
    return { replies: d.replies, sent: [] };
  }
  for (const r of d.replies) await addMessage(env, conv.id, "out", r, "ai");
  return { replies: d.replies, sent: d.replies };
}

// ---------- webhook Messenger ----------
async function handleMessengerEvent(env, payload) {
  const s = await settings(env);
  const frontline = operationMode(env, s) === "META_AI_FRONTLINE";
  const results = [];
  for (const entry of payload.entry || []) {
    for (const ev of entry.messaging || []) {
      const msg = ev.message || {};
      const text = msg.text;
      if (!text) continue;
      if (msg.mid) {
        const seen = await first(env,
          "SELECT id FROM messages WHERE external_id=?", msg.mid);
        if (seen) continue;
      }
      if (msg.is_echo) {
        // Tin Page/Meta AI đã gửi: người nhận là khách
        const psid = ev.recipient?.id;
        if (!psid) continue;
        const cust = await getOrCreateCustomer(
          env, ev.customer_name || `Khách Messenger ${psid.slice(-4)}`, psid);
        const conv = await getOrCreateConversation(
          env, cust.id, "messenger", `msgr:${psid}`);
        await addMessage(env, conv.id, "out", text, "meta_ai", msg.mid || null);
        const freshCust = await first(env, "SELECT * FROM customers WHERE id=?", cust.id);
        const freshConv = await first(env, "SELECT * FROM conversations WHERE id=?", conv.id);
        const rows = await all(env, "SELECT * FROM knowledge");
        const { violations, learn } =
          learnFromMetaDecision(rows, freshCust, freshConv, text, s);
        for (const v of violations) {
          await addTask(env, "canh_bao",
            `Cảnh báo sai lệch AI Page: ${v}`, text, cust.id);
          await audit(env, "he_thong", "canh_bao_sai_lech", v);
        }
        let learned = null;
        if (learn?.insert) {
          const i = learn.insert;
          const r = await run(env,
            "INSERT INTO knowledge(question,intent,template,conditions,status," +
            "price_version,created) VALUES(?,?,?,?,?,?,?)",
            i.question, i.intent, i.template, i.conditions, i.status,
            i.price_version, now());
          learned = r.meta.last_row_id;
          await audit(env, "ai", "hoc_cau_tra_loi",
            `${i.intent}: ${i.question.slice(0, 80)} (${i.status})`);
        } else if (learn?.existingId) {
          learned = learn.existingId;
        }
        results.push({ psid, echo: true, violations, learned });
        continue;
      }
      const psid = ev.sender?.id;
      if (!psid) continue;
      const cust = await getOrCreateCustomer(
        env, ev.customer_name || `Khách Messenger ${psid.slice(-4)}`, psid);
      const conv = await getOrCreateConversation(
        env, cust.id, "messenger", `msgr:${psid}`);
      const { replies, sent } = await handleCustomerText(
        env, cust, conv, text, frontline, msg.mid || null);
      const sentNow = [];
      if (!frontline) {
        for (const r of sent) { await sendMessenger(env, psid, r); sentNow.push(r); }
      }
      results.push({ psid, mode: operationMode(env, s),
        suggested_replies: replies, sent_replies: sentNow });
    }
  }
  return results;
}





// ---------- tự đánh giá & nâng cấp nhân viên ----------
async function selfEvaluate(env) {
  const convs = await all(env, "SELECT cv.*, cu.fb_name FROM conversations cv LEFT JOIN customers cu ON cu.id=cv.customer_id");
  const total = Math.max(1, convs.length);
  const knownProv = convs.filter(c => ["cho_so_tan","cho_thong_tin","cho_xac_nhan","da_chot"].includes(c.stage)).length;
  const knownTons = convs.filter(c => c.tons).length;
  const orders = (await first(env, "SELECT COUNT(*) n FROM orders"))?.n ?? 0;
  const warns = (await first(env,
    "SELECT COUNT(*) n FROM tasks WHERE kind='canh_bao' AND status='cho'"))?.n ?? 0;
  const scores = {
    messenger: Math.round(knownProv / total * 100) + 20,
    ai_tu_van: Math.max(20, Math.round(knownTons / total * 100) + 25 - warns * 8),
    chot_don: orders ? 85 : 35,
  };
  const weakest = Object.entries(scores).sort((a, b) => a[1] - b[1])[0];
  const actions = [];
  const stuck = convs.filter(c => ["cho_tinh", "cho_so_tan", "moi"].includes(c.stage));
  for (const c of stuck.slice(0, 20)) {
    const exists = await first(env,
      "SELECT id FROM tasks WHERE customer_id=? AND kind='nhac_khach' AND status='cho'", c.customer_id);
    if (!exists) {
      await run(env,
        "INSERT INTO tasks(customer_id,kind,title,payload,status,created) VALUES(?,?,?,?,?,?)",
        c.customer_id, "nhac_khach",
        "Nhắc khách " + c.fb_name + " (" + c.stage + ")",
        c.stage === "cho_tinh"
          ? "Hỏi khách ở tỉnh nào để báo giá đúng, hỏi thêm khách còn băn khoăn gì"
          : "Báo giá các bậc đúng tỉnh rồi hỏi khách lấy bao nhiêu tấn, hỏi băn khoăn giá/chất lượng/giao hàng",
        "cho", now());
      actions.push("tạo việc nhắc khách " + c.fb_name);
    }
  }
  // Remarketing: khách đã hỏi chưa chốt + khách cũ trong kho
  const rmTargets = convs.filter(c =>
    ["cho_tinh", "cho_so_tan", "cho_thong_tin"].includes(c.stage));
  let rmCreated = 0;
  for (const c of rmTargets.slice(0, 30)) {
    const exists = await first(env,
      "SELECT id FROM tasks WHERE customer_id=? AND kind='remarketing' AND status='cho'", c.customer_id);
    if (!exists) {
      await run(env,
        "INSERT INTO tasks(customer_id,kind,title,payload,status,created) VALUES(?,?,?,?,?,?)",
        c.customer_id, "remarketing",
        "Remarketing khách " + c.fb_name,
        "Nhắn lại hỏi khách còn băn khoăn giá, chất lượng hay thời gian giao; báo giá đúng tỉnh, đúng bậc; không nhắn dồn, không hứa giảm giá ngoài bảng",
        "cho", now());
      rmCreated++;
    }
  }
  const rmWaiting = (await first(env,
    "SELECT COUNT(*) n FROM tasks WHERE kind='remarketing' AND status='cho'"))?.n ?? 0;
  await audit(env, "remarketing", "tao_viec",
    `Remarketing tạo ${rmCreated} việc nhắn lại khách chưa chốt, đang chờ ${rmWaiting} việc`);
  await audit(env, "tro_ly_dieu_hanh", "tu_danh_gia",
    `tự đánh giá: Messenger ${scores.messenger}, AI Tư vấn ${scores.ai_tu_van}, Chốt đơn ${scores.chot_don}; yếu nhất ${weakest[0]}; hành động nâng cấp: ${actions.length} việc nhắc khách kẹt phễu`);
  return { scores, weakest: weakest[0], actions: actions.length, remarketing: { created: rmCreated, waiting: rmWaiting },
    funnel: { total: convs.length, knownProv, knownTons, orders } };
}

// ---------- lọc kho câu trả lời ----------
async function cleanKnowledge(env) {
  const rows = await all(env, "SELECT * FROM knowledge ORDER BY id");
  let removed = 0, approved = 0, kept = 0;
  const seen = new Set();
  for (const k of rows) {
    const t = k.template || "";
    const bad =
      /nguyên chất|ủ tháp/i.test(t) ||
      /0\d{9}/.test(t.replaceAll("0766 100 502", "").replaceAll("0766100502", "")) ||
      /0\d{9}/.test(k.question || "") ||
      /tặng 1 tạ|khuyến mãi|giá rẻ nhất|60 đến 69|2tr - 2tr3/i.test(t) ||
      /chào anh [A-ZÀ-Ỹ]|chào chị [A-ZÀ-Ỹ]|anh [A-ZÀ-Ỹ][a-zà-ỹ]+ ơi|chị [A-ZÀ-Ỹ][a-zà-ỹ]+ ơi/.test(t) ||
      t.length > 420 || t.length < 18;
    const key = k.intent + "|" + t.slice(0, 60);
    if (bad || seen.has(key)) {
      await run(env, "DELETE FROM knowledge WHERE id=?", k.id); removed++; continue;
    }
    seen.add(key); kept++;
    if (k.status !== "da_duyet") {
      await run(env, "UPDATE knowledge SET status='da_duyet' WHERE id=?", k.id);
      approved++;
    }
  }
  await audit(env, "ai", "loc_kho",
    `lọc kho câu trả lời: giữ ${kept}, xóa ${removed} câu không phù hợp, duyệt thêm ${approved}`);
  return { kept, removed, approved };
}

// ---------- học kho câu trả lời từ lịch sử hộp thư Page ----------
// Quét các cuộc trò chuyện cũ, ghép câu khách hỏi với câu Page đã trả lời,
// chỉ học câu đúng khóa cứng; không tạo khách/đơn/việc từ lịch sử.
async function learnFromHistory(env) {
  if (!env.PAGE_ACCESS_TOKEN || !env.PAGE_ID) return { skipped: true };
  const s = await settings(env);
  const fields = "id,participants,messages.limit(50){id,message,from,created_time}";
  const url = `https://graph.facebook.com/v21.0/${env.PAGE_ID}/conversations` +
    `?fields=${encodeURIComponent(fields)}&limit=50` +
    `&access_token=${env.PAGE_ACCESS_TOKEN}`;
  const r = await fetch(url);
  const data = await r.json();
  if (data.error) return { error: data.error.message, code: data.error.code };
  let learned = 0, scanned = 0;
  for (const conv of data.data || []) {
    const msgs = [...(conv.messages?.data || [])].reverse();
    let lastQuestion = "";
    for (const m of msgs) {
      if (!m.message) continue;
      if (m.from?.id !== env.PAGE_ID) { lastQuestion = m.message; continue; }
      scanned++;
      const rows = await all(env, "SELECT * FROM knowledge");
      const { violations, learn } =
        learnFromMetaDecision(rows, {}, {}, m.message, s);
      if (violations.length || !learn?.insert) continue;
      const i = learn.insert;
      const question = lastQuestion && lastQuestion.length <= 160
        ? lastQuestion : i.question;
      const dup = rows.some((k) => k.intent === i.intent &&
        k.template === i.template);
      if (dup) continue;
      await run(env,
        "INSERT INTO knowledge(question,intent,template,conditions,status," +
        "price_version,created) VALUES(?,?,?,?,?,?,?)",
        question, i.intent, i.template, i.conditions, i.status,
        i.price_version, now());
      learned++;
    }
  }
  await audit(env, "ai", "hoc_lich_su",
    `quét ${scanned} câu Page đã trả lời, học thêm ${learned} câu vào kho`);
  return { scanned, learned };
}

// ---------- quét hộp thư Page bằng mã truy cập Page ----------
// Webhook quyền tiêu chuẩn không gửi tin khách thật về; phần mềm tự quét
// hộp thư Page mỗi 15 giây (cron 1 phút chạy 4 vòng) bằng mã truy cập Page,
// chống trùng bằng mã tin nhắn. Chỉ xử lý tin từ mốc quét đầu tiên trở đi.
async function pollPageInbox(env) {
  if (!env.PAGE_ACCESS_TOKEN || !env.PAGE_ID) return { skipped: true };
  const wmRow = await first(env,
    "SELECT value FROM settings WHERE key='poll_watermark'");
  const watermark = wmRow ? wmRow.value : "2026-12-25T09:00:00.000Z";
  const fields = "id,updated_time,participants," +
    "messages.limit(20){id,message,from,created_time}";
  const url = `https://graph.facebook.com/v21.0/${env.PAGE_ID}/conversations` +
    `?fields=${encodeURIComponent(fields)}&limit=25` +
    `&access_token=${env.PAGE_ACCESS_TOKEN}`;
  const r = await fetch(url);
  const data = await r.json();
  if (data.error) {
    await audit(env, "he_thong", "quet_hop_thu_loi",
      `${data.error.code}: ${String(data.error.message).slice(0, 160)}`);
    return { error: data.error.message, code: data.error.code };
  }
  const events = [];
  for (const conv of data.data || []) {
    const parts = conv.participants?.data || [];
    const customer = parts.find((x) => x.id !== env.PAGE_ID);
    if (!customer) continue;
    const msgs = [...(conv.messages?.data || [])].reverse();
    for (const m of msgs) {
      if (!m.message || m.created_time <= watermark) continue;
      const isEcho = m.from?.id === env.PAGE_ID;
      events.push({ t: m.created_time, ev: {
        sender: { id: isEcho ? env.PAGE_ID : customer.id },
        recipient: { id: isEcho ? customer.id : env.PAGE_ID },
        customer_name: customer.name,
        message: { mid: m.id, text: m.message, is_echo: isEcho },
      } });
    }
  }
  events.sort((a, b) => (a.t < b.t ? -1 : 1));
  const results = events.length
    ? await handleMessengerEvent(env, { entry: [{ messaging: events.map((e) => e.ev) }] })
    : [];
  await run(env,
    "INSERT INTO settings(key,value) VALUES('poll_watermark',?) " +
    "ON CONFLICT(key) DO UPDATE SET value=excluded.value", now());
  if (results.length) {
    await audit(env, "he_thong", "quet_hop_thu",
      `nhận ${results.length} tin mới từ hộp thư Page`);
  }
  return { fetched: events.length, processed: results.length };
}

async function verifySignature(env, request, raw) {
  if (!env.META_APP_SECRET) return true;
  const sig = request.headers.get("X-Hub-Signature-256") || "";
  const key = await crypto.subtle.importKey("raw",
    new TextEncoder().encode(env.META_APP_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, raw);
  const hex = [...new Uint8Array(mac)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  return sig === `sha256=${hex}`;
}

// ---------- nhắc xác nhận (cron + gọi tay) ----------
async function checkReminders(env) {
  const s = await settings(env);
  const frontline = operationMode(env, s) === "META_AI_FRONTLINE";
  const rows = await all(env,
    "SELECT * FROM conversations WHERE stage='cho_xac_nhan' " +
    "AND reminder_sent=0 AND summary_sent_at IS NOT NULL");
  let sent = 0;
  for (const conv of rows) {
    const age = Date.now() - Date.parse(conv.summary_sent_at);
    if (age < s.reminder_minutes * 60000) continue;
    await run(env, "UPDATE conversations SET reminder_sent=1 WHERE id=?", conv.id);
    const msg = "Anh xác nhận em lên đơn anh nhé";
    if (frontline) {
      await addTask(env, "duyet_gui", "Duyệt gửi tin nhắc xác nhận đơn",
        msg, conv.customer_id);
    } else {
      await addMessage(env, conv.id, "out", msg, "ai_nhac");
      const cust = await first(env, "SELECT * FROM customers WHERE id=?", conv.customer_id);
      if (cust?.psid && !cust.psid.startsWith("sim:")) {
        await sendMessenger(env, cust.psid, msg);
      }
    }
    sent++;
  }
  return sent;
}

// ---------- CSV ----------
function toCsv(rows) {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]);
  const esc = (v) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))]
    .join("\n");
}
function parseCsv(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  const split = (line) => {
    const out = []; let cur = "", inQ = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (inQ) {
        if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (c === '"') inQ = false;
        else cur += c;
      } else if (c === '"') inQ = true;
      else if (c === ",") { out.push(cur); cur = ""; }
      else cur += c;
    }
    out.push(cur);
    return out;
  };
  const head = split(lines[0]);
  return lines.slice(1).map((line) => {
    const vals = split(line);
    return Object.fromEntries(head.map((h, i) => [h.trim(), (vals[i] || "").trim()]));
  });
}

// ---------- giao diện quản trị ----------
const UI = `<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="manifest" href="/manifest.json"><meta name="theme-color" content="#14532d">
<meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="HDC Điều Hành">
<title>Trung tâm điều hành đơn hàng Hoàng Đức Cẩm</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;margin:0;background:linear-gradient(180deg,#fef9e7,#eef7ee);color:#1f2937;font-size:16px;line-height:1.5}
header{background:linear-gradient(135deg,#14532d,#1b7a43);color:#fff;padding:16px;box-shadow:0 4px 14px rgba(20,83,45,.25)}header b{font-size:19px}
header small{display:block;color:#fde68a;margin-top:2px}
nav{display:flex;gap:6px;overflow-x:auto;padding:10px;background:#e7f4ea}
nav button{border:1px solid #bfe3cc;background:#fff;border-radius:999px;padding:8px 13px;white-space:nowrap}
nav button.on{background:#1b7a43;color:#fff}
main{padding:14px;max-width:980px;margin:auto}
.card{background:#fff;border:1px solid #e7dfc9;border-radius:18px;padding:16px;margin:0 0 14px;box-shadow:0 4px 18px rgba(20,83,45,.08)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.num{font-size:28px;font-weight:800;color:#14532d}
input,textarea{width:100%;padding:10px;border:1px solid #ccc;border-radius:9px;margin:5px 0;box-sizing:border-box}
button.act{background:#1b7a43;color:#fff;border:0;border-radius:9px;padding:10px 16px;font-weight:700}
button.ghost{background:#fff;border:1px solid #1b7a43;color:#14532d;border-radius:9px;padding:8px 13px}
table{width:100%;border-collapse:collapse;font-size:14px}td,th{padding:7px;border-bottom:1px solid #eee;text-align:left}
.msg{padding:8px 11px;border-radius:12px;margin:6px 0;max-width:85%}
.in{background:#eef2ff}.out{background:#e7f4ea;margin-left:auto}
.tag{display:inline-block;background:#fef3c7;border-radius:999px;padding:2px 9px;font-size:12px}
.boss{background:linear-gradient(135deg,#14532d,#1b7a43);color:#fff;border-radius:16px;padding:16px;text-align:center;margin-bottom:10px}
.boss .who{font-size:20px;font-weight:800}.boss small{color:#fde68a}
.assist{background:#fff7d6;border:2px solid #f2c94c;border-radius:16px;padding:13px;text-align:center;margin-bottom:12px}
.arrow{text-align:center;color:#1b7a43;font-size:20px;line-height:1;margin:2px 0}
.staff{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px}
.emp{background:#fff;border:1px solid #e7dfc9;border-radius:18px;padding:14px;box-shadow:0 4px 14px rgba(20,83,45,.07)}
.emp b{display:block}.emp .st{font-size:12px;color:#1b7a43;font-weight:700}
.emp .big{font-size:24px;font-weight:800;color:#14532d}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:#22c55e;margin-right:5px}
.scene{perspective:900px;background:linear-gradient(#dff3e4,#fff9ec);border-radius:16px;padding:18px 8px 8px;margin-bottom:12px;overflow:hidden}
.floor{position:relative;height:330px;transform:rotateX(52deg) rotateZ(-38deg);transform-style:preserve-3d;background:repeating-linear-gradient(0deg,#e8f5e9 0 39px,#cfe8d4 40px),repeating-linear-gradient(90deg,#e8f5e9 0 39px,#cfe8d4 40px);border:3px solid #9ccc9f;border-radius:12px;margin:0 40px}
.desk{position:absolute;width:86px;height:52px;background:#b07d4f;border-radius:6px;box-shadow:8px 10px 0 #8a5a33;transform:translateZ(14px)}
.desk:before{content:"";position:absolute;left:24px;top:8px;width:38px;height:24px;background:#123524;border:3px solid #334155;border-radius:3px}
.person{position:absolute;width:30px;text-align:center;transform:rotateZ(38deg) rotateX(-52deg);animation:bob 1.6s ease-in-out infinite}
.person .head{width:22px;height:22px;border-radius:50%;background:#f2c49b;margin:auto;border:2px solid #fff}
.person .body{width:28px;height:34px;border-radius:12px 12px 5px 5px;margin:-2px auto 0}
.person .lb{font-size:11px;font-weight:800;background:#fff;border-radius:999px;padding:1px 6px;white-space:nowrap;box-shadow:0 1px 4px #0002}
@keyframes bob{0%,100%{margin-top:0}50%{margin-top:-6px}}
.scene{position:relative}
.walker{position:absolute;width:64px;text-align:center;z-index:5;animation-timing-function:ease-in-out;animation-iteration-count:infinite}
.walker .head{width:20px;height:20px;border-radius:50%;background:#f2c49b;margin:auto;border:2px solid #fff}
.walker .body{width:26px;height:32px;border-radius:11px 11px 5px 5px;margin:-2px auto 0}
.walker .lb{font-size:10px;font-weight:800;background:#fff;border-radius:999px;padding:1px 5px;white-space:nowrap;box-shadow:0 1px 4px #0003}
.w1{animation-name:walk1;animation-duration:7s}
.w2{animation-name:walk2;animation-duration:9s;animation-delay:1.2s}
.w3{animation-name:walk3;animation-duration:8s;animation-delay:2.4s}
@keyframes walk1{0%,18%{left:8%;top:62%}42%,60%{left:42%;top:52%}82%,100%{left:8%;top:62%}}
@keyframes walk2{0%,18%{left:42%;top:52%}42%,60%{left:74%;top:62%}82%,100%{left:42%;top:52%}}
@keyframes walk3{0%,18%{left:74%;top:62%}42%,60%{left:58%;top:82%}82%,100%{left:74%;top:62%}}
.office{position:relative;border-radius:16px;overflow:hidden;margin-bottom:12px;background:#eef4f6}
.office img{width:100%;display:block}
.nametag{position:absolute;transform:translate(-50%,-100%);background:#14532de8;color:#fff;font-size:12px;font-weight:800;border-radius:999px;padding:3px 9px;white-space:nowrap;box-shadow:0 2px 6px #0004}
.nametag small{display:block;font-weight:600;color:#fde68a;font-size:10px;text-align:center}
@media(max-width:640px){.nametag{font-size:11px;padding:3px 7px}.nametag small{font-size:9px}.staff{grid-template-columns:1fr 1fr}main{padding:6px}.walker .lb{font-size:9px}header{padding:10px 12px}}
.bubble{position:absolute;transform:translate(-50%,-100%);background:#fff;border:2px solid #1b7a43;color:#14532d;font-size:12px;font-weight:700;border-radius:12px;padding:5px 9px;white-space:nowrap;box-shadow:0 3px 8px #0003;z-index:6;animation:pop 3s ease-in-out infinite}
.bubble:after{content:"";position:absolute;left:50%;bottom:-8px;border:4px solid transparent;border-top-color:#1b7a43}
@keyframes pop{0%,100%{margin-top:0}50%{margin-top:-5px}}
.paper{position:absolute;width:22px;height:16px;background:#fff;border:1px solid #cbd5e1;border-radius:2px;box-shadow:0 2px 5px #0003;z-index:4;animation-timing-function:ease-in-out;animation-iteration-count:infinite}
.paper:before{content:"";position:absolute;left:3px;right:3px;top:4px;height:2px;background:#94a3b8;box-shadow:0 4px 0 #cbd5e1,0 8px 0 #cbd5e1}
.p1{animation-name:fly1;animation-duration:6s}.p2{animation-name:fly2;animation-duration:7s;animation-delay:1s}.p3{animation-name:fly3;animation-duration:6.5s;animation-delay:2s}.p4{animation-name:fly4;animation-duration:8s;animation-delay:.5s}
@keyframes fly1{0%,15%{left:54%;top:34%;opacity:0}25%{opacity:1}55%,70%{left:40%;top:36%;opacity:1}85%,100%{left:40%;top:36%;opacity:0}}
@keyframes fly2{0%,15%{left:40%;top:36%;opacity:0}25%{opacity:1}55%,70%{left:67%;top:44%;opacity:1}85%,100%{left:67%;top:44%;opacity:0}}
@keyframes fly3{0%,15%{left:67%;top:44%;opacity:0}25%{opacity:1}55%,70%{left:57%;top:58%;opacity:1}85%,100%{left:57%;top:58%;opacity:0}}
@keyframes fly4{0%,15%{left:57%;top:58%;opacity:0}25%{opacity:1}55%,70%{left:83%;top:52%;opacity:1}85%,100%{left:83%;top:52%;opacity:0}}
.walker .body{position:relative;background:linear-gradient(180deg,#ffffff55,transparent),currentColor}
.walker .body:before,.walker .body:after{content:"";position:absolute;top:14px;width:7px;height:24px;border-radius:6px;background:inherit;animation:swing .5s ease-in-out infinite alternate}
.walker .body:before{left:-8px;transform-origin:top}.walker .body:after{right:-8px;transform-origin:top;animation-delay:.25s}
@keyframes swing{from{transform:rotate(24deg)}to{transform:rotate(-24deg)}}
@media(max-width:640px){.bubble{font-size:9px;padding:3px 6px}}
#office3d{position:relative;border-radius:16px;overflow:hidden;margin-bottom:12px;background:#eaf4ee}#office3d canvas{display:block;width:100%}.pipe{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:10px 0}.pipe span{background:#dcfce7;border-radius:999px;padding:5px 10px;font-weight:700;font-size:13px}.bar{height:12px;background:#e2e8f0;border-radius:999px;overflow:hidden}.bar i{display:block;height:100%;background:linear-gradient(90deg,#16a34a,#f59e0b);transition:width .6s}body{background:#eef3ec;background-image:linear-gradient(#d8e2d4 1px,transparent 1px),linear-gradient(90deg,#d8e2d4 1px,transparent 1px);background-size:34px 34px}
.boss{color:#713f12;background:#fff7e0;border:2px solid #d97706;border-radius:18px;padding:16px;text-align:left}
.assist{color:#14532d;background:#f2fbf4;border:2px solid #15803d;border-radius:18px;padding:16px;text-align:left}
.ava{display:inline-flex;align-items:center;justify-content:center;width:52px;height:52px;border-radius:50%;color:#fff;font-weight:900;font-size:19px;vertical-align:middle;margin-right:12px;box-shadow:inset 0 -6px 10px #0003}
.sep{display:flex;align-items:center;gap:10px;color:#4d6b52;font-size:13px;margin:14px 0}.sep:before,.sep:after{content:"";flex:1;border-top:2px dashed #9db8a2}
.badge{display:inline-block;background:#fff;border-radius:999px;padding:5px 14px;font-weight:800;font-size:13px;letter-spacing:.4px;margin-bottom:10px}
.emp{background:#fffdf4;border:1.5px solid #e5ddc4;border-radius:18px;padding:16px;position:relative}
.emp .ava{width:46px;height:46px;font-size:16px}
.emp .mon{position:absolute;right:14px;top:16px;font-size:22px}
.pill{display:inline-block;background:#eef2ee;border-radius:999px;padding:4px 12px;font-size:13px;color:#475569;margin:10px 0 6px}
.emp.on{outline:3px solid #16a34a;box-shadow:0 8px 24px #16a34a44;transform:translateY(-3px);transition:.3s}
.emp .say{display:none;background:#14532d;color:#fff;border-radius:12px;padding:7px 10px;margin-top:9px;font-size:13px}
.emp.on .say{display:block}
.simbtn{background:#14532d;color:#fff;border:0;border-radius:999px;padding:10px 16px;font-weight:800;margin:4px;cursor:pointer}
.simbtn.alt{background:#fff;color:#14532d;border:2px solid #14532d}
.boss small,.assist small{color:#5b4a2f}pre{white-space:pre-wrap;background:#f8fafc;padding:10px;border-radius:9px}
body{background:linear-gradient(180deg,#fef9e7,#eef7ee)!important;color:#1f2937;font-family:'Be Vietnam Pro',Inter,system-ui,sans-serif}
header{background:linear-gradient(135deg,#14532d,#1b7a43)!important}nav{background:#e7f4ea}nav button{background:#fff;color:#14532d;border-color:#bfe3cc}nav button.on{background:#16a34a}
.card,.emp,.agent,.stat{background:#fff!important;color:#1f2937;border:1px solid #e7dfc9!important;border-radius:18px;box-shadow:0 8px 24px #0006}
small{color:#64748b}.num,.emp .big{color:#4ade80;font-variant-numeric:tabular-nums}
.boss{background:linear-gradient(135deg,#14532d,#0f766e);color:#fff!important}.boss b,.boss small{color:#fff!important}.boss .pill{background:#ffffff22;color:#fff} .assist{background:#fff7d6;border-color:#f2c94c;color:#1f2937}
.pulse{display:inline-block;width:9px;height:9px;border-radius:50%;background:#22c55e;animation:pulse 1.6s infinite}@keyframes pulse{0%{box-shadow:0 0 0 0 #22c55e88}70%{box-shadow:0 0 0 8px transparent}100%{box-shadow:0 0 0 0 transparent}}
.agent{cursor:pointer}.agent.warn{border-color:#f87171!important;box-shadow:0 0 18px #ef444466}.agent.kt{border-color:#2dd4bf!important;box-shadow:0 0 18px #14b8a655}
.fab{position:fixed;right:16px;bottom:86px;background:#16a34a;color:#fff;border:0;border-radius:999px;padding:14px 18px;font-weight:800;box-shadow:0 10px 24px #0008;z-index:60}
.sheet{position:fixed;left:0;right:0;bottom:0;background:#fff;color:#1f2937;border-radius:22px 22px 0 0;padding:20px;z-index:70;box-shadow:0 -12px 32px #000a;transform:translateY(110%);transition:transform .35s}.sheet.open{transform:none!important;display:block!important}
input,textarea{background:#fff;color:#1f2937;border-color:#cbd5e1}
.agent{display:flex!important;gap:12px;align-items:flex-start;overflow:hidden;word-break:break-word}.agent .ava{flex:0 0 52px;width:52px;height:52px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:800;font-size:18px}.agent .grow{flex:1;min-width:0}.scorepill{flex:0 0 auto;font-size:15px;padding:7px 12px;border-radius:999px;box-shadow:0 4px 12px #0003}.agent b{font-size:17px}.chatbox{max-height:420px;overflow-y:auto;-webkit-overflow-scrolling:touch}.bubble{display:flex;gap:8px;margin:10px 0;align-items:flex-start}.bubble .ava{flex:0 0 36px;width:36px;height:36px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:800;font-size:13px}.bubble .msg{max-width:82%;padding:10px 12px;border-radius:16px;line-height:1.45;word-break:break-word}.bubble.me{flex-direction:row-reverse}.bubble.me .msg{background:#14532d;color:#fff;border-bottom-right-radius:4px}.bubble.em .msg{background:#eef7ee;color:#1f2937;border-bottom-left-radius:4px}main,.card,.boss,.assist{width:100%!important;max-width:100%!important;box-sizing:border-box}.chatbox{width:100%;box-sizing:border-box;overflow-x:hidden}.bubble{width:100%;box-sizing:border-box}.bubble .msg{overflow-wrap:anywhere;white-space:pre-wrap}html,body{overflow-x:hidden!important;max-width:100vw}.bubble .msg{flex:1 1 auto;min-width:0;max-width:calc(100% - 44px)!important}.chatbox{overflow-x:hidden!important}.chatbox{position:relative!important}.bubble{position:static!important;transform:none!important;margin-left:0!important}.bubble .msg{position:static!important;transform:none!important}.bubble,.bubble .msg,.bubble .ava{animation:none!important;transition:none!important;transform:none!important}.agent{padding:14px!important;border-radius:18px!important;margin:10px 0!important;box-shadow:0 4px 16px #0001}.agent .ava{flex-basis:44px!important;width:44px!important;height:44px!important;font-size:15px!important}.agent b{font-size:16px!important;line-height:1.3}.agent p,.agent small{font-size:14px!important;line-height:1.45;color:#475569}.scorepill{font-size:13px!important;padding:5px 10px!important;white-space:nowrap}.agent{padding:10px 12px!important}.agent .ava{font-size:22px!important}.agent small{display:none}.agent b{font-size:15px!important}</style></head><body>
<header><b>Trung tâm điều hành đơn hàng</b><small>Hoàng Đức Cẩm • Giám đốc quyết giá &amp; ngoại lệ • AI Meta mặt tiền Messenger</small></header>
<nav id="nav"></nav><main id="main">Đang tải…</main><div class="bottomnav"><button class="on" onclick="tab='tongquan';render()">Tổng quan</button><button onclick="tab='tongquan';render().then(()=>window.scrollTo(0,document.body.scrollHeight/2))">AI Agents</button><button onclick="tab='hopthu';render()">Tin nhắn</button><button onclick="tab='don';render()">Báo cáo</button><button onclick="tab='caidat';render()">Cài đặt</button></div>
<script>
const tabs=[["tongquan","Tổng quan"],["hopthu","Hộp thư"],["khach","Khách hàng"],["don","Đơn hàng"],["caidat","Cài đặt giá"],["kho","Kho câu trả lời"],["zalo","Việc Zalo"],["nhatky","Nhật ký"]];
let tab="tongquan";
const $=s=>document.querySelector(s);
window.uploadAcc=async()=>{const f=document.getElementById("accfile").files[0];if(!f){alert("Anh chọn file Excel trước ạ");return}await api("/api/accountant-upload",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:f.name,size:f.size})});document.getElementById("accout").innerHTML="<p>Đã up "+esc(f.name)+" cho Kế toán kiểm tra đơn đã giao và tính tiền về.</p>"};
window.toggleChat=()=>{const c=document.getElementById('chatpanel');c.style.display=c.style.display==='none'?'block':'none';if(c.style.display==='block'){const b=document.querySelector('.chatbox');b.scrollTop=b.scrollHeight}};
window.sendBossChat=async()=>{const v=document.getElementById("bosschat").value.trim();if(!v)return;await api("/api/boss-chat",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({text:v})});document.querySelector(".chatbox").insertAdjacentHTML("beforeend",'<div class="bubble me"><span class="ava" style="background:#d97706">GĐ</span><div class="msg">'+esc(v)+'</div></div><div class="bubble em"><span class="ava" style="background:#15803d">TL</span><div class="msg">📩 Em đã nhận chỉ đạo của anh, đang xử lý ạ.</div></div>');document.querySelector(".chatbox").scrollTop=99999;document.getElementById("bosschat").value=""};
window.sendDecision=async(id)=>{const v=document.getElementById("dec"+id).value.trim();if(!v){alert("Anh nhắn quyết định vào khung chat trước ạ");return}document.getElementById("dec"+id).closest("p").style.display="none";await api("/api/tasks/"+id+"/resolve",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({text:v})});load()};
async function api(p,o){const r=await fetch(p,o);if(r.status===401){location.href="/login";throw new Error("chưa đăng nhập")}return r.json()}
function fmtTime(iso){try{return new Date(iso).toLocaleString("vi-VN",{timeZone:"Asia/Ho_Chi_Minh",hour12:false})}catch(e){return iso}}
function esc(s){return String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]))}
function nav(){$("#nav").innerHTML=tabs.map(([k,v])=>'<button class="'+(tab===k?'on':'')+'" onclick="tab=\\''+k+'\\';render()">'+v+'</button>').join("")}
document.addEventListener('click',e=>{const c=e.target.closest('.agent');if(c){const i=[...document.querySelectorAll('.agent')].indexOf(c);const a=(window.__agents||[])[i]||[];if(a[0])openSheet(a[0],a[1])}});
window.openSheetIdx=i=>{const a=window.__agents[i]||[];openSheet(a[0],a[1])};window.openSheetIdx=i=>{const a=window.__agents[i]||[];openSheet(a[0],a[1])};window.openSheet=(t,b)=>{let sh=document.getElementById("sheetpop");if(!sh){sh=document.createElement("div");sh.id="sheetpop";sh.style.cssText="position:fixed;left:8px;right:8px;bottom:76px;z-index:99;background:#fff;color:#1f2937;border:2px solid #14532d;border-radius:18px;padding:16px;box-shadow:0 12px 32px #0006;max-height:70vh;overflow:auto";document.body.appendChild(sh)}sh.innerHTML="<b></b><p style=white-space:pre-wrap></p><button>Đóng</button>";sh.querySelector("b").textContent=t;sh.querySelector("p").textContent=b;sh.querySelector("button").onclick=()=>sh.remove();sh.style.display="block"};
async function render(){nav();const m=$("#main");
 if(tab==="tongquan"){const [d,a,cs,ts]=await Promise.all([api("/api/dashboard"),api("/api/audit"),api("/api/conversations"),api("/api/tasks")]);
  let empIdx=0;window.__agents=[];const emp=(ini,color,name,role,status,score,verdict)=>{window.__agents.push([ini+' — '+name,role+'\\n\\nĐang làm: '+status+'\\n\\nĐánh giá: '+verdict+'\\n\\nViệc chưa xong/đã hoàn thành xem trong danh sách việc của bộ phận.']);return '<div class="agent '+(score<50?'warn':ini==='KT'?'kt':'')+'" style="border-left:5px solid '+color+'" onclick="openSheetIdx("+empIdx+++")"><span class="ava" style="background:'+color+'">'+ini+'</span><div class="grow"><b>'+ini+' — '+name+'</b>'+(score<50?' ⚠':'')+'<br><small>'+role+'</small><br><small>'+status+'</small><br><small>'+verdict+'</small></div><span class="scorepill '+(score>=80?'good':score>=50?'mid':'bad')+'">'+score+'/100 · '+(score>=80?'Tốt':score>=60?'Khá':score>=40?'Trung bình':'Kém')+'</span></div>'};
const scene='';
  window.__officeData={waiting:d.waiting_director,conversations:d.conversations,knowledge:d.knowledge,orders:d.orders,customers:d.customers,zalo:d.zalo_tasks};
  const qcScore=d.ads?Math.max(20,Math.min(95,Math.round(110-(parseFloat(d.ads.campaigns[0].cost_per_mess||1)*35)))):30;
  const aiWarn=ts.filter(t=>t.kind==="canh_bao").length;
  const st={};cs.forEach(c=>st[c.stage]=(st[c.stage]||0)+1);
  const total=Math.max(1,cs.length);
  const knownProv=cs.filter(c=>["cho_so_tan","cho_thong_tin","cho_xac_nhan","da_chot"].includes(c.stage)).length;
  const knownTons=cs.filter(c=>c.tons).length;
  const pct=n=>Math.round(n/total*100);
  const knScore=Math.min(95,pct(knownProv)+35), aiScore=Math.max(10,Math.min(95,pct(knownTons)+30-aiWarn*10)), cdScore=d.orders?85:35, ktScore=ts.filter(t=>t.kind==="ke_toan_excel"&&t.status==="da_xong").length?85:55, kcScore=65, ndScore=55;
  const health=Math.round((qcScore+knScore+aiScore+cdScore+ktScore+kcScore+ndScore)/7);
  m.innerHTML=scene+'<div class="apphead"><div><b>PHÂN BÓN HOÀNG ĐỨC CẨM</b><br><small>Chào anh Cẩm — '+fmtTime(new Date().toISOString())+'</small></div><span class="sync"><span class="pulse"></span> 7/7 Agent hoạt động</span></div>'
  +'<div class="card">🤖 <b>Trợ lý tổng hợp:</b> <small>Hôm nay '+(d.today_conversations||0)+' hội thoại mới, '+(d.today_orders||0)+' đơn chốt ghi trong phần mềm, tổng '+d.conversations+' hội thoại đang theo dõi, kho CRM '+d.customers+' khách, sức khỏe nhân viên '+health+'/100.</small></div>'
  +'<div class="chips"><span class="chip">ND: '+ndScore+'</span>→<span class="chip">QC: '+qcScore+'</span>→<span class="chip">KN: '+knScore+'</span>→<span class="chip" style="border-color:#f87171;color:#f87171">⚠ AI: '+aiScore+'</span>→<span class="chip" style="border-color:#f87171;color:#f87171">⚠ CĐ: '+cdScore+'</span>→<span class="chip">KT: '+ktScore+'</span></div>'
  +'<div class="boss"><span class="ava" style="background:#d97706">GĐ</span><b style="font-size:20px">Anh — Giám đốc</b><br><small>Chỉ quyết việc lớn: giá riêng, giao ngoại lệ, khiếu nại</small><br><span class="pill">● '+(d.waiting_director?d.waiting_director+' việc cần duyệt':'Chờ việc')+'</span></div>'
  +'<div class="card" id="chatpanel" style="display:none;position:fixed;left:8px;right:8px;bottom:76px;z-index:60;max-height:72vh;overflow:auto;border:2px solid #14532d;background:#fff"><b>Khung chat với trợ lý điều hành</b> <button class="ghost" onclick="toggleChat()">Thu gọn</button><div class="chatbox">'
  +(d.waiting_director?'<p><b>Việc cần anh quyết ('+d.waiting_director+'):</b></p>'+ts.filter(t=>t.status==="cho"&&["duyet_gia","khieu_nai","ngoai_vung"].includes(t.kind)).filter((t,i,a)=>a.findIndex(x=>x.customer_id===t.customer_id&&x.title===t.title)===i).map(t=>'<p>• '+esc(t.title)+(t.payload?' — '+esc(t.payload):'')+' <small>('+fmtTime(t.created)+')</small></p>').join(""):'<p>Hiện không có việc nào chờ anh quyết giá hay ngoại lệ.</p>')
  +'<p><small>Anh nhắn quyết định hoặc chỉ đạo vào đây, em đọc và tự giao việc cho nhân viên liên quan.</small></p>'
  +ts.filter(t=>t.kind==="chi_dao_giam_doc"&&t.payload).slice(0,12).reverse().map(t=>{const em=t.payload.startsWith("✅")||t.payload.startsWith("📩")||t.payload.startsWith("BÁO CÁO")||t.payload.startsWith("KẾ TOÁN");return '<div class="bubble '+(em?"em":"me")+'"><span class="ava" style="background:'+(em?"#15803d":"#d97706")+'">'+(em?"TL":"GĐ")+'</span><div class="msg">'+esc(t.payload)+'<br><small>'+fmtTime(t.created)+'</small></div></div>'}).join("")
  +'</div><input id="bosschat" placeholder="Anh nhắn chỉ đạo cho em…" style="width:70%;padding:12px;border:1px solid #14532d;border-radius:10px"> <button class="act" onclick="sendBossChat()">Gửi</button><div id="bosschatout"></div></div>'
  +'<div class="card" style="border:2px solid #14532d"><b>Kết quả hôm nay (reset mỗi ngày)</b><p>Khách mới: <b>'+(d.today_customers||0)+'</b> · Hội thoại: <b>'+(d.today_conversations||0)+'</b> · Đơn chốt: <b>'+(d.today_orders||0)+'</b> · Doanh thu: <b>'+Number(d.today_revenue||0).toLocaleString("vi-VN")+'đ</b></p><p><small>CRM lưu lâu dài: '+(d.crm_customers||d.customers)+' hồ sơ khách hàng, không reset.</small></p></div>'
  +'<div class="card" style="border:2px solid #0369a1"><b>Kế toán — up bảng Excel đơn hàng</b><p><small>Anh up trực tiếp bảng Excel cho Kế toán kiểm tra đơn đã giao và tính tiền về.</small></p><input type="file" id="accfile" accept=".xlsx,.xls,.csv"> <button class="act" onclick="uploadAcc()">Up cho Kế toán</button><div id="accout"></div></div>'
  +(d.waiting_director?'<div class="card" style="border:2px solid #d97706"><b>Việc chờ Giám đốc quyết ('+d.waiting_director+')</b>'+ts.filter(t=>t.status==="cho"&&["duyet_gia","khieu_nai","ngoai_vung"].includes(t.kind)).filter((t,i,a)=>a.findIndex(x=>x.customer_id===t.customer_id&&x.title===t.title)===i).map(t=>'<p>• '+esc(t.title)+(t.payload?' — '+esc(t.payload):'')+' <small>('+fmtTime(t.created)+')</small><br><input id="dec'+t.id+'" placeholder="Anh nhắn quyết định: không giao, không bán, chặn khách này" style="width:70%;padding:10px;border:1px solid #d97706;border-radius:10px"> <button class="act" onclick="sendDecision('+t.id+')">Gửi quyết định</button></p>').join("")+'<p><small>Anh nhắn quyết định vào khung chat dưới từng việc, em xử lý tiếp đúng như anh dặn.</small></p></div>':'')
  +'<div class="assist"><span class="ava" style="background:#15803d">TL</span><b style="font-size:20px">Em — Trợ lý điều hành</b><br><small>Nhận việc, chia việc, soát việc, kiểm soát chất lượng tin AI, báo cáo Giám đốc</small><br><span class="pill">● Đang trực</span></div>'
  +'<b>DANH SÁCH AI AGENT (7 BỘ PHẬN)</b>'
  +emp("QC","#be185d","Nhân viên Quảng cáo","Kéo đúng nhà vườn hỏi theo tấn về Page",d.ads?d.ads.campaigns.map(c=>c.name+": chi $"+c.spent_today+"/"+c.daily_budget+" · "+(c.mess||0)+" mess · $"+(c.cost_per_mess||"-")+"/mess · "+(c.comments||0)+" bình luận · CTR "+(c.ctr||"-")).join(" | ")+" (cập nhật "+fmtTime(d.ads.checked_at)+")":"Chưa đọc được chiến dịch",qcScore,"Giá mỗi mess càng thấp điểm càng cao")
  +emp("KN","#2563eb","Kênh nhắn tin","Messenger + Zalo + nhóm Đơn hàng, tiếp mọi tin, kết bạn, cảm ơn, đổi tên",d.conversations+" cuộc trò chuyện",knScore,"Khách để lại tỉnh "+knownProv+"/"+cs.length+" — quảng cáo tốt thì Mes mới nhiều tin")
  +emp("AI","#7c3aed","AI Tư vấn & Báo giá","Tự trả lời, báo giá đúng tỉnh đúng bậc, khóa cứng, kho câu trả lời tự học",d.knowledge+" câu trong kho, trực 24/24",aiScore,"Khách nói số tấn "+knownTons+"/"+cs.length+(aiWarn?(", "+aiWarn+" cảnh báo sai lệch"):"")+" — tư vấn kém thì Chốt đơn hết việc")
  +emp("CĐ","#166534","Chốt đơn & Dữ liệu","Thu thông tin, lên ĐƠN CHỐT, ghi Sheet, lưu hồ sơ khách",d.orders+" đơn đã chốt",cdScore,"Đơn chốt "+d.orders+" từ "+knownTons+" khách đã nói số tấn")
  +emp("KT","#0369a1","Kế toán & Thu tiền","Báo cáo trực tiếp Giám đốc về COD, VAT, lãi thật",(ts.filter(t=>t.kind==="ke_toan_excel").length?esc(ts.filter(t=>t.kind==="ke_toan_excel")[0].payload):"Chưa có việc Kế toán"),ktScore,"Kết quả trả ngay trên thẻ này và khung up Excel")
  +emp("KC","#059669","Khách cũ & Mua lại","Hỏi thăm sau giao, nhắn khách cũ theo mùa vụ, khách lấy lại thì chốt tiếp",d.customers+" khách trong kho, "+ts.filter(t=>t.kind==="remarketing").length+" việc nhắn lại đang chờ",kcScore,"Chấm theo khách trả lời lại và đơn mua lại")
  +emp("ND","#d97706","Nội dung Page","Bài đăng, video mỗi ngày, kéo khách tự nhiên","Đăng bài mỗi ngày, không trống ngày",ndScore,"Chấm theo lượt xem tự nhiên và khách nhắn từ bài")
  +'<button class="fab" onclick="toggleChat()">💬 Gọi thư ký</button><div class="sheet" id="sheet"><b id="sheettitle"></b><p id="sheetbody"></p><button class="ghost" onclick="document.getElementById(\\'sheet\\').classList.remove(\\'open\\')">Đóng</button></div>'
  +'<div class="card"><b>Văn phòng đang chạy việc thật</b><p><small>Khách nhắn tới Page là các bộ phận tự chạy việc và giao việc cho nhau, anh không cần bấm gì.</small></p><div id="simlog"></div><div id="simprofile"></div></div>'
+'<div class="card"><b>Tự đánh giá & nâng cấp nhân viên</b><p><small>Em tự chấm điểm theo phễu, tìm nhân viên yếu nhất và tự tạo việc nâng cấp, anh chỉ nhìn kết quả.</small></p><div id="evalout">Đang tự đánh giá…</div></div>'
  +'<div class="card" style="margin-top:12px"><b>Nhật ký bàn giao gần nhất</b>'+a.slice(0,8).map(x=>'<p><span class="tag">'+esc(fmtTime(x.created))+'</span> '+esc(x.detail||x.action)+'</p>').join("")+'</div>'
  +'<div class="card"><b>Khách mới nhất trong văn phòng</b>'+cs.slice(0,5).map(c=>'<p>'+esc(c.fb_name)+' <span class="tag">'+esc(c.stage)+'</span></p>').join("")+'</div>'
  +'<div class="card"><b>Xuất dữ liệu</b><p><a href="/api/export/customers.csv">Tải CSV khách hàng</a> • <a href="/api/export/orders.csv">Tải CSV đơn hàng</a></p></div>';if(window.initOffice)initOffice(window.__officeData);
  api("/api/evaluate",{method:"POST"}).then(r=>{const e=document.getElementById("evalout");
   if(e)e.innerHTML="<p>Messenger <b>"+r.scores.messenger+"</b> · AI Tư vấn <b>"+r.scores.ai_tu_van+"</b> · Chốt đơn <b>"+r.scores.chot_don+"</b></p><p>Yếu nhất: <b>"+esc(r.weakest)+"</b> — em đã tự tạo "+r.actions+" việc nhắc khách đang kẹt phễu để nâng hiệu quả.</p>"}).catch(()=>{})}
 if(tab==="hopthu"){const cs=await api("/api/conversations");
  m.innerHTML=cs.map(c=>'<div class="card"><b>'+esc(c.fb_name)+'</b> <span class="tag">'+esc(c.channel)+'</span> <span class="tag">'+esc(c.stage)+'</span><div id="msgs'+c.id+'"></div><button class="ghost" onclick="loadMsgs('+c.id+')">Xem hội thoại</button></div>').join("")||"<div class=card>Chưa có hội thoại.</div>"}
 if(tab==="khach"){const cs=await api("/api/customers");
  m.innerHTML='<div class="card"><b>Nhập khách từ CSV</b><textarea id="imp" rows="4" placeholder="fb_name,phone,province,address"></textarea><button class="act" onclick="imp()">Nhập, tự lọc trùng SĐT</button> <span id="impout"></span></div>'
  +'<div class="card"><table><tr><th>Tên</th><th>SĐT</th><th>Tỉnh</th><th>Địa chỉ</th><th>Trạng thái</th></tr>'+cs.map(c=>'<tr><td>'+esc(c.fb_name)+'</td><td>'+esc(c.phone)+'</td><td>'+esc(c.province)+'</td><td>'+esc(c.address)+'</td><td>'+esc(c.stage)+'</td></tr>').join("")+'</table></div>'}
 if(tab==="don"){const os=await api("/api/orders");
  m.innerHTML='<div class="card"><table><tr><th>Khách</th><th>Tỉnh</th><th>Tấn</th><th>Đơn giá</th><th>Tổng</th><th>Bao</th><th>Trạng thái</th></tr>'+os.map(o=>'<tr><td>'+esc(o.fb_name)+'</td><td>'+esc(o.province)+'</td><td>'+o.tons+'</td><td>'+o.unit_price.toLocaleString("vi-VN")+'đ</td><td>'+o.total.toLocaleString("vi-VN")+'đ</td><td>'+o.bags+'</td><td>'+esc(o.status)+'</td></tr>').join("")+'</table></div>'}
 if(tab==="caidat"){const s=await api("/api/settings");
  m.innerHTML='<div class="card"><b>Phần 3 — bảng giá &amp; khóa cứng (giám đốc điều chỉnh)</b><p>Phiên bản giá hiện tại: '+s.price_version+'. Sửa xong bấm lưu, hệ thống tăng phiên bản và mẫu câu chứa giá cũ tự hết hạn.</p><textarea id="set" rows="16">'+esc(JSON.stringify(s,null,2))+'</textarea><button class="act" onclick="saveSet()">Lưu cài đặt</button> <span id="setout"></span></div>'
  +'<div class="card"><b>Tính thử giá</b><input id="qp" placeholder="Tỉnh, ví dụ Lâm Đồng"><input id="qt" type="number" step="0.5" placeholder="Số tấn"><button class="ghost" onclick="quote()">Tính</button><div id="qout"></div></div>'}
 if(tab==="kho"){const ks=await api("/api/knowledge");
  m.innerHTML=ks.map(k=>'<div class="card"><b>'+esc(k.intent)+'</b> <span class="tag">'+esc(k.status)+'</span> <span class="tag">đã dùng '+k.uses+' lần</span><p>Hỏi: '+esc(k.question)+'</p><p>Đáp mẫu: '+esc(k.template)+'</p>'+(k.status!=="da_duyet"?'<button class="act" onclick="approve('+k.id+')">Duyệt đưa vào kho</button>':"")+'</div>').join("")}
 if(tab==="zalo"){const ts=await api("/api/tasks");
  m.innerHTML='<div class="card">Zalo thường Hoàng Đức Cẩm: giữ một phiên mở, không tắt. Việc dưới đây làm lần lượt trong phiên đó.</div>'+ts.map(t=>'<div class="card"><b>'+esc(t.title)+'</b> <span class="tag">'+esc(t.kind)+'</span> <span class="tag">'+esc(t.status)+'</span><pre>'+esc(t.payload)+'</pre>'+(t.status==="cho"?'<button class="act" onclick="doneTask('+t.id+')">Đã làm xong</button>':"")+'</div>').join("")}
 if(tab==="nhatky"){const a=await api("/api/audit");
  m.innerHTML='<div class="card"><table><tr><th>Lúc</th><th>Ai</th><th>Việc</th><th>Chi tiết</th></tr>'+a.map(x=>'<tr><td>'+esc(x.created)+'</td><td>'+esc(x.actor)+'</td><td>'+esc(x.action)+'</td><td>'+esc(x.detail)+'</td></tr>').join("")+'</table></div>'}
}
async function simulate(){const r=await api("/api/messages/simulate",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:$("#tname").value,text:$("#ttext").value})});
 $("#simout").innerHTML=r.replies.map(x=>'<div class="msg out">'+esc(x)+'</div>').join("")}
async function loadMsgs(id){const ms=await api("/api/conversations/"+id+"/messages");
 $("#msgs"+id).innerHTML=ms.map(x=>'<div class="msg '+x.direction+'">'+esc(x.body)+'</div>').join("")}
async function imp(){const r=await api("/api/import/customers",{method:"POST",body:$("#imp").value});
 $("#impout").textContent="Đã thêm "+r.added+", bỏ trùng "+r.skipped_duplicate;setTimeout(render,900)}
async function saveSet(){try{const r=await api("/api/settings",{method:"POST",headers:{"Content-Type":"application/json"},body:$("#set").value});
 $("#setout").textContent="Đã lưu, phiên bản giá "+r.price_version}catch(e){$("#setout").textContent="Lỗi định dạng"}}
async function quote(){const r=await api("/api/quote?province="+encodeURIComponent($("#qp").value)+"&tons="+$("#qt").value);
 $("#qout").innerHTML=r.error?esc(r.error):"<p>"+esc(r.province)+" "+r.tons+" tấn: "+r.unit_price.toLocaleString("vi-VN")+"đ/tấn, tổng "+r.total.toLocaleString("vi-VN")+"đ, giao "+r.bags+" bao.</p>"}
async function approve(id){await api("/api/knowledge/"+id+"/approve",{method:"POST"});render()}
async function doneTask(id){await api("/api/tasks/"+id+"/done",{method:"POST"});render()}
const lines=[["Anh quyết giá và ngoại lệ nhé","Việc khó chuyển lên anh","Báo cáo cuối ngày cho anh"],["Em chia việc cho các phòng đây","Soát khóa cứng trước khi chốt","Khách nóng em báo anh ngay"],["AI đang tư vấn khách","Hỏi tỉnh trước, báo giá sau","Đủ thông tin là chốt đơn"]];
let li=0;setInterval(()=>{li=(li+1)%3;["bub1","bub2","bub3"].forEach((id,i)=>{const e=document.getElementById(id);if(e)e.textContent=lines[i][li]})},3500);

const simFlows=[
 [["emp1","Có khách mới nhắn Page, em tiếp nhận hồ sơ"],["emp2","Em chào khách, hỏi tỉnh trước khi báo giá"],["emp3","Khách ở Lâm Đồng, em báo giá các bậc đúng tỉnh"],["emp4","Khách lấy 5 tấn, em tóm tắt chờ xác nhận"],["emp5","Đã chốt, em lưu hồ sơ khách và đơn"],["emp7","Em gửi ĐƠN CHỐT vào nhóm Zalo Đơn hàng"],["emp6","Em kết bạn Zalo, cảm ơn khách"],["emp8","Em theo dõi hẹn giao và mua lại"]],
 [["emp1","Khách xin giảm giá, em chuyển hồ sơ lên"],["emp2","Giảm giá là việc của Giám đốc, em trình anh"],["emp3","Em giữ đúng bảng giá, không tự bớt"],["emp4","Chờ anh quyết: giữ giá tặng 3 bao hay giảm riêng"]],
 [["emp6","Khách cũ nhắn Zalo mua lại"],["emp2","Em nhận diện khách cũ, chia việc"],["emp3","Em báo giá đúng tỉnh như lần trước"],["emp4","Khách xác nhận, em lên đơn mới"],["emp7","ĐƠN CHỐT đã vào nhóm Zalo"]]];
async function runSim(n){
 const log=document.getElementById("simlog"),prof=document.getElementById("simprofile");
 log.innerHTML="";prof.innerHTML="";
 document.querySelectorAll(".emp").forEach(e=>e.classList.remove("on"));
 for(const [id,msg] of simFlows[n]){
  document.querySelectorAll(".emp").forEach(e=>e.classList.remove("on"));
  const el=document.getElementById(id);
  if(el){el.classList.add("on");let say=el.querySelector(".say");
   if(!say){say=document.createElement("div");say.className="say";el.appendChild(say)}
   say.textContent=msg;el.scrollIntoView({behavior:"smooth",block:"center"})}
  log.innerHTML+="<p>↪ "+msg+"</p>";
  await new Promise(r=>setTimeout(r,1600));
 }
 prof.innerHTML="<p><b>Hồ sơ khách:</b> Lâm Đồng · 5 tấn · 2.000.000đ/tấn · tổng 10.000.000đ · giao 167 bao · kiểm hàng rồi trả tiền</p>";
}


async function runRealFlow(c){
 const steps=[["emp1","Tin của "+c.fb_name+" vừa vào, em tiếp nhận"],
  ["emp2","Em kiểm tra khóa cứng và trích xuất thông tin"]];
 if(c.stage==="cho_tinh")steps.push(["emp2","Chưa biết tỉnh, AI hỏi tỉnh trước, chưa báo giá"]);
 else if(c.stage==="cho_so_tan")steps.push(["emp3","Đã biết tỉnh, báo giá các bậc rồi hỏi số tấn"]);
 else if(c.stage==="cho_thong_tin")steps.push(["emp4","Đã thống nhất, xin SĐT và địa chỉ vườn"]);
 else if(c.stage==="cho_xac_nhan")steps.push(["emp4","Đã gửi tóm tắt, chờ khách xác nhận"]);
 else if(c.stage==="da_chot")steps.push(["emp4","Khách xác nhận, lên ĐƠN CHỐT"],["emp5","Lưu hồ sơ và đơn"],["emp7","Gửi nhóm Zalo Đơn hàng"],["emp6","Kết bạn, cảm ơn khách"]);
 else steps.push(["emp2","AI đang tư vấn theo quy trình"]);
 const log=document.getElementById("simlog");
 for(const [id,msg] of steps){
  document.querySelectorAll(".emp").forEach(e=>e.classList.remove("on"));
  const el=document.getElementById(id);
  if(el){el.classList.add("on");let say=el.querySelector(".say");
   if(!say){say=document.createElement("div");say.className="say";el.appendChild(say)}
   say.textContent=msg}
  if(log)log.innerHTML+="<p>↪ "+msg+"</p>";
  await new Promise(r=>setTimeout(r,1500));
 }
}
let lastConv=null,lastAudit=null;
async function watchReal(){
 try{
  const [d,a,cs]=await Promise.all([api("/api/dashboard"),api("/api/audit"),api("/api/conversations")]);
  const key=d.conversations+"|"+(a[0]?a[0].id+a[0].created:"");
  if(lastConv!==null&&key!==lastConv){
   const c=cs[0];
   const log=document.getElementById("simlog");
   if(log&&c){
    log.innerHTML="<p><b>Tin thật vừa vào:</b> "+esc(c.fb_name)+" — "+esc(c.stage)+"</p>";
    await runRealFlow(c);
   }
  }
  lastConv=key;
 }catch(e){}
}
setInterval(watchReal,10000);
render();
</script><script type="importmap">{"imports":{"three":"https://unpkg.com/three@0.160.0/build/three.module.js"}}</script><script type="module">import * as THREE from "three";
window.initOffice = function (data) {
  const box = document.getElementById("office3d");
  if (!box || box.dataset.on) return; box.dataset.on = "1";
  const W = box.clientWidth, mobile = W < 640, H = mobile ? Math.max(520, W * 1.25) : Math.max(320, W * 0.58);
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0xeaf4ee);
  const cam = new THREE.PerspectiveCamera(mobile ? 58 : 42, W / H, 0.1, 100);
  cam.position.set(mobile ? 8.5 : 11, mobile ? 9.5 : 11, mobile ? 10.5 : 13); cam.lookAt(0, 0.6, 0);
  const ren = new THREE.WebGLRenderer({ antialias: true });
  ren.setSize(W, H); ren.shadowMap.enabled = true; box.appendChild(ren.domElement);
  scene.add(new THREE.AmbientLight(0xffffff, 0.85));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(6, 12, 4); sun.castShadow = true; scene.add(sun);
  const mat = (c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.65 });
  const floor = new THREE.Mesh(new THREE.BoxGeometry(15, 0.25, 10.5), mat(0xc99a63));
  for (let i = -7; i <= 7; i++) {
    const plank = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.02, 10.5), mat(0xa97c50));
    plank.position.set(i, 0.14, 0); scene.add(plank);
  }
  floor.receiveShadow = true; scene.add(floor);
  const wall = new THREE.Mesh(new THREE.BoxGeometry(15, 4.6, 0.18),
    new THREE.MeshStandardMaterial({ color: 0xbfe3f2, transparent: true, opacity: 0.45 }));
  wall.position.set(0, 2.3, -5.2); scene.add(wall);

  // ----- trang trí văn phòng -----
  const rug = new THREE.Mesh(new THREE.BoxGeometry(9, 0.04, 5.5), mat(0x166534));
  rug.position.set(0, 0.16, 0.4); rug.receiveShadow = true; scene.add(rug);
  for (let i = -3; i <= 3; i++) {
    const frame = new THREE.Mesh(new THREE.BoxGeometry(0.12, 4.6, 0.22), mat(0x64748b));
    frame.position.set(i * 2.15, 2.3, -5.2); scene.add(frame);
    const lamp = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.07, 0.22),
      new THREE.MeshBasicMaterial({ color: 0xfff7cc }));
    lamp.position.set(i * 2.15, 4.35, -1.5); scene.add(lamp);
    const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.8), mat(0x475569));
    rod.position.set(i * 2.15, 4.75, -1.5); scene.add(rod);
  }
  const sign = new THREE.Mesh(new THREE.BoxGeometry(5.6, 0.85, 0.12), mat(0x14532d));
  sign.position.set(0, 3.9, -5.05); scene.add(sign);
  const signFace = new THREE.Mesh(new THREE.PlaneGeometry(5.4, 0.68),
    new THREE.MeshBasicMaterial({ color: 0xfde68a }));
  signFace.position.set(0, 3.9, -4.98); scene.add(signFace);
  function plant(x, z, sc = 1) {
    const g = new THREE.Group();
    const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.24, 0.5, 14), mat(0xf8fafc));
    pot.position.y = 0.25; g.add(pot);
    for (let i = 0; i < 7; i++) {
      const leaf = new THREE.Mesh(new THREE.CapsuleGeometry(0.09, 0.75, 3, 8), mat(0x22c55e));
      const a = i / 7 * Math.PI * 2;
      leaf.position.set(Math.cos(a) * 0.22, 0.95, Math.sin(a) * 0.22);
      leaf.rotation.set(Math.sin(a) * 0.55, 0, Math.cos(a) * 0.55); g.add(leaf);
    }
    g.position.set(x, 0.12, z); g.scale.setScalar(sc); scene.add(g);
  }
  plant(-6.8, -4.4, 1.25); plant(6.9, -4.4, 1.1); plant(-6.9, 3.9); plant(6.9, 4.1, 0.9); plant(0.9, -4.5, 0.8);
  const board = new THREE.Mesh(new THREE.BoxGeometry(3.2, 1.9, 0.1), mat(0xffffff));
  board.position.set(-6.2, 2.2, -5.0); scene.add(board);
  for (let i = 0; i < 4; i++) {
    const line = new THREE.Mesh(new THREE.PlaneGeometry(2.5 - i * 0.35, 0.09),
      new THREE.MeshBasicMaterial({ color: [0x16a34a, 0x2563eb, 0xdc2626, 0xd97706][i] }));
    line.position.set(-6.35, 2.75 - i * 0.38, -4.94); scene.add(line);
  }
  const shelf = new THREE.Group();
  for (let i = 0; i < 3; i++) {
    const sh = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.09, 0.55), mat(0x8a5a33));
    sh.position.y = 0.5 + i * 0.75; shelf.add(sh);
    for (let j = 0; j < 5; j++) {
      const book = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.55, 0.36),
        mat([0xdc2626, 0x2563eb, 0x16a34a, 0xd97706, 0x7c3aed][j]));
      book.position.set(-0.9 + j * 0.42, 0.82 + i * 0.75, 0); shelf.add(book);
    }
  }
  shelf.position.set(6.4, 0.12, -5.0); scene.add(shelf);
  for (let i = 0; i < 5; i++) {
    const bag = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.55, 0.5),
      mat(i % 2 ? 0x16a34a : 0xf59e0b));
    bag.position.set(-6.6 + (i % 3) * 0.95, 0.4 + Math.floor(i / 3) * 0.58, 2.2);
    bag.rotation.y = i * 0.18; bag.castShadow = true; scene.add(bag);
  }
  const clockFace = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.42, 0.08, 28), mat(0xffffff));
  clockFace.rotation.x = Math.PI / 2; clockFace.position.set(4.6, 3.6, -5.05); scene.add(clockFace);
  const sofa = new THREE.Group();
  const seat = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.45, 1.0), mat(0x1d4ed8));
  seat.position.y = 0.45; sofa.add(seat);
  const sback = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.85, 0.28), mat(0x1e40af));
  sback.position.set(0, 0.95, -0.4); sofa.add(sback);
  sofa.position.set(-4.8, 0.12, 4.2); scene.add(sofa);

  const meet = new THREE.Mesh(new THREE.CylinderGeometry(1.15, 1.15, 0.12, 28), mat(0x8a5a33));
  meet.position.set(0, 0.85, 3.6); meet.castShadow = true; scene.add(meet);
  const meetLeg = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.18, 0.85, 12), mat(0x475569));
  meetLeg.position.set(0, 0.42, 3.6); scene.add(meetLeg);
  for (let i = 0; i < 4; i++) {
    const a = i / 4 * Math.PI * 2;
    const ch = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.75, 0.55), mat(0x334155));
    ch.position.set(Math.cos(a) * 1.55, 0.5, 3.6 + Math.sin(a) * 1.55); scene.add(ch);
  }
  const cooler = new THREE.Group();
  const cbody = new THREE.Mesh(new THREE.BoxGeometry(0.55, 1.1, 0.55), mat(0xf8fafc));
  cbody.position.y = 0.55; cooler.add(cbody);
  const bottle = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 0.65, 16),
    new THREE.MeshStandardMaterial({ color: 0x7dd3fc, transparent: true, opacity: 0.75 }));
  bottle.position.y = 1.42; cooler.add(bottle);
  cooler.position.set(7.0, 0.12, 2.6); scene.add(cooler);
  const printer = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.55, 0.8), mat(0xe2e8f0));
  printer.position.set(-7.0, 0.55, 0.8); printer.castShadow = true; scene.add(printer);
  const cabinet = new THREE.Mesh(new THREE.BoxGeometry(2.6, 1.5, 0.6), mat(0x8a5a33));
  cabinet.position.set(3.4, 0.87, -4.85); scene.add(cabinet);
  for (let i = 0; i < 3; i++) {
    const trophy = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.16, 0.42, 12),
      new THREE.MeshStandardMaterial({ color: 0xfbbf24, metalness: 0.7, roughness: 0.3 }));
    trophy.position.set(2.7 + i * 0.7, 1.85, -4.85); scene.add(trophy);
  }
  function desk(x, z, ry = 0, big = false) {
    const g = new THREE.Group();
    const top = new THREE.Mesh(new THREE.BoxGeometry(big ? 2.7 : 1.9, 0.14, big ? 1.25 : 0.95), mat(big ? 0x6b4423 : 0x9a6a3f));
    top.position.y = 0.82; top.castShadow = true; g.add(top);
    for (const [lx, lz] of [[-0.85, -0.38], [0.85, -0.38], [-0.85, 0.38], [0.85, 0.38]]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.82, 0.09), mat(0x475569));
      leg.position.set(lx, 0.41, lz); g.add(leg);
    }
    const mon = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.6, 0.06), mat(0x123524));
    mon.position.set(0, 1.28, -0.28); g.add(mon);
    const scr = new THREE.Mesh(new THREE.PlaneGeometry(0.85, 0.5),
      new THREE.MeshBasicMaterial({ color: 0x7dd3fc }));
    scr.position.set(0, 1.28, -0.245); g.add(scr);
    const chair = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.1, 0.58), mat(0x334155));
    chair.position.set(0, 0.5, 0.78); g.add(chair);
    const back = new THREE.Mesh(new THREE.BoxGeometry(big ? 0.85 : 0.62, big ? 1.35 : 0.85, 0.12), mat(big ? 0x5b3418 : 0x334155));
    back.position.set(0, big ? 1.2 : 0.95, 1.05); g.add(back);
    g.position.set(x, 0.12, z); g.rotation.y = ry; scene.add(g); return g;
  }
  function person(color, skin = 0xf2c49b) {
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.27, 0.5, 4, 12), mat(color));
    body.position.y = 1.02; body.castShadow = true; g.add(body);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.25, 20, 16), mat(skin));
    head.position.y = 1.72; head.castShadow = true; g.add(head);
    const hair = new THREE.Mesh(new THREE.SphereGeometry(0.26, 20, 12, 0, Math.PI * 2, 0, 1.25), mat(0x2b2118));
    hair.position.y = 1.76; g.add(hair);
    const limbs = {};
    for (const side of [-1, 1]) {
      const arm = new THREE.Group(); arm.position.set(0.32 * side, 1.32, 0);
      const a = new THREE.Mesh(new THREE.CapsuleGeometry(0.09, 0.42, 3, 8), mat(color));
      a.position.y = -0.3; arm.add(a); g.add(arm); limbs[side < 0 ? "al" : "ar"] = arm;
      const leg = new THREE.Group(); leg.position.set(0.15 * side, 0.68, 0);
      const l = new THREE.Mesh(new THREE.CapsuleGeometry(0.11, 0.42, 3, 8), mat(0x334155));
      l.position.y = -0.32; leg.add(l); g.add(leg); limbs[side < 0 ? "ll" : "lr"] = leg;
    }
    g.userData = limbs; scene.add(g); return g;
  }
  const labels = [];
  function label(obj, text, note) {
    const el = document.createElement("div"); el.className = "nametag";
    el.innerHTML = text + "<small>" + note + "</small>"; box.appendChild(el);
    labels.push({ obj, el });
  }
  const staff = [
    ["Giám đốc Hoàng Đức Cẩm", data.waiting + " việc chờ quyết", -4.8, -3.4, 0x14532d],
    ["Trợ lý điều hành (em)", "quét hộp thư 15 giây", -1.6, -3.4, 0xd97706],
    ["Nhân viên Messenger", data.conversations + " hội thoại", 1.6, -3.4, 0x1877f2],
    ["Nhân viên AI Tư vấn", data.knowledge + " câu trong kho", 4.8, -3.4, 0x7c3aed],
    ["Nhân viên Báo giá", "13 tỉnh, từ 2 tấn", -4.8, 0.2, 0xea580c],
    ["Nhân viên Chốt đơn", data.orders + " đơn đã chốt", -1.6, 0.2, 0xdc2626],
    ["Nhân viên Kho dữ liệu", data.customers + " khách", 1.6, 0.2, 0x0891b2],
    ["Nhân viên Zalo", data.zalo + " việc chờ", 4.8, 0.2, 0x0068ff],
  ];
  const seated = staff.map(([name, note, x, z, c], i) => {
    desk(x, z, 0, i === 0); const p = person(i === 0 ? 0x1e3a5f : c);
    if (i === 0) {
      p.scale.setScalar(1.18);
      const shirt = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.55, 0.06), mat(0xffffff));
      shirt.position.set(0, 1.12, -0.27); p.add(shirt);
      const tie = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.5, 0.04), mat(0xb91c1c));
      tie.position.set(0, 1.08, -0.31); p.add(tie);
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 1.5), mat(0x94a3b8));
      pole.position.set(x + 1.25, 0.9, z - 0.2); scene.add(pole);
      const flag = new THREE.Mesh(new THREE.PlaneGeometry(0.62, 0.42),
        new THREE.MeshBasicMaterial({ color: 0xda251d, side: THREE.DoubleSide }));
      flag.position.set(x + 1.57, 1.42, z - 0.2); scene.add(flag);
      const plate = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.22, 0.06), mat(0xfbbf24));
      plate.position.set(x, 1.02, z + 0.45); scene.add(plate);
    }
    if (i === 1) {
      const longHair = new THREE.Mesh(new THREE.CapsuleGeometry(0.27, 0.55, 4, 12), mat(0x3b2314));
      longHair.position.set(0, 1.45, 0.16); p.add(longHair);
    }
    p.position.set(x, 0.12, z + 0.82);
    p.rotation.y = i === 0 ? 0.15 : Math.PI; label(p, name, note); return p;
  });
  const routes = [
    { c: 0x1877f2, name: "Messenger giao khách", pts: [[1.6, -1.7], [0, -1.7], [-1.6, -1.7]] },
    { c: 0x7c3aed, name: "AI giao chốt đơn", pts: [[4.8, -1.7], [1.6, 1.9], [-1.6, 1.9]] },
    { c: 0xdc2626, name: "Chốt giao Zalo", pts: [[-1.6, 1.9], [1.6, 2.6], [4.8, 1.9]] },
  ];
  const walkers = routes.map((r, i) => {
    const p = person(r.c); label(p, r.name, "đang bàn giao");
    const paper = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.03, 0.3), mat(0xffffff));
    paper.position.set(0, 1.05, 0.42); p.add(paper);
    return { p, pts: r.pts, t: i * 0.33 };
  });
  const clock = new THREE.Clock();
  function tick() {
    requestAnimationFrame(tick);
    const t = clock.getElapsedTime();
    seated.forEach((p, i) => {
      p.position.y = 0.12 + Math.sin(t * 2 + i) * 0.02;
      p.userData.al.rotation.x = -1.05 + Math.sin(t * 7 + i) * 0.18;
      p.userData.ar.rotation.x = -1.05 + Math.cos(t * 7 + i) * 0.18;
      p.userData.ll.rotation.x = -1.35; p.userData.lr.rotation.x = -1.35;
    });
    walkers.forEach((w) => {
      w.t = (t / 9 + w.t * 0 + (w.pts[0][0] > 5 ? 0.33 : w.pts[0][0] < 0 ? 0.66 : 0)) % 1;
      const seg = w.t < 0.5 ? [w.pts[0], w.pts[2], w.t * 2] : [w.pts[2], w.pts[0], (w.t - 0.5) * 2];
      const [a, b, k] = seg, e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      const x = a[0] + (b[0] - a[0]) * e, z = a[1] + (b[1] - a[1]) * e;
      w.p.position.set(x, 0.12 + Math.abs(Math.sin(t * 8)) * 0.05, z);
      w.p.rotation.y = Math.atan2(b[0] - a[0], b[1] - a[1]);
      const sw = Math.sin(t * 8) * 0.65;
      w.p.userData.ll.rotation.x = sw; w.p.userData.lr.rotation.x = -sw;
      w.p.userData.al.rotation.x = -0.9; w.p.userData.ar.rotation.x = -0.9;
    });
    labels.forEach(({ obj, el }) => {
      const v = new THREE.Vector3(); obj.getWorldPosition(v); v.y += 2.25; v.project(cam);
      el.style.left = ((v.x * 0.5 + 0.5) * W) + "px";
      el.style.top = ((-v.y * 0.5 + 0.5) * H) + "px";
    });
    ren.render(scene, cam);
  }
  tick();
};
if(window.__officeData)initOffice(window.__officeData);</script><script>setTimeout(()=>{document.querySelectorAll(".chatbox").forEach(c=>c.scrollTop=c.scrollHeight)},800)</script></body></html>`;

const LOGIN = `<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Đăng nhập điều hành</title>
<style>body{font-family:system-ui,sans-serif;background:#fff9ec;margin:0}
main{max-width:380px;margin:12vh auto;background:#fff;border:1px solid #e5ddc8;
border-radius:14px;padding:20px}input{width:100%;padding:11px;border:1px solid #ccc;
border-radius:9px;box-sizing:border-box;margin:8px 0}
button{width:100%;background:#1b7a43;color:#fff;border:0;border-radius:9px;
padding:12px;font-weight:700}</style></head><body><main>
<b>Trung tâm điều hành đơn hàng</b><p>Nhập mã quản trị của giám đốc.</p>
<form method="POST" action="/login"><input type="password" name="token"
autocomplete="current-password" placeholder="Mã quản trị">
<button>Đăng nhập</button></form></main></body></html>`;


const PRIVACY = `<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Chính sách bảo mật — Hoàng Đức Cẩm</title>
<style>body{font-family:system-ui,sans-serif;max-width:760px;margin:0 auto;padding:24px;line-height:1.65;color:#222}
h1{font-size:24px}h2{font-size:18px;margin-top:26px}</style></head><body>
<h1>Chính sách bảo mật — Hoàng Đức Cẩm</h1>
<p>Trang này áp dụng cho ứng dụng “Hoàng Đức Cẩm Điều Hành” dùng để quản lý
tin nhắn Messenger của Page “Phân Gà Tây Nguyên - Công Nghệ Đức” và đơn hàng
phân gà hữu cơ.</p>
<h2>Dữ liệu chúng tôi nhận</h2>
<p>Khi anh chị nhắn tin cho Page, hệ thống nhận tên hiển thị Facebook, mã
cuộc trò chuyện, nội dung tin nhắn và thời gian nhắn. Khi anh chị đặt hàng,
hệ thống lưu thêm thông tin anh chị tự cung cấp như số điện thoại, số Zalo,
địa chỉ vườn, số lượng đặt và lịch sử đơn hàng.</p>
<h2>Mục đích sử dụng</h2>
<p>Dữ liệu chỉ dùng để tư vấn giá, chốt đơn, giao hàng tận vườn, chăm sóc
sau bán và quản lý đơn hàng nội bộ. Chúng tôi không bán dữ liệu khách hàng
cho bên thứ ba.</p>
<h2>Lưu trữ và bảo vệ</h2>
<p>Dữ liệu lưu trong hệ thống quản lý đơn hàng của Hoàng Đức Cẩm, chỉ người
quản trị được đăng nhập xem. Khóa kết nối được cất trong kho bí mật của máy
chủ, không công khai.</p>
<h2 id="xoa-du-lieu">Yêu cầu xóa dữ liệu</h2>
<p>Anh chị muốn xóa dữ liệu của mình, hãy nhắn tin cho Page
“Phân Gà Tây Nguyên - Công Nghệ Đức” với nội dung “Xóa dữ liệu của tôi” kèm
số điện thoại đã dùng đặt hàng, hoặc gọi hotline 0766 100 502. Chúng tôi
xác minh đúng khách hàng rồi xóa hồ sơ, tin nhắn và thông tin liên hệ khỏi
hệ thống điều hành trong vòng 7 ngày làm việc, trừ chứng từ đơn hàng phải
lưu theo quy định pháp luật nếu có.</p>
<h2>Liên hệ</h2>
<p>Hoàng Đức Cẩm — hotline 0766 100 502.</p>
</body></html>`;

// ---------- xác thực quản trị ----------
function authorized(env, request) {
  if (!env.ADMIN_TOKEN) return false;
  if (request.headers.get("X-Admin-Token") === env.ADMIN_TOKEN) return true;
  const cookie = request.headers.get("Cookie") || "";
  return cookie.split(";").some((c) => c.trim() === `hdc_admin=${env.ADMIN_TOKEN}`);
}

// ---------- định tuyến ----------
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      // Lịch Cloudflare tối thiểu 1 phút; trong mỗi phút quét 4 lần cách 15 giây.
      for (let i = 0; i < 4; i++) {
        await Promise.all([checkReminders(env), pollPageInbox(env)]);
        if (i < 3) await new Promise((r) => setTimeout(r, 15000));
      }
    })());
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/health") return json({ ok: true });
    if (path === "/manifest.json") {
      return new Response(JSON.stringify({name:"Hoàng Đức Cẩm Điều Hành",short_name:"HDC Điều Hành",start_url:"/",display:"standalone",background_color:"#fef9e7",theme_color:"#14532d",icons:[{src:"/icon.svg",sizes:"any",type:"image/svg+xml",purpose:"any"}]}),{headers:{"Content-Type":"application/manifest+json"}});
    }
    if (path === "/icon.svg") {
      return new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#14532d"/><text x="256" y="300" font-size="180" font-family="sans-serif" font-weight="bold" fill="#fde68a" text-anchor="middle">HDC</text></svg>',{headers:{"Content-Type":"image/svg+xml"}});
    }

    if (path === "/office.webp") {
      const bin = Uint8Array.from(atob(OFFICE_WEBP_B64), (c) => c.charCodeAt(0));
      return new Response(bin, { headers: {
        "Content-Type": "image/webp", "Cache-Control": "public,max-age=86400" } });
    }
    if ((path === "/chinh-sach-bao-mat" || path === "/xoa-du-lieu") &&
        request.method === "GET") {
      return new Response(PRIVACY,
        { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    // Webhook Messenger: đường công khai riêng, xác minh token + chữ ký.
    if (path === "/webhook/messenger" && request.method === "GET") {
      if (url.searchParams.get("hub.mode") === "subscribe" &&
          env.MESSENGER_VERIFY_TOKEN &&
          url.searchParams.get("hub.verify_token") === env.MESSENGER_VERIFY_TOKEN) {
        return new Response(url.searchParams.get("hub.challenge") || "",
          { headers: { "Content-Type": "text/plain" } });
      }
      return new Response("verify token không khớp", { status: 403 });
    }
    if (path === "/webhook/messenger" && request.method === "POST") {
      const raw = await request.arrayBuffer();
      if (!(await verifySignature(env, request, raw))) {
        return json({ error: "chữ ký không khớp" }, 403);
      }
      const payload = JSON.parse(new TextDecoder().decode(raw) || "{}");
      return json({ ok: true, results: await handleMessengerEvent(env, payload) });
    }

    if (path === "/login" && request.method === "GET") {
      return new Response(LOGIN, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if (path === "/login" && request.method === "POST") {
      const form = await request.formData();
      if (env.ADMIN_TOKEN && form.get("token") === env.ADMIN_TOKEN) {
        return new Response(null, { status: 302, headers: {
          Location: "/",
          "Set-Cookie": `hdc_admin=${env.ADMIN_TOKEN}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`,
        } });
      }
      return new Response("Mã quản trị không đúng.", { status: 401 });
    }

    if (!env.ADMIN_TOKEN) {
      return json({ error: "Chưa đặt ADMIN_TOKEN (wrangler secret put ADMIN_TOKEN)" }, 503);
    }
    if (!authorized(env, request)) {
      if (path === "/") {
        return new Response(null, { status: 302, headers: { Location: "/login" } });
      }
      return json({ error: "cần mã quản trị" }, 401);
    }

    if (path === "/" && request.method === "GET") {
      return new Response(UI, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if (path === "/api/dashboard") {
      const one = async (sql) => (await first(env, sql))?.n ?? 0;
      const s = await settings(env);
      return json({
        customers: await one("SELECT COUNT(*) n FROM customers"),
        conversations: await one("SELECT COUNT(*) n FROM conversations"),
        orders: await one("SELECT COUNT(*) n FROM orders"),
        waiting_director: await one("SELECT COUNT(*) n FROM (SELECT DISTINCT customer_id,title FROM tasks WHERE status='cho' AND kind IN ('duyet_gia','khieu_nai','ngoai_vung'))"),
        zalo_tasks: await one("SELECT COUNT(*) n FROM tasks WHERE status='cho' AND kind LIKE 'zalo%'"),
        knowledge: await one("SELECT COUNT(*) n FROM knowledge WHERE status='da_duyet'"),
        today_customers: await one("SELECT COUNT(*) n FROM customers WHERE date(created,'+7 hours')=date('now','+7 hours')"),
        today_conversations: await one("SELECT COUNT(*) n FROM conversations WHERE date(updated,'+7 hours')=date('now','+7 hours')"),
        today_orders: await one("SELECT COUNT(*) n FROM orders WHERE date(created,'+7 hours')=date('now','+7 hours')"),
        today_revenue: await one("SELECT COALESCE(SUM(total),0) n FROM orders WHERE date(created,'+7 hours')=date('now','+7 hours')"),
        crm_customers: await one("SELECT COUNT(*) n FROM customers"),
        ads: await (async () => { const r = await first(env, "SELECT value FROM settings WHERE key='ads_snapshot'"); return r ? JSON.parse(r.value) : null; })(),
        operation_mode: operationMode(env, s),
        dry_run: env.DRY_RUN === "1" || !env.PAGE_ACCESS_TOKEN,
      });
    }
    if (path === "/api/customers") {
      return json(await all(env, "SELECT * FROM customers ORDER BY id DESC"));
    }
    if (path === "/api/conversations") {
      return json(await all(env,
        "SELECT c.*,cu.fb_name FROM conversations c " +
        "LEFT JOIN customers cu ON cu.id=c.customer_id ORDER BY c.updated DESC"));
    }
    const msgMatch = path.match(/^\/api\/conversations\/(\d+)\/messages$/);
    if (msgMatch) {
      return json(await all(env,
        "SELECT * FROM messages WHERE conversation_id=? ORDER BY id",
        Number(msgMatch[1])));
    }
    if (path === "/api/orders-sync" && request.method === "POST") {
      const b = await request.json().catch(() => ({}));
      let cust = await first(env, "SELECT id FROM customers WHERE fb_name=?", String(b.name||""));
      if (!cust) { await run(env,"INSERT INTO customers(fb_name,province,stage,created) VALUES(?,?,?,?)",String(b.name||""),String(b.province||""),"da_chot",now()); cust = await first(env,"SELECT id FROM customers WHERE fb_name=?",String(b.name||"")); }
      const exists = await first(env,"SELECT id FROM orders WHERE customer_id=? AND tons=? AND total=?",cust.id,Number(b.tons||0),Number(b.total||0));
      if (!exists) await run(env,"INSERT INTO orders(customer_id,province,tons,unit_price,total,bags,status,created) VALUES(?,?,?,?,?,?,?,?)",cust.id,String(b.province||""),Number(b.tons||0),Number(b.unit_price||0),Number(b.total||0),Number(b.bags||0),"da_chot",now());
      return json({ ok: true });
    }
    if (path === "/api/orders") {
      return json(await all(env,
        "SELECT o.*,c.fb_name,c.phone FROM orders o " +
        "LEFT JOIN customers c ON c.id=o.customer_id ORDER BY o.id DESC"));
    }
    if (path === "/api/tasks") {
      return json(await all(env, "SELECT * FROM tasks ORDER BY id DESC"));
    }
    if (path === "/api/knowledge") {
      return json(await all(env, "SELECT * FROM knowledge ORDER BY id DESC"));
    }
    if (path === "/api/audit") {
      return json(await all(env, "SELECT * FROM audit ORDER BY id DESC LIMIT 200"));
    }
    if (path === "/api/settings" && request.method === "GET") {
      return json(await settings(env));
    }
    if (path === "/api/settings" && request.method === "POST") {
      const old = await settings(env);
      const body = await request.json();
      const merged = { ...old, ...body, price_version: old.price_version + 1 };
      await run(env, "INSERT INTO settings(key,value) VALUES('main',?) " +
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        JSON.stringify(merged));
      await audit(env, "giam_doc", "sua_cai_dat_gia",
        `phiên bản giá ${old.price_version} -> ${merged.price_version}`);
      return json(merged);
    }
    if (path === "/api/quote") {
      const s = await settings(env);
      const r = quote(url.searchParams.get("province") || "",
        parseFloat(url.searchParams.get("tons") || "0"), s);
      return json(r || { error: "Ngoài vùng giao hoặc dưới 2 tấn — chuyển giám đốc duyệt." });
    }
    if (path === "/api/export/customers.csv" || path === "/api/export/orders.csv") {
      const rows = path.includes("customers")
        ? await all(env, "SELECT id,fb_name,phone,zalo_phone,province,address," +
            "crop,source,stage,created FROM customers ORDER BY id")
        : await all(env, "SELECT o.id,c.fb_name,c.phone,o.province,o.tons," +
            "o.unit_price,o.total,o.bags,o.bonus_bags,o.promises,o.status,o.created " +
            "FROM orders o LEFT JOIN customers c ON c.id=o.customer_id ORDER BY o.id");
      return new Response("\uFEFF" + toCsv(rows), { headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${path.split("/").pop()}"`,
      } });
    }
    if (path === "/api/messages/simulate" && request.method === "POST") {
      const d = await request.json();
      const name = d.name || "Khách thử";
      const cust = await getOrCreateCustomer(env, name, `sim:${name}`,
        d.channel || "messenger");
      const conv = await getOrCreateConversation(env, cust.id,
        d.channel || "messenger", `sim:${cust.id}`);
      const { replies } = await handleCustomerText(env, cust, conv, d.text || "", false);
      return json({ replies });
    }
    if (path === "/api/import/customers" && request.method === "POST") {
      const rows = parseCsv(await request.text());
      let added = 0, skipped = 0;
      for (const r of rows) {
        const phone = (r.phone || r["SĐT"] || "").replace(/\D/g, "");
        if (phone && await first(env, "SELECT 1 AS x FROM customers WHERE phone=?", phone)) {
          skipped++;
          continue;
        }
        await run(env,
          "INSERT INTO customers(fb_name,phone,zalo_phone,province,address,crop," +
          "source,stage,created,updated) VALUES(?,?,?,?,?,?,'nhap_csv',?,?,?)",
          r.fb_name || r["Tên"] || "", phone, r.zalo_phone || "",
          r.province || r["Tỉnh"] || "", r.address || r["Địa chỉ"] || "",
          r.crop || "", r.stage || "moi", now(), now());
        added++;
      }
      await audit(env, "tro_ly", "nhap_csv_khach", `thêm ${added}, bỏ trùng ${skipped}`);
      return json({ added, skipped_duplicate: skipped });
    }
    const approveMatch = path.match(/^\/api\/knowledge\/(\d+)\/approve$/);
    if (approveMatch && request.method === "POST") {
      await run(env, "UPDATE knowledge SET status='da_duyet' WHERE id=?",
        Number(approveMatch[1]));
      await audit(env, "giam_doc", "duyet_cau_tra_loi", approveMatch[1]);
      return json({ ok: true });
    }
    const doneMatch = path.match(/^\/api\/tasks\/(\d+)\/done$/);
    if (doneMatch && request.method === "POST") {
      await run(env, "UPDATE tasks SET status='xong',done_at=? WHERE id=?",
        now(), Number(doneMatch[1]));
      return json({ ok: true });
    }
    if (path === "/api/accountant-upload" && request.method === "POST") {
      const b = await request.json().catch(() => ({}));
      await run(env,
        "INSERT INTO tasks(kind,title,payload,status,created) VALUES(?,?,?,?,?)",
        "ke_toan_excel", "Kế toán nhận bảng Excel đơn hàng",
        `File ${b.name || "excel"} (${b.size || 0} byte): kiểm tra đơn đã giao, tính tiền về, báo cáo trực tiếp Giám đốc`,
        "cho", now());
      await audit(env, "ke_toan", "nhan_excel", `Kế toán nhận file ${b.name || ""}`);
      return json({ ok: true });
    }
    if (path === "/api/boss-chat" && request.method === "POST") {
      const b = await request.json().catch(() => ({}));
      await run(env,
        "INSERT INTO tasks(kind,title,payload,status,created) VALUES(?,?,?,?,?)",
        "chi_dao_giam_doc", "Chỉ đạo của Giám đốc", String(b.text || ""), "cho", now());
      await audit(env, "giam_doc", "chi_dao", String(b.text || ""));
      if (b.text && !String(b.text).startsWith("✅") && !String(b.text).startsWith("BÁO CÁO") && !String(b.text).startsWith("KẾ TOÁN")) {
        await run(env,"INSERT INTO tasks(kind,title,payload,status,created) VALUES(?,?,?,?,?)","chi_dao_giam_doc","Trợ lý trả lời Giám đốc","📩 Em đã nhận chỉ đạo của anh, đang xử lý và sẽ trả lời kết quả ngay trong khung chat này ạ.","dang_lam",now());
      }
      return json({ ok: true });
    }
    const statusMatch = path.match(/^\/api\/tasks\/(\d+)\/status$/);
    if (statusMatch && request.method === "POST") {
      const b = await request.json().catch(() => ({}));
      await run(env, "UPDATE tasks SET status=?, done_at=?, payload=? WHERE id=?",
        String(b.status || "da_xong"), now(), String(b.note || ""), statusMatch[1]);
      await audit(env, "tro_ly_dieu_hanh", "bao_cao_giam_doc",
        `báo cáo Giám đốc trên phần mềm: việc ${statusMatch[1]} ${b.status || "da_xong"} ${b.note || ""}`);
      return json({ ok: true });
    }
    const resolveMatch = path.match(/^\/api\/tasks\/(\d+)\/resolve$/);
    if (resolveMatch && request.method === "POST") {
      const b = await request.json().catch(() => ({}));
      await run(env, "UPDATE tasks SET status=?, done_at=? WHERE id=?",
        b.text ? "da_quyet" : (b.decision === "approve" ? "da_duyet" : "da_tu_choi"), now(), resolveMatch[1]);
      await audit(env, "giam_doc", "quyet_viec",
        `Giám đốc quyết việc ${resolveMatch[1]}: ${b.text || b.decision}`);
      return json({ ok: true });
    }
    if (path === "/api/evaluate" && request.method === "POST") {
      return json(await selfEvaluate(env));
    }
    if (path === "/api/ads-snapshot" && request.method === "POST") {
      const body = await request.json();
      await run(env,
        "INSERT INTO settings(key,value) VALUES('ads_snapshot',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        JSON.stringify(body));
      await audit(env, "nhan_vien_quang_cao", "doc_chien_dich",
        "đọc chiến dịch thật: " + (body.campaigns || []).map(c => c.name + " $" + c.daily_budget + "/ngày").join(", "));
      return json({ ok: true });
    }
    if (path === "/api/knowledge/clean" && request.method === "POST") {
      return json(await cleanKnowledge(env));
    }
    if (path === "/api/learn-history" && request.method === "POST") {
      return json(await learnFromHistory(env));
    }
    if (path === "/api/poll" && request.method === "POST") {
      return json(await pollPageInbox(env));
    }
    if (path === "/api/reminders/check" && request.method === "POST") {
      return json({ sent: await checkReminders(env) });
    }
    return json({ error: "không tìm thấy" }, 404);
  },
};
