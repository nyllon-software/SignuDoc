-- How dates are written in emails, on the signing page and in date fields.
--
-- * app_settings.date_order: 'month_first' (the default, as before) writes
--   "December 29, 2026", 'day_first' writes "29 December 2026".
-- * app_settings.time_zone: the IANA time zone deadlines in emails are
--   written in. 'UTC' (the default, as before).

alter table public.app_settings
  add column if not exists date_order text not null default 'month_first'
    constraint app_settings_date_order_known
      check (date_order in ('month_first', 'day_first')),
  add column if not exists time_zone text not null default 'UTC';
