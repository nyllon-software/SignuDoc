-- A template can be shared with everyone who has an account, not only with
-- its owner's teams.
--
-- It is a wider audience for the same sharing: a template shared with
-- everyone has shared_with_teams set too, so whatever asks only whether a
-- template is shared (the hand-over of a closed account's templates, an
-- administrator deleting one) needs to know nothing of this.
--
-- An older version of the app runs on the migrated database. There, such a
-- template is shared with its owner's teams.

alter table public.templates
  add column if not exists shared_with_everyone boolean not null default false;
