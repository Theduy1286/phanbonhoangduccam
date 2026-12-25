// Logic thuần của trung tâm điều hành đơn hàng Hoàng Đức Cẩm.
// Port 1-1 từ core.py + engine.py (bản Python MVP), không phụ thuộc D1/Worker
// để kiểm thử được bằng Node test.

export const DEFAULT_SETTINGS = {
  product: "Phân gà hữu cơ",
  bag_kg: 30,
  min_tons: 2,
  hotline: "0766 100 502",
  seller: "Hoàng Đức Cẩm",
  reminder_minutes: 2,
  // META_AI_FRONTLINE: Meta Business Agent/AI Page trả lời mặt tiền,
  // phần mềm nghe + kiểm tra + tạo việc, không tự gửi trả lời thường.
  // OWN_AI: AI/kho câu trả lời của phần mềm tự trả lời.
  operation_mode: "META_AI_FRONTLINE",
  price_version: 1,
  near_provinces: ["Đắk Nông", "Bình Dương", "Bình Phước", "Đồng Nai",
    "Bà Rịa–Vũng Tàu", "Lâm Đồng", "Bình Thuận"],
  far_provinces: ["Đắk Lắk", "Gia Lai", "Kon Tum", "Tây Ninh",
    "Long An", "Tiền Giang"],
  // bậc giá: [từ tấn, dưới tấn (null = không giới hạn), giá/tấn]
  near_tiers: [[2, 5, 2100000], [5, null, 2000000]],
  far_tiers: [[2, 5, 2300000], [5, 10, 2200000], [10, 15.0001, 2100000],
    [15.0001, null, 2000000]],
  bonus_rule: { min_tons: 5, bonus_bags: 3, only_when_hesitant: true },
};

export const OUTSIDE_PROVINCES = ["Khánh Hòa", "Ninh Thuận", "Đồng Tháp",
  "Vĩnh Long", "Cần Thơ", "An Giang", "Kiên Giang", "Sóc Trăng", "Cà Mau",
  "Hậu Giang", "Bến Tre", "Trà Vinh", "Quảng Ngãi", "Bình Định", "Phú Yên",
  "Đà Nẵng", "Huế", "Quảng Trị", "Bạc Liêu", "TP.HCM", "Sài Gòn"];

export const SEED_KNOWLEDGE = [
  ["có xuất hóa đơn VAT không", "vat",
   "Dạ bên em xuất được hóa đơn VAT ạ. Anh chị ở tỉnh nào để em báo giá đúng tỉnh mình ạ?"],
  ["thanh toán như thế nào có cọc không", "cod",
   "Dạ mình kiểm hàng rồi mới trả tiền khi xe giao tận vườn ạ, không cần cọc trước. Anh chị ở tỉnh nào ạ?"],
  ["một bao bao nhiêu kg", "bag",
   "Dạ phân đóng bao 30kg ạ. Bên em giao từ 2 tấn, tương đương 67 bao. Anh chị ở tỉnh nào ạ?"],
  ["phân hữu cơ bao nhiêu phần trăm có giấy kiểm nghiệm không", "quality",
   "Dạ phiếu Quatest 3 ghi hữu cơ 55,3%, chì và cadimi không phát hiện ạ. Anh chị ở tỉnh nào để em báo giá đúng tỉnh mình ạ?"],
  ["có giao tận vườn không", "delivery",
   "Dạ bên em giao tận vườn, giá đã gồm phí giao ạ. Anh chị ở tỉnh nào ạ?"],
];

export const LOW_RISK_INTENTS = new Set(
  ["vat", "cod", "bag", "quality", "delivery", "dosage"]);

const CONFIRM_WORDS = ["xac nhan", "dong y", "chot", "ok", "dung roi",
  "len don", "da dung", "vang", "duoc a", "lay a"];
const DISCOUNT_WORDS = ["bot gia", "giam gia", "re hon", "mac ca", "bot cho",
  "gia tot hon", "khuyen mai"];
const COMPLAINT_WORDS = ["khieu nai", "phan nan", "lua dao", "phan gia",
  "am uot", "bao thieu", "chua giao", "doi tra", "huy don"];

export function stripAccents(s) {
  return (s || "").replace(/đ/g, "d").replace(/Đ/g, "D")
    .normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

export function fmtMoney(n) {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ".") + "đ";
}

export function fmtTons(n) {
  return Number.isInteger(n) ? String(n) : String(n).replace(/0+$/, "").replace(/\.$/, "");
}

export function provinceGroup(province, s = DEFAULT_SETTINGS) {
  if (s.near_provinces.includes(province)) return "near";
  if (s.far_provinces.includes(province)) return "far";
  return null;
}

export function quote(province, tons, s = DEFAULT_SETTINGS) {
  const group = provinceGroup(province, s);
  if (!group || tons == null || tons < s.min_tons) return null;
  const tiers = group === "near" ? s.near_tiers : s.far_tiers;
  for (const [lo, hi, price] of tiers) {
    if (tons >= lo && (hi === null || tons < hi)) {
      return {
        province, group, tons, unit_price: price,
        total: Math.round(tons * price),
        bags: Math.ceil((tons * 1000) / s.bag_kg),
        price_version: s.price_version,
      };
    }
  }
  return null;
}

export function tierQuoteText(province, s = DEFAULT_SETTINGS) {
  const tiers = provinceGroup(province, s) === "near" ? s.near_tiers : s.far_tiers;
  return tiers.map(([lo, hi, price]) => {
    let label;
    if (hi === null) label = Number.isInteger(lo)
      ? `từ ${fmtTons(lo)} tấn trở lên` : `trên ${Math.floor(lo)} tấn`;
    else if (Number.isInteger(hi)) label = `${fmtTons(lo)} đến dưới ${fmtTons(hi)} tấn`;
    else label = `${fmtTons(lo)} đến ${Math.floor(hi)} tấn`;
    return `${label}: ${fmtMoney(price)}/tấn`;
  }).join("; ");
}

export function detectProvince(text, s = DEFAULT_SETTINGS) {
  const t = stripAccents(text);
  for (const p of [...s.near_provinces, ...s.far_provinces]) {
    if (t.includes(stripAccents(p))) return { province: p, inArea: true };
  }
  for (const p of OUTSIDE_PROVINCES) {
    if (t.includes(stripAccents(p))) return { province: p, inArea: false };
  }
  return { province: null, inArea: null };
}

export function detectTons(text) {
  const t = stripAccents(text);
  let m = t.match(/(\d+(?:[.,]\d+)?)\s*(?:tan|t)\b/);
  if (m) return parseFloat(m[1].replace(",", "."));
  m = t.match(/(\d+)\s*bao/);
  if (m) return Math.round((parseInt(m[1], 10) * 30) / 1000 * 1000) / 1000;
  return null;
}

export function detectPhone(text) {
  const m = (text || "").replace(/[\s.\-]/g, "").match(/(0\d{9})\b/);
  return m ? m[1] : null;
}

export function tokens(s) {
  return new Set(stripAccents(s).match(/[a-z0-9]+/g) || []);
}

// ----- kho câu trả lời tự học -----
export function knowledgeLookup(rows, text, ctx, s = DEFAULT_SETTINGS) {
  const qt = tokens(text);
  if (qt.size < 3) return null;
  let best = null, bestScore = 0;
  for (const k of rows) {
    if (k.status !== "da_duyet") continue;
    const kt = tokens(k.question);
    if (!kt.size) continue;
    const score = [...qt].filter((x) => kt.has(x)).length / kt.size;
    if (score > bestScore) { best = k; bestScore = score; }
  }
  if (!best || bestScore < 0.6) return null;
  // Mẫu chứa giá cứng của phiên bản giá cũ -> không tái sử dụng
  if (best.price_version !== s.price_version &&
      /\d{1,3}(?:\.\d{3})+đ/.test(best.template)) return null;
  let reply = best.template;
  for (const [key, val] of Object.entries(ctx)) {
    reply = reply.replaceAll("{" + key + "}", String(val));
  }
  if (reply.includes("{")) return null; // thiếu biến -> không gửi mẫu dở
  return { reply, knowledgeId: best.id };
}

export function knowledgeLearnDecision(rows, question, intent, template, s = DEFAULT_SETTINGS) {
  const qTokens = tokens(question);
  for (const k of rows) {
    const kt = tokens(k.question);
    if (kt.size === qTokens.size && [...kt].every((x) => qTokens.has(x))) {
      return { existingId: k.id };
    }
  }
  return {
    insert: {
      question, intent, template, conditions: "{}",
      status: LOW_RISK_INTENTS.has(intent) ? "da_duyet" : "cho_duyet",
      price_version: s.price_version,
    },
  };
}

// ----- kiểm tra câu Meta AI đã gửi + học vào kho -----
export function validatePageMessage(cust, conv, text, s = DEFAULT_SETTINGS) {
  const t = stripAccents(text);
  const violations = [];
  const prices = [...text.matchAll(/(\d{1,3}(?:\.\d{3})+)\s*đ/g)]
    .map((m) => parseInt(m[1].replace(/\./g, ""), 10));
  const province = cust?.province;
  const tons = conv?.tons;
  if (prices.length && !province) {
    violations.push("báo giá khi chưa biết tỉnh khách");
  }
  if (province && tons) {
    const q = quote(province, tons, s);
    if (q && prices.length && !prices.includes(q.unit_price) &&
        !prices.includes(q.total)) {
      violations.push(
        `giá đã báo ${prices} lệch bảng giá ${q.unit_price}/tấn, tổng ${q.total}`);
    }
  }
  if (["bot cho", "giam con", "tang them", "mien phi giao"]
      .some((w) => t.includes(w))) {
    violations.push("có dấu hiệu hứa giảm giá/tặng thêm ngoài quy tắc");
  }
  if (tons && tons < s.min_tons &&
      ["van giao", "giao tan vuon duoc", "nhan don"].some((w) => t.includes(w))) {
    violations.push("hứa giao đơn dưới mức tối thiểu");
  }
  if (["chuyen khoan", "so tai khoan", "stk"].some((w) => t.includes(w))) {
    violations.push("gửi thông tin chuyển khoản");
  }
  return violations;
}

export function learnFromMetaDecision(rows, cust, conv, text, s = DEFAULT_SETTINGS) {
  const violations = validatePageMessage(cust, conv, text, s);
  if (violations.length) return { violations, learn: null };
  const t = stripAccents(text);
  let intent = null;
  for (const [key, words] of [["vat", ["vat", "hoa don"]],
      ["cod", ["kiem hang", "tra tien", "coc"]],
      ["bag", ["bao 30", "30kg"]],
      ["quality", ["quatest", "huu co 55"]],
      ["delivery", ["giao tan vuon"]],
      ["min_tons", ["tu 2 tan", "duoi 2 tan", "khong ghep"]],
      ["delivery_time", ["3 den 5 ngay", "goi truoc mot ngay", "xe chay"]],
      ["gift", ["tang them 3 bao", "tang 3 bao"]],
      ["factory", ["tay ninh", "co so chinh"]],
      ["hotline", ["0766 100 502"]],
      ["fake", ["phan gia", "tem nhan"]],
      ["dosage", ["lieu bon", "tuoi cay"]],
      ["order_info", ["dia chi vuon", "so zalo"]],
      ["price", ["bao gia", "gia giao tan"]],
      ["greeting", ["chi ban phan ga huu co", "o tinh nao"]]]) {
    if (words.some((w) => t.includes(w))) { intent = key; break; }
  }
  if (!intent) return { violations, learn: null };
  const template = text
    .replace(/\d{1,3}(?:\.\d{3})+đ/g, "{tong}")
    .replace(/\d+(?:[.,]\d+)?\s*tấn/g, "{tan} tấn");
  return {
    violations,
    learn: knowledgeLearnDecision(rows, `câu hỏi về ${intent}`, intent, template, s),
  };
}

// ----- luồng quyết định trả lời -----
// state: { customer:{fb_name,phone,province,address}, conv:{stage,tons},
//          knowledge:[rows] }
// Trả về { replies, stage, customerPatch, tons, tasks, order, knowledgeUsedId,
//          summarySent } — Worker áp các hiệu ứng này vào D1.
export function decide(state, text, s = DEFAULT_SETTINGS) {
  const cust = { ...state.customer };
  const conv = { ...state.conv };
  const patch = {};
  const tasks = [];
  const t = stripAccents(text);

  const { province: foundProvince, inArea } = detectProvince(text, s);
  const foundTons = detectTons(text);
  const phone = detectPhone(text);
  if (foundProvince && inArea) { patch.province = foundProvince; cust.province = foundProvince; }
  if (phone) { patch.phone = phone; cust.phone = phone; }
  if (foundTons) conv.tons = foundTons;
  const m = text.match(/(?:địa chỉ|dia chi|giao về|giao ve)[:\s]+(.+)/i);
  if (m) { patch.address = m[1].trim(); cust.address = patch.address; }

  const province = cust.province || null;
  const tons = conv.tons ?? null;
  const q = province && tons ? quote(province, tons, s) : null;
  const ctx = {
    tinh: province || "", tan: tons ?? "",
    don_gia: q ? fmtMoney(q.unit_price) : "",
    tong: q ? fmtMoney(q.total) : "", bao: q ? q.bags : "",
  };
  const out = (replies, stage, extra = {}) => ({
    replies, stage, customerPatch: patch, tons, tasks,
    order: null, knowledgeUsedId: null, summarySent: false, ...extra,
  });
  const escalate = (kind, title, holding) => {
    tasks.push({ kind, title, payload: "" });
    return out([holding], "cho_giam_doc");
  };

  // Khách xác nhận tóm tắt -> chốt đơn
  if (conv.stage === "cho_xac_nhan" && CONFIRM_WORDS.some((w) => t.includes(w))) {
    if (!q) return out(["Dạ em kiểm tra lại đơn rồi báo anh chị ngay ạ."], conv.stage);
    const donChot =
      `ĐƠN CHỐT\n${cust.fb_name || ""}\n${cust.phone || ""}\n` +
      `${cust.address || ""}, ${q.province}\n` +
      `${fmtTons(q.tons)} tấn phân gà hữu cơ x ${fmtMoney(q.unit_price)}` +
      ` = ${fmtMoney(q.total)}, giao ${q.bags} bao tận vườn, ` +
      `kiểm hàng rồi trả tiền.\nNgười bán: ${s.seller} - ${s.hotline}`;
    tasks.push(
      { kind: "gui_video", title: "Gửi video bột phân gà cho khách", payload: "" },
      { kind: "ghi_sheet", title: "Ghi Sheet khách hàng (kiểm trùng SĐT)", payload: donChot },
      { kind: "zalo_nhom", title: "Gửi ĐƠN CHỐT vào nhóm Zalo Đơn hàng", payload: donChot },
      { kind: "zalo_ket_ban",
        title: "Kết bạn Zalo theo SĐT, chờ chấp nhận rồi cảm ơn + đổi tên gợi nhớ",
        payload: cust.phone || "" });
    return out([donChot,
      `Chỉ mình em bán hàng cho anh chị thôi nhé. Ai gọi hỏi mua phân thì bảo ` +
      `hỏi anh Cẩm trước — tránh phân giả ạ. Gọi lại em: ${s.hotline}!`],
      "da_chot", { order: { ...q, promises: "" } });
  }
  if (COMPLAINT_WORDS.some((w) => t.includes(w))) {
    return escalate("khieu_nai", `Khách khiếu nại: ${cust.fb_name || ""}`,
      "Dạ em xin lỗi anh chị, em kiểm tra lại ngay và báo lại mình ạ.");
  }
  if (DISCOUNT_WORDS.some((w) => t.includes(w))) {
    return escalate("duyet_gia",
      `Khách xin giảm giá: ${cust.fb_name || ""} ${province || ""} ${tons ?? ""} tấn`,
      "Dạ giá này bên em đã gồm giao tận vườn ạ. Em xin ý kiến anh Cẩm rồi báo lại mình ngay ạ.");
  }
  if (inArea === false) {
    return escalate("ngoai_vung", `Khách ngoài vùng giao: ${foundProvince}`,
      "Dạ khu vực của mình em cần kiểm tra lại lịch xe ạ, em báo lại anh chị ngay ạ.");
  }
  // Câu hỏi thường: kho tự học trước, khỏi gọi API
  const faq = knowledgeLookup(state.knowledge || [], text, ctx, s);
  if (faq && !(province && tons)) {
    return out([faq.reply], conv.stage || "moi", { knowledgeUsedId: faq.knowledgeId });
  }
  // Khóa cứng: chưa biết tỉnh -> chỉ hỏi tỉnh, không báo giá
  if (!province) {
    return out(["Dạ em chào anh chị, bên em bán phân gà hữu cơ ạ.",
      "Bên em giao tận vườn từ 2 tấn, anh chị ở tỉnh nào ạ?"], "cho_tinh");
  }
  if (tons == null) {
    // Khóa cứng thứ tự (anh dặn 25/12): báo giá các bậc của đúng tỉnh
    // trước, xong mới hỏi khách lấy bao nhiêu tấn.
    return out([`Dạ ${province} giá phân gà hữu cơ: ${tierQuoteText(province, s)}, ` +
      "đã gồm giao tận vườn, kiểm hàng rồi trả tiền ạ. " +
      "Anh chị lấy bao nhiêu tấn ạ?"], "cho_so_tan");
  }
  if (tons < s.min_tons) {
    return out(["Dạ đơn dưới 2 tấn ít quá, bên em không ghép xe được ạ.",
      "Anh xem lấy 2 tấn được không, hoặc hỏi anh em hàng xóm quanh đấy " +
      "có ai lấy chung không, em sắp xe chở một thể cho mình ạ."],
      "duoi_muc_toi_thieu");
  }
  const missing = [];
  if (!cust.phone) missing.push("số điện thoại có Zalo");
  if (!cust.address) missing.push("địa chỉ vườn");
  if (missing.length) {
    return out([
      `Dạ ${province} lấy ${fmtTons(tons)} tấn giá ${fmtMoney(q.unit_price)}/tấn, ` +
      `tổng ${fmtMoney(q.total)} giao ${q.bags} bao tận vườn, ` +
      "kiểm hàng rồi mới trả tiền ạ.",
      `Anh chị cho em xin ${missing.join(" và ")} để em lên đơn ạ?`],
      "cho_thong_tin");
  }
  // Đủ thông tin -> tóm tắt chờ xác nhận (không xin họ tên đầy đủ)
  const name = cust.fb_name || "anh chị";
  return out([
    `Dạ em tóm tắt đơn: ${name} - ${cust.phone} - ${cust.address}, ${province}: ` +
    `${fmtTons(tons)} tấn phân gà hữu cơ, ${fmtMoney(q.unit_price)}/tấn, ` +
    `tổng ${fmtMoney(q.total)} giao ${q.bags} bao tận vườn, ` +
    "kiểm hàng rồi trả tiền ạ.",
    "Anh chị xác nhận em lên đơn nhé?"],
    "cho_xac_nhan", { summarySent: true });
}
