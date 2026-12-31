-- Text the sender typed into a text field in advance, and whether the signer
-- may change it.
--
-- `prefill` is the sender's text. It is not an answer: `value` stays empty
-- until the field's signer signs, as for every other field. A field that is
-- not locked starts with the prefill and the signer can change or clear it.
-- A locked field's value is its prefill, whatever the signing page sends.

alter table public.fields
  add column if not exists prefill text,
  add column if not exists locked boolean not null default false;

alter table public.fields
  drop constraint if exists fields_prefill_only_on_text;

alter table public.fields
  add constraint fields_prefill_only_on_text check (
    prefill is null
    or (
      type = 'text'
      and length(btrim(prefill)) > 0
      and length(prefill) <= 5000
    )
  );

alter table public.fields
  drop constraint if exists fields_locked_needs_prefill;

alter table public.fields
  add constraint fields_locked_needs_prefill check (
    not locked or prefill is not null
  );
