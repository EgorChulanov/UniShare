-- Security pass: sessions remember the sign-in method that created them, chat
-- photo uploads are tracked for quotas and cleanup, and one content rule stops
-- matching inside ordinary words. Additive only: existing rows keep working.

-- Which identity a session was created through. Old sessions have nulls; they
-- are treated as "unknown" (revoked together with any unlinked sign-in method).
alter table sessions
    add column provider text,
    add column provider_user_id text;

create index sessions_identity_idx on sessions (provider, provider_user_id) where provider is not null;

-- Every chat photo stored by POST /api/chats/:id/images. A row without
-- attached_at is a file no message refers to yet; the server removes those
-- after an hour. Files uploaded before this migration have no row and are
-- never touched by the cleanup.
create table chat_uploads (
    storage_key text primary key check (storage_key ~ '^chats/[A-Za-z0-9/_.-]+$'),
    user_id uuid not null references users(uid) on delete cascade,
    chat_id uuid not null references chats(id) on delete cascade,
    bytes integer not null check (bytes > 0),
    created_at timestamptz not null default now(),
    attached_at timestamptz
);

create index chat_uploads_user_created_idx on chat_uploads (user_id, created_at desc);
create index chat_uploads_orphans_idx on chat_uploads (created_at) where attached_at is null;

-- "otp" used to match inside words (a game called "Footprints" was "credentials").
-- Only the seeded rule is rewritten; a rule an operator edited is left alone.
update content_rules
set pattern = '(password|passwd|парол(ь|я)|пароль|one[ -]?time code|\motp\M|recovery code|код восстановления|резервн(ый|ые) код)'
where pattern = '(password|passwd|парол(ь|я)|пароль|one[ -]?time code|otp|recovery code|код восстановления|резервн(ый|ые) код)'
  and not exists (
    select 1 from content_rules
    where pattern = '(password|passwd|парол(ь|я)|пароль|one[ -]?time code|\motp\M|recovery code|код восстановления|резервн(ый|ые) код)'
  );
