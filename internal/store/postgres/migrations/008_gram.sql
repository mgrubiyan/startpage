-- Toncoin is GRAM now: Binance halted TONUSDT on 2026-11-19 and trades
-- GRAMUSDT, as Bybit does. A list that had both keeps the one that trades.
ALTER TABLE settings ALTER COLUMN crypto SET DEFAULT '{BTC,ETH,SOL,GRAM}';

UPDATE settings
SET crypto = CASE WHEN 'GRAM' = ANY (crypto) THEN array_remove(crypto, 'TON')
                  ELSE array_replace(crypto, 'TON', 'GRAM') END
WHERE 'TON' = ANY (crypto);
