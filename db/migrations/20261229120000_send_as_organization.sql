-- Who signers are told a document is from.
--
-- * app_settings.send_as_organization: false (the default, as before) names
--   the person who sent it. True names the organization instead, in emails
--   to signers, on the signing page and in the electronic records
--   disclosure. The audit trail names the person either way.

alter table public.app_settings
  add column if not exists send_as_organization boolean not null default false;
