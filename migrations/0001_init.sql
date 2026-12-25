-- Trung tâm điều hành đơn hàng Hoàng Đức Cẩm — D1 schema
-- Port từ core.py (SQLite) sang Cloudflare D1.
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS customers(
  id INTEGER PRIMARY KEY, fb_name TEXT, phone TEXT, zalo_phone TEXT,
  province TEXT, address TEXT, crop TEXT, source TEXT, psid TEXT UNIQUE,
  stage TEXT DEFAULT 'moi', notes TEXT, created TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS conversations(
  id INTEGER PRIMARY KEY, customer_id INTEGER, channel TEXT,
  external_id TEXT UNIQUE, stage TEXT DEFAULT 'moi',
  summary_sent_at TEXT, reminder_sent INTEGER DEFAULT 0,
  tons REAL, created TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY, conversation_id INTEGER, direction TEXT,
  body TEXT, source TEXT, created TEXT);
CREATE TABLE IF NOT EXISTS orders(
  id INTEGER PRIMARY KEY, customer_id INTEGER, conversation_id INTEGER,
  province TEXT, tons REAL, unit_price INTEGER, total INTEGER,
  bags INTEGER, bonus_bags INTEGER DEFAULT 0, promises TEXT,
  status TEXT DEFAULT 'da_chot', price_version INTEGER, created TEXT);
CREATE TABLE IF NOT EXISTS tasks(
  id INTEGER PRIMARY KEY, order_id INTEGER, customer_id INTEGER,
  kind TEXT, title TEXT, payload TEXT, status TEXT DEFAULT 'cho',
  due_at TEXT, created TEXT, done_at TEXT);
CREATE TABLE IF NOT EXISTS knowledge(
  id INTEGER PRIMARY KEY, question TEXT, intent TEXT, template TEXT,
  conditions TEXT, status TEXT DEFAULT 'cho_duyet',
  price_version INTEGER, uses INTEGER DEFAULT 0,
  successes INTEGER DEFAULT 0, created TEXT);
CREATE TABLE IF NOT EXISTS audit(
  id INTEGER PRIMARY KEY, actor TEXT, action TEXT, detail TEXT, created TEXT);
CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, kind);
CREATE INDEX IF NOT EXISTS idx_conv_stage ON conversations(stage);

-- Cài đặt mặc định (phần 3): giá chốt 25/12/2026, META_AI_FRONTLINE.
INSERT OR IGNORE INTO settings(key, value) VALUES('main',
'{"product":"Phân gà hữu cơ","bag_kg":30,"min_tons":2,"hotline":"0766 100 502","seller":"Hoàng Đức Cẩm","reminder_minutes":2,"operation_mode":"META_AI_FRONTLINE","price_version":1,"near_provinces":["Đắk Nông","Bình Dương","Bình Phước","Đồng Nai","Bà Rịa–Vũng Tàu","Lâm Đồng","Bình Thuận"],"far_provinces":["Đắk Lắk","Gia Lai","Kon Tum","Tây Ninh","Long An","Tiền Giang"],"near_tiers":[[2,5,2100000],[5,null,2000000]],"far_tiers":[[2,5,2300000],[5,10,2200000],[10,15.0001,2100000],[15.0001,null,2000000]],"bonus_rule":{"min_tons":5,"bonus_bags":3,"only_when_hesitant":true}}');

-- Kho câu trả lời hạt giống (đã duyệt, phiên bản giá 1).
INSERT INTO knowledge(question,intent,template,conditions,status,price_version,created)
SELECT 'có xuất hóa đơn VAT không','vat','Dạ bên em xuất được hóa đơn VAT ạ. Anh chị lấy bao nhiêu tấn để em tính tổng cho mình ạ?','{}','da_duyet',1,datetime('now')
WHERE NOT EXISTS (SELECT 1 FROM knowledge WHERE intent='vat');
INSERT INTO knowledge(question,intent,template,conditions,status,price_version,created)
SELECT 'thanh toán như thế nào có cọc không','cod','Dạ mình kiểm hàng rồi mới trả tiền khi xe giao tận vườn ạ, không cần cọc trước. Anh chị ở tỉnh nào ạ?','{}','da_duyet',1,datetime('now')
WHERE NOT EXISTS (SELECT 1 FROM knowledge WHERE intent='cod');
INSERT INTO knowledge(question,intent,template,conditions,status,price_version,created)
SELECT 'một bao bao nhiêu kg','bag','Dạ phân đóng bao 30kg ạ. Bên em giao từ 2 tấn, tương đương 67 bao. Anh chị ở tỉnh nào ạ?','{}','da_duyet',1,datetime('now')
WHERE NOT EXISTS (SELECT 1 FROM knowledge WHERE intent='bag');
INSERT INTO knowledge(question,intent,template,conditions,status,price_version,created)
SELECT 'phân hữu cơ bao nhiêu phần trăm có giấy kiểm nghiệm không','quality','Dạ phiếu Quatest 3 ghi hữu cơ 55,3%, chì và cadimi không phát hiện ạ. Anh chị ở tỉnh nào để em báo giá đúng tỉnh mình ạ?','{}','da_duyet',1,datetime('now')
WHERE NOT EXISTS (SELECT 1 FROM knowledge WHERE intent='quality');
INSERT INTO knowledge(question,intent,template,conditions,status,price_version,created)
SELECT 'có giao tận vườn không','delivery','Dạ bên em giao tận vườn, giá đã gồm phí giao ạ. Anh chị ở tỉnh nào ạ?','{}','da_duyet',1,datetime('now')
WHERE NOT EXISTS (SELECT 1 FROM knowledge WHERE intent='delivery');
