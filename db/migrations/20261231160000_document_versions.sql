-- The PDF of a draft can be replaced. The current one stays where it always
-- was, on the envelope's own row, and the ones before it are kept here.

create table if not exists public.envelope_document_versions (
  envelope_id text not null references public.envelopes(id) on delete cascade,
  version integer not null check (version > 0),
  pdf_key text not null,
  -- The dashboard's picture of its first page. The file may not exist.
  thumbnail_key text not null,
  filename text not null,
  size_bytes integer not null check (size_bytes > 0),
  page_count integer not null check (page_count > 0),
  sha256 text not null,
  replaced_at integer not null check (replaced_at > 0),
  primary key (envelope_id, version)
);

-- Each replacement is an event in the envelope's audit trail.

alter table public.audit_events
  drop constraint if exists audit_events_event_check;

alter table public.audit_events
  add constraint audit_events_event_check
    check (event in (
      'created',
      'sent',
      'viewed',
      'consented',
      'verified',
      'verification_failed',
      'signed',
      'declined',
      'reminded_manual',
      'email_sent',
      'completed',
      'voided',
      'deadline_changed',
      'expired',
      'reminded_auto',
      'reauthentication_failed',
      'copied',
      'signer_corrected',
      'approved',
      'rejected',
      'document_replaced'
    ));
