# Trung tâm điều hành đơn hàng — bản Cloudflare Workers + D1

Bản triển khai thật của phần mềm trong thư mục cha (Python MVP giữ nguyên,
không bị sửa). Worker JavaScript thuần + D1, HTTPS công khai bền cho webhook
Messenger, không phụ thuộc máy Windows.

Kiến trúc giữ nguyên quyết định đã chốt:

- **`META_AI_FRONTLINE` (mặc định):** Meta Business Agent/AI Page là AI tư
  vấn mặt tiền trên Messenger. Worker nhận webhook tin khách + message
  echoes, lưu khách/hội thoại/tin nhắn, trích xuất tỉnh/tấn/SĐT/địa chỉ,
  kiểm tra khóa cứng, tạo đơn/việc Zalo/cảnh báo sai lệch, **không tự gửi
  trả lời thường**. ĐƠN CHỐT tạo việc "duyệt gửi".
- **`OWN_AI`:** kho câu trả lời/AI của phần mềm tự trả lời (câu thường dùng
  kho tự học, câu khó gọi `AI_API_URL` nếu đã cấu hình). Khi bật phải tắt
  AI Page ở luồng phần mềm phụ trách để tránh hai AI cùng nhắn.
- Kho câu trả lời học mẫu có biến từ câu Meta AI đúng quy tắc; câu sai lệch
  tạo việc cảnh báo, không học. Mẫu chứa giá cứng của phiên bản giá cũ tự
  hết hạn khi giám đốc lưu bảng giá mới.
- Zalo thường Hoàng Đức Cẩm giữ một phiên mở, không tắt; phần mềm chỉ xếp
  hàng đợi việc Zalo.
- Trang quản trị tiếng Việt cho điện thoại: Tổng quan, Hộp thư, Khách hàng,
  Đơn hàng, Cài đặt giá (phần 3), Kho câu trả lời, Việc Zalo, Nhật ký,
  xuất CSV khách/đơn, nhập CSV khách lọc trùng SĐT. Bảo vệ bằng
  `ADMIN_TOKEN` (đăng nhập `/login` lấy cookie, hoặc header
  `X-Admin-Token`). Webhook Messenger là đường công khai riêng, xác minh
  `MESSENGER_VERIFY_TOKEN` và chữ ký `X-Hub-Signature-256` khi có
  `META_APP_SECRET`.
- Cron mỗi 2 phút nhắc xác nhận đơn đúng 1 tin sau `reminder_minutes`
  (mặc định 2 phút); ở chế độ mặt tiền tạo việc duyệt gửi thay vì tự gửi.

## Kiểm thử

```sh
cd ~/workspace/trung-tam-dieu-hanh/cloudflare
npm test   # 11 kiểm thử: giá gần/xa, khóa cứng, chốt đơn, kho tự học,
           # webhook thử, mặt tiền Meta không tự gửi, echo cảnh báo/học
```

## Triển khai (cần đăng nhập Cloudflare của anh)

Chưa deploy trong giai đoạn dựng mã. Các lệnh chính xác, chạy trong thư mục
này sau khi đăng nhập Cloudflare:

```sh
npx wrangler login
npx wrangler d1 create hdc-dieu-hanh
# Lấy database_id in ra, điền vào wrangler.toml (dòng database_id)
npx wrangler d1 migrations apply hdc-dieu-hanh --remote

# Đặt khóa bí mật (nhập giá trị khi được hỏi, không ghi vào mã/chat)
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put MESSENGER_VERIFY_TOKEN
npx wrangler secret put META_APP_SECRET
npx wrangler secret put PAGE_ACCESS_TOKEN
# Tùy chọn cho câu khó ở chế độ OWN_AI:
npx wrangler secret put AI_API_URL
npx wrangler secret put AI_API_KEY
npx wrangler secret put AI_MODEL

npx wrangler deploy
```

Sau deploy, Worker có địa chỉ `https://hdc-dieu-hanh.<tài-khoản>.workers.dev`.
Gắn tên miền phụ đề xuất **`dieu-hanh.phanbonhoangduccam.click`**: bỏ dấu
`#` ở dòng `routes` cuối `wrangler.toml` rồi `npx wrangler deploy` lại
(Cloudflare tự tạo bản ghi DNS + chứng chỉ vì tên miền đã ở Cloudflare).

Chạy thử cục bộ trước khi deploy: `npx wrangler dev` (D1 cục bộ), đặt biến
trong `.dev.vars` theo `.dev.vars.example` (tệp này không đưa lên mạng).

## Nối Messenger thật (cần anh cấp quyền Page)

1. Deploy xong, kiểm tra `https://dieu-hanh.phanbonhoangduccam.click/health`
   trả `{"ok":true}` và đăng nhập được `/login` bằng `ADMIN_TOKEN`.
2. Tạo ứng dụng tại Meta for Developers, thêm sản phẩm Messenger.
3. Nối ứng dụng với Page miền Nam "Phân Gà Tây Nguyên - Công Nghệ Đức"
   (`PAGE_ID=108100709064115` đã để trong `wrangler.toml`), cấp quyền
   `pages_messaging`; đăng ký webhook sự kiện tin nhắn và message echoes
   (echoes có thể cần Meta xét duyệt ứng dụng).
4. Đặt webhook `https://dieu-hanh.phanbonhoangduccam.click/webhook/messenger`,
   mã xác minh trùng secret `MESSENGER_VERIFY_TOKEN`.
5. Lấy mã truy cập Page đặt vào secret `PAGE_ACCESS_TOKEN`, khóa bí mật
   ứng dụng vào `META_APP_SECRET`. Không gửi khóa qua chat.
6. Giữ `OPERATION_MODE=META_AI_FRONTLINE` và `DRY_RUN=1` chạy song song với
   AI Page, đối chiếu hộp thư/cảnh báo/đơn tạo ra. Chỉ khi chuyển `OWN_AI`
   mới đặt `DRY_RUN=0` và tắt AI Page ở luồng thử.

## Biến môi trường / secrets

| Tên | Loại | Ý nghĩa |
|---|---|---|
| `ADMIN_TOKEN` | secret | Mã đăng nhập trang quản trị |
| `MESSENGER_VERIFY_TOKEN` | secret | Mã xác minh webhook Meta |
| `META_APP_SECRET` | secret | Kiểm chữ ký webhook |
| `PAGE_ACCESS_TOKEN` | secret | Gửi tin qua Send API (OWN_AI) |
| `PAGE_ID` | vars | Page miền Nam 108100709064115 |
| `OPERATION_MODE` | vars | `META_AI_FRONTLINE` (mặc định) / `OWN_AI` |
| `DRY_RUN` | vars | `1` = không gửi tin thật |
| `AI_API_URL`/`AI_API_KEY`/`AI_MODEL` | secret, tùy chọn | API AI câu khó, chuẩn chat/completions |

## Cấu trúc

- `src/logic.js` — logic thuần port từ `core.py` + `engine.py`: giá,
  khóa cứng, kho tự học, kiểm tra câu Meta AI. Kiểm thử bằng Node.
- `src/worker.js` — Worker: giao diện quản trị, API, webhook, cron nhắc.
- `migrations/0001_init.sql` — bảng D1 + cài đặt giá mặc định + kho hạt giống.
- `test/logic.test.mjs` — 11 kiểm thử, gồm webhook với D1 giả lập.
- `wrangler.toml` — cấu hình Worker/D1/cron/tên miền phụ.

## Còn chờ

Đăng nhập Cloudflare để tạo D1 + deploy + gắn tên miền phụ; tạo ứng dụng
Meta và anh cấp quyền Page để lấy `PAGE_ACCESS_TOKEN`; nhập dữ liệu khách
cũ từ Sheet (CSV) sau khi hệ thống chạy thật.
