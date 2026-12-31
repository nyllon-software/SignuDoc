-- Embedded envelopes whose later signers are emailed.
--
-- signers.invited_by_email: on an envelope sent with delivery 'embedded'
-- and emailLaterSteps, true for every signer after the first step. The
-- first step signs inside the app; these signers get the ordinary
-- invitation by email when their turn comes, can be reminded, and get no
-- embedded link. False for every signer of any other envelope, where
-- envelopes.delivery alone says how signers get their links.

alter table public.signers
  add column if not exists invited_by_email boolean not null default false;
