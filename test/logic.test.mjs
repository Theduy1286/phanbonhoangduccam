import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SETTINGS, SEED_KNOWLEDGE, decide, knowledgeLearnDecision,
  knowledgeLookup, learnFromMetaDecision, quote,
} from "../src/logic.js";
import worker from "../src/worker.js";

const S = DEFAULT_SETTINGS;
const seedRows = SEED_KNOWLEDGE.map(([question, intent, template], i) => ({
  id: i + 1, question, intent, template, status: "da_duyet", price_version: 1,
}));
const freshState = (name = "Khách thử") => ({
  customer: { fb_name: name, phone: null, province: null, address: null },
  conv: { stage: "moi", tons: null },
  knowledge: seedRows,
});
function apply(state, d) {
  Object.assign(state.customer, d.customerPatch);
  state.conv.stage = d.stage;
  state.conv.tons = d.tons;
  return d;
}

test("giá tỉnh gần", () => {
  assert.deepEqual(
    (({ unit_price, total, bags }) => [unit_price, total, bags])(quote("Lâm Đồng", 2, S)),
    [2100000, 4200000, 67]);
  assert.deepEqual(
    (({ unit_price, total, bags }) => [unit_price, total, bags])(quote("Đồng Nai", 5, S)),
    [2000000, 10000000, 167]);
});

test("giá tỉnh xa các bậc", () => {
  assert.equal(quote("Gia Lai", 2, S).unit_price, 2300000);
  assert.equal(quote("Gia Lai", 5, S).unit_price, 2200000);
  assert.equal(quote("Gia Lai", 10, S).unit_price, 2100000);
  assert.equal(quote("Gia Lai", 15, S).unit_price, 2100000);
  assert.equal(quote("Gia Lai", 16, S).unit_price, 2000000);
});

test("chưa biết tỉnh không báo giá", () => {
  const d = decide(freshState(), "Phân gà giá bao nhiêu một tấn anh?", S);
  const joined = d.replies.join(" ");
  assert.match(joined, /tỉnh nào/);
  assert.doesNotMatch(joined, /\d\.\d{3}\.\d{3}/);
});

test("biết tỉnh chưa biết tấn: báo giá các bậc trước, hỏi tấn sau", () => {
  const far = decide(freshState(), "Em ở Gia Lai, giá sao anh?", S).replies.join(" ");
  assert.match(far, /2 đến dưới 5 tấn: 2\.300\.000đ\/tấn/);
  assert.match(far, /trên 15 tấn: 2\.000\.000đ\/tấn/);
  assert.ok(far.indexOf("2.300.000đ") < far.indexOf("bao nhiêu tấn"));
  const near = decide(freshState(), "Em ở Lâm Đồng", S).replies.join(" ");
  assert.match(near, /2 đến dưới 5 tấn: 2\.100\.000đ\/tấn; từ 5 tấn trở lên: 2\.000\.000đ\/tấn/);
  assert.ok(near.indexOf("2.100.000đ") < near.indexOf("bao nhiêu tấn"));
});

test("dưới 2 tấn gửi 2 tin gợi ý", () => {
  const d = decide(freshState(), "Em ở Lâm Đồng lấy 1 tấn được không?", S);
  assert.equal(d.replies.length, 2);
  assert.match(d.replies[0], /không ghép xe/);
});

test("ngoài vùng chuyển giám đốc", () => {
  const d = decide(freshState(), "Em ở Khánh Hòa lấy 5 tấn", S);
  assert.match(d.replies[0], /kiểm tra lại lịch xe/);
  assert.equal(d.tasks.filter((t) => t.kind === "ngoai_vung").length, 1);
});

test("chốt đơn trọn vòng", () => {
  const st = freshState("Nguyễn Văn Thử");
  apply(st, decide(st, "Em ở Gia Lai lấy 5 tấn", S));
  let d = apply(st, decide(st, "SĐT 0912345678, địa chỉ thôn 1 xã Ia Grai", S));
  assert.match(d.replies[0], /tóm tắt đơn/);
  assert.match(d.replies[0], /11\.000\.000đ/);
  d = decide(st, "Em xác nhận chốt đơn nhé", S);
  assert.match(d.replies[0], /ĐƠN CHỐT/);
  assert.match(d.replies[1], /tránh phân giả/);
  assert.equal(d.order.total, 11000000);
  assert.equal(d.order.bags, 167);
  const kinds = new Set(d.tasks.map((t) => t.kind));
  for (const k of ["gui_video", "ghi_sheet", "zalo_nhom", "zalo_ket_ban"]) {
    assert.ok(kinds.has(k), k);
  }
});

test("kho tự học tái sử dụng số liệu mới", () => {
  const learn = knowledgeLearnDecision(seedRows,
    "gia lai lay 5 tan bao nhieu tien", "bao_gia",
    "Dạ {tinh} lấy {tan} tấn tổng {tong} giao {bao} bao ạ.", S);
  assert.equal(learn.insert.status, "cho_duyet"); // rủi ro cao chờ duyệt
  const rows = [...seedRows, { id: 99, ...learn.insert, status: "da_duyet" }];
  const hit = knowledgeLookup(rows, "gia lai lay 5 tan bao nhieu tien",
    { tinh: "Kon Tum", tan: 5, tong: "11.000.000đ", bao: 167 }, S);
  assert.match(hit.reply, /Kon Tum/);
  assert.match(hit.reply, /11\.000\.000đ/);
});

test("echo sai lệch tạo cảnh báo, câu đúng học vào kho", () => {
  const cust = { province: null };
  const conv = { tons: null };
  const bad = learnFromMetaDecision(seedRows, cust, conv,
    "Dạ giá 2.100.000đ/tấn ạ", S);
  assert.ok(bad.violations.length >= 1);
  assert.equal(bad.learn, null);
  const good = learnFromMetaDecision(seedRows, cust, conv,
    "Dạ bên em xuất được hóa đơn VAT ạ", S);
  assert.deepEqual(good.violations, []);
  assert.ok(good.learn.insert || good.learn.existingId);
});

// ----- D1 giả lập trong bộ nhớ để kiểm thử webhook Worker -----
function fakeDb() {
  const tables = { settings: [{ key: "main", value: JSON.stringify(S) }],
    customers: [], conversations: [], messages: [], orders: [], tasks: [],
    knowledge: seedRows.map((r) => ({ ...r, uses: 0 })), audit: [] };
  let seq = 100;
  const exec = (sql, args) => {
    const norm = sql.replace(/\s+/g, " ").trim();
    let m;
    if ((m = norm.match(/^INSERT(?: OR IGNORE| OR REPLACE)? INTO (\w+)\(([^)]+)\) VALUES\(([^)]+)\)/i))) {
      const cols = m[2].split(",").map((c) => c.trim());
      const row = { id: ++seq };
      cols.forEach((c, i) => { row[c] = args[i] ?? null; });
      tables[m[1]].push(row);
      return { meta: { last_row_id: row.id } };
    }
    if ((m = norm.match(/^UPDATE (\w+) SET (.+?) WHERE (\w+)=\?$/i))) {
      const [, table, setPart, whereCol] = m;
      const assigns = setPart.split(",").map((x) => x.trim());
      let ai = 0;
      for (const row of tables[table]) {
        if (row[whereCol] === args[args.length - 1]) {
          ai = 0;
          for (const a of assigns) {
            const inc = a.match(/^(\w+)=(\w+)\+1$/);
            if (inc) row[inc[1]] = (row[inc[1]] || 0) + 1;
            else if (a.includes("=?")) row[a.split("=")[0]] = args[ai++];
            else if (a.includes("=")) row[a.split("=")[0]] =
              a.split("=")[1].replace(/^'|'$/g, "");
          }
        }
      }
      return { meta: {} };
    }
    if ((m = norm.match(/^SELECT (.+?) FROM (\w+)(?: WHERE (.+?))?(?: ORDER BY .+)?$/i))) {
      let rows = tables[m[2]];
      const where = m[3];
      if (where) {
        const conds = where.split(" AND ").map((c) => c.trim());
        let ai = 0;
        for (const cond of conds) {
          const eq = cond.match(/^(\w+)=\?$/);
          const lit = cond.match(/^(\w+)='([^']+)'$/);
          if (eq) { const v = args[ai++]; rows = rows.filter((r) => r[eq[1]] === v); }
          else if (lit) rows = rows.filter((r) => r[lit[1]] === lit[2]);
        }
      }
      if (/COUNT\(\*\)/.test(m[1])) return [{ n: rows.length }];
      return rows.map((r) => ({ ...r }));
    }
    throw new Error("SQL giả lập chưa hỗ trợ: " + norm);
  };
  return {
    tables,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async all() { return { results: exec(sql, args) }; },
        async first() { const r = exec(sql, args); return Array.isArray(r) ? (r[0] ?? null) : r; },
        async run() { return exec(sql, args); },
      };
      return stmt;
    },
  };
}
const env = () => ({
  DB: fakeDb(), ADMIN_TOKEN: "test-admin", MESSENGER_VERIFY_TOKEN: "v123",
  OPERATION_MODE: "META_AI_FRONTLINE", DRY_RUN: "1",
});
const post = (path, body, headers = {}) => new Request("https://x.test" + path, {
  method: "POST", headers: { "Content-Type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

test("webhook xác minh + mặt tiền Meta không tự gửi", async () => {
  const e = env();
  const verify = await worker.fetch(new Request(
    "https://x.test/webhook/messenger?hub.mode=subscribe&hub.verify_token=v123&hub.challenge=abc"), e);
  assert.equal(await verify.text(), "abc");

  const r = await worker.fetch(post("/webhook/messenger", {
    entry: [{ messaging: [{ sender: { id: "555000111" },
      message: { text: "Em ở Lâm Đồng lấy 5 tấn" } }] }],
  }), e);
  const data = await r.json();
  assert.equal(data.results[0].mode, "META_AI_FRONTLINE");
  assert.deepEqual(data.results[0].sent_replies, []);
  assert.ok(data.results[0].suggested_replies.length);
  assert.equal(e.DB.tables.messages.filter((x) => x.direction === "out").length, 0);
  assert.equal(e.DB.tables.customers[0].province, "Lâm Đồng");
});

test("webhook echo cảnh báo + học, quản trị cần mã", async () => {
  const e = env();
  const bad = await (await worker.fetch(post("/webhook/messenger", {
    entry: [{ messaging: [{ sender: { id: "page1" }, recipient: { id: "555000222" },
      message: { text: "Dạ giá 2.100.000đ/tấn ạ", is_echo: true } }] }],
  }), e)).json();
  assert.ok(bad.results[0].violations.length);
  assert.equal(e.DB.tables.tasks.filter((t) => t.kind === "canh_bao").length, 1);

  const noAuth = await worker.fetch(new Request("https://x.test/api/dashboard"), e);
  assert.equal(noAuth.status, 401);
  const ok = await worker.fetch(new Request("https://x.test/api/dashboard",
    { headers: { "X-Admin-Token": "test-admin" } }), e);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).operation_mode, "META_AI_FRONTLINE");
});

test("webhook OWN_AI chế độ thử trả đúng giá", async () => {
  const e = env();
  e.OPERATION_MODE = "OWN_AI";
  const data = await (await worker.fetch(post("/webhook/messenger", {
    entry: [{ messaging: [{ sender: { id: "123456789" },
      message: { text: "Em ở Bình Phước lấy 2 tấn giá sao?" } }] }],
  }), e)).json();
  assert.match(data.results[0].sent_replies.join(" "), /4\.200\.000đ/);
});

test("trang chính sách bảo mật và xóa dữ liệu mở công khai", async () => {
  const e = env();
  const r = await worker.fetch(new Request("https://x.test/chinh-sach-bao-mat"), e);
  assert.equal(r.status, 200);
  const body = await r.text();
  assert.match(body, /Chính sách bảo mật/);
  assert.match(body, /Xóa dữ liệu của tôi/);
  const r2 = await worker.fetch(new Request("https://x.test/xoa-du-lieu"), e);
  assert.equal(r2.status, 200);
});
