-- Посещение оплачено тренеру вне абонемента: не считается неоплаченным
-- (долгом) и не блокирует запись ученика.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS paid_outside_subscription boolean NOT NULL DEFAULT false;
