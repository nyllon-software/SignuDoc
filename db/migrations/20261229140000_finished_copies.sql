-- Copies of finished documents for the organization's own records.
--
-- * app_settings.finished_copy_addresses: addresses that are emailed every
--   finished document and its certificate. None by default.
-- * app_settings.email_sender_when_finished: whether the person who sent a
--   document is also told when it is finished. True (the default, as
--   before). False counts only while there is an address in the list above.

alter table public.app_settings
  add column if not exists finished_copy_addresses text[] not null default '{}',
  add column if not exists email_sender_when_finished boolean not null default true;
