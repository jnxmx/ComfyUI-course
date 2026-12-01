-- Второе напоминание об оплате в день дедлайна
ALTER TABLE orders ADD COLUMN reminder2_sent_at INTEGER;
