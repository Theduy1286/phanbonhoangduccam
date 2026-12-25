-- Bổ sung kho câu trả lời từ quy trình tư vấn đã chốt với giám đốc.
INSERT INTO knowledge(question,intent,template,conditions,status,price_version,created)
SELECT q,i,t,'{}','da_duyet',1,datetime('now') FROM (SELECT
 'giá phân gà hữu cơ bao nhiêu một tấn' q,'price' i,'Dạ anh chị ở tỉnh nào để em báo giá đúng tỉnh mình ạ? Giá đã gồm giao tận vườn, kiểm hàng rồi mới trả tiền ạ.' t UNION ALL
 SELECT 'mua ít nhất bao nhiêu tấn','min_tons','Dạ bên em giao từ 2 tấn ạ, dưới 2 tấn xe không ghép chuyến được. Anh chị lấy 2 tấn hoặc gom hàng xóm lấy chung giúp em nhé.' UNION ALL
 SELECT 'mua 1 tấn được không','min_tons','Dạ bên em giao từ 2 tấn ạ, 1 tấn xe không ghép chuyến được. Anh chị lấy 2 tấn hoặc gom hàng xóm lấy chung giúp em nhé.' UNION ALL
 SELECT 'bao lâu giao hàng mấy ngày có hàng','delivery_time','Dạ thường 3 đến 5 ngày xe giao tận vườn ạ, trước khi xe chạy bên em gọi trước một ngày. Anh chị ở tỉnh nào ạ?' UNION ALL
 SELECT 'có giảm giá bớt được không','discount','Dạ giá bên em đã gồm giao tận vườn và kiểm hàng rồi mới trả tiền ạ. Anh chị ở tỉnh nào, lấy bao nhiêu tấn để em báo đúng bậc giá cho mình ạ?' UNION ALL
 SELECT 'mua 5 tấn có tặng bao không','gift','Dạ lấy 5 tấn bên em tặng thêm 3 bao ạ. Anh chị ở tỉnh nào để em báo giá đúng tỉnh mình ạ?' UNION ALL
 SELECT 'nhà máy ở đâu cơ sở ở đâu','factory','Dạ cơ sở chính bên em ở Tây Ninh ạ, xe giao tận vườn cho anh chị. Anh chị ở tỉnh nào ạ?' UNION ALL
 SELECT 'số điện thoại liên hệ hotline','hotline','Dạ anh chị gọi hoặc nhắn Zalo 0766 100 502 giúp em ạ. Anh chị ở tỉnh nào để em báo giá đúng tỉnh mình ạ?' UNION ALL
 SELECT 'phân có đảm bảo không sợ phân giả','fake','Dạ hàng giao tới anh chị kiểm tra bao bì, tem nhãn và chất phân rồi mới trả tiền ạ. Bên em chỉ bán qua Page này và hotline 0766 100 502 thôi ạ.' UNION ALL
 SELECT 'liều bón cà phê sầu riêng bao nhiêu','dosage','Dạ liều bón tùy tuổi cây và tình trạng vườn ạ. Anh chị cho em biết cây gì, bao nhiêu cây để em tư vấn lượng lấy cho hợp ạ?' UNION ALL
 SELECT 'có giao tỉnh của tôi không','outside_area','Dạ anh chị ở tỉnh nào ạ? Bên em giao tận vườn ở các tỉnh miền Nam trong vùng giao, em kiểm tra giúp mình ngay ạ.' UNION ALL
 SELECT 'đặt hàng cần thông tin gì','order_info','Dạ anh chị cho em số điện thoại, số Zalo và địa chỉ vườn ạ. Em lên đơn rồi xe giao tận vườn, kiểm hàng xong mới trả tiền ạ.' UNION ALL
 SELECT 'có video xem phân không gửi ảnh','video','Dạ anh chị cho em số Zalo, em gửi video bột phân và video giao hàng thật qua Zalo cho mình xem ạ.' UNION ALL
 SELECT 'phân ủ hoai chưa có nóng cây không','quality','Dạ phân bên em đã ủ hoai, phiếu Quatest 3 ghi hữu cơ 55,3%, chì và cadimi không phát hiện ạ. Anh chị ở tỉnh nào ạ?' UNION ALL
 SELECT 'mua nhiều có giá tốt hơn không','price_tier','Dạ lấy số lượng nhiều giá theo bậc sẽ tốt hơn ạ. Anh chị ở tỉnh nào để em báo giá các bậc đúng tỉnh mình ạ?' UNION ALL
 SELECT 'chuyển khoản trước hay trả sau','cod','Dạ mình không cần chuyển khoản trước ạ, xe giao tận vườn, anh chị kiểm hàng rồi mới trả tiền ạ.' UNION ALL
 SELECT 'có bán lẻ vài bao không','min_tons','Dạ bên em chỉ giao từ 2 tấn, không bán lẻ vài bao ạ. Anh chị gom hàng xóm lấy chung 2 tấn giúp em nhé.' UNION ALL
 SELECT 'khi nào xe chạy gọi trước không','delivery_time','Dạ trước khi xe chạy bên em sẽ gọi trước một ngày ạ. Anh chị yên tâm nhé.' UNION ALL
 SELECT 'cảm ơn đã đặt hàng','thanks','Cảm ơn anh chị đã đặt hàng ạ. Khi nào xe chạy thì bên em sẽ gọi trước một ngày ạ. Lần sau nếu anh chị có mua hàng thì cứ nhắn tin qua Zalo cho em để chốt số lượng, sau đó thì em sắp xe nhé.' UNION ALL
 SELECT 'xác nhận lên đơn','confirm','Anh xác nhận em lên đơn anh nhé'
) WHERE NOT EXISTS (SELECT 1 FROM knowledge WHERE intent=i AND question=q);
