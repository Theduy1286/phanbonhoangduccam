-- Chống trùng khi quét hộp thư Page bằng mã truy cập Page (webhook quyền
-- tiêu chuẩn không gửi tin khách thật về, nên phần mềm tự quét định kỳ).
ALTER TABLE messages ADD COLUMN external_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_external
  ON messages(external_id) WHERE external_id IS NOT NULL;
