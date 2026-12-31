-- Invite program ("Зови своих"): invite codes, one referral per invited platform
-- account, non-monetary rewards (feed boost, card badge, locked avatar presets).
-- Additive only: the previous server image keeps working after a rollback.

alter table users
    -- Personal invite code (deep link r_<code>), created on first use. No i, l, o, 0, 1.
    add column if not exists invite_code text unique check (invite_code is null or invite_code ~ '^[a-hjkmnp-z2-9]{8}$'),
    -- Confirmed referrals; copied here so every card can show the tier without a join.
    add column if not exists invites_confirmed integer not null default 0 check (invites_confirmed >= 0),
    -- The card gets a small ranking bonus in other people's feeds until this moment.
    add column if not exists boost_until timestamptz,
    add column if not exists show_invite_badge boolean not null default true,
    -- Set by an admin: referrals of this inviter stay pending and give nothing.
    add column if not exists referrals_frozen boolean not null default false;

create index if not exists users_boost_idx on users (boost_until) where boost_until is not null;

create table if not exists referrals (
    id uuid primary key default gen_random_uuid(),
    inviter_id uuid not null references users(uid) on delete cascade,
    -- Null after the invited account is deleted; the row (and invitee_key) stays.
    invitee_id uuid unique references users(uid) on delete set null,
    -- Keyed hash of "<provider>:<provider_user_id>" of the invited account: one platform
    -- account is counted once, ever, even after it is deleted and registered again.
    invitee_key text not null unique check (char_length(invitee_key) = 64),
    provider text not null check (provider in ('telegram', 'vk', 'dev')),
    -- Client the invited person signed up in.
    client text not null check (client in ('telegram', 'vk', 'web')),
    status text not null default 'pending' check (status in ('pending', 'confirmed', 'expired', 'rejected', 'revoked')),
    reason text check (reason is null or reason in ('timeout', 'merged', 'deleted', 'invitee_banned', 'admin')),
    created_at timestamptz not null default now(),
    confirmed_at timestamptz,
    closed_at timestamptz,
    check (invitee_id is null or invitee_id <> inviter_id),
    check (status <> 'confirmed' or confirmed_at is not null)
);

create index if not exists referrals_inviter_idx on referrals (inviter_id, status, created_at desc);
create index if not exists referrals_confirmed_idx on referrals (inviter_id, confirmed_at desc) where status = 'confirmed';
create index if not exists referrals_pending_idx on referrals (created_at) where status = 'pending';

-- Platform accounts whose UniShare account was deleted: registering again is not
-- a "new friend". Only a keyed hash is kept, for 180 days (housekeeping purges it).
create table if not exists account_tombstones (
    identity_key text primary key check (char_length(identity_key) = 64),
    deleted_at timestamptz not null default now()
);

create index if not exists account_tombstones_deleted_idx on account_tombstones (deleted_at);
