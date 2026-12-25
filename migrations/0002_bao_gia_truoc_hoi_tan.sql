-- Anh dặn 25/12/2026: báo giá cho khách xong mới hỏi lấy bao nhiêu tấn.
-- Câu kho VAT cũ hỏi số tấn trước khi báo giá -> sửa thành hỏi tỉnh để báo giá.
UPDATE knowledge SET template = 'Dạ bên em xuất được hóa đơn VAT ạ. Anh chị ở tỉnh nào để em báo giá đúng tỉnh mình ạ?'
WHERE intent = 'vat';
