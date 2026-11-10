-- Per-platform libraries: every platform keeps its own account handle next to
-- its own game list (users.platform_games, which already is per platform).
-- Additive: existing profiles, the feed and the game search keep working.

-- The handle a player shows to matches so they can add each other: PSN ID,
-- Xbox gamertag, Nintendo friend code, Epic name, Steam profile. Kept apart
-- from user_identities on purpose: a handle is typed by its owner and is never
-- a way to sign in. `verified` is set only when the platform confirmed it.
create table if not exists platform_accounts (
    user_id uuid not null references users(uid) on delete cascade,
    platform text not null check (platform in ('Steam', 'Epic Games', 'Nintendo', 'PlayStation', 'Xbox')),
    handle text not null check (char_length(handle) between 1 and 64),
    external_id text check (external_id is null or char_length(external_id) <= 64),
    verified boolean not null default false,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (user_id, platform)
);

create index if not exists platform_accounts_handle_idx on platform_accounts (platform, lower(handle));

-- Who removed a chat and so took their handles back from the other person.
-- Unlike hidden_for, the partner's next message does not clear it: only the
-- owner's own message in that chat or a new match does.
alter table chats add column if not exists handles_hidden_for uuid[] not null default '{}';

-- Older profiles (imported, or saved by early clients) can hold games in
-- users.games that are in no platform list. Per-platform editing shows only the
-- lists, and saving them rebuilds users.games, so those games would silently
-- disappear. They move to the profile's first platform (PC when it has none),
-- up to the limit of 30 per platform. Running this again changes nothing.
with canonical(platform, position) as (
    values ('Steam', 1), ('Epic Games', 2), ('Nintendo', 3), ('PlayStation', 4), ('Xbox', 5), ('PC', 6), ('Mobile', 7)
),
orphans as (
    select
        u.uid,
        coalesce(
            (select c.platform from canonical c where c.platform = any(u.platforms) order by c.position limit 1),
            'PC'
        ) as target,
        array(
            select g.name
            from unnest(u.games) with ordinality as g(name, position)
            where not exists (
                select 1
                from jsonb_each(u.platform_games) as lists(platform, names)
                cross join lateral jsonb_array_elements_text(
                    case when jsonb_typeof(lists.names) = 'array' then lists.names else '[]'::jsonb end
                ) as listed(name)
                where lower(listed.name) = lower(g.name)
            )
            order by g.position
        ) as names
    from users u
    where cardinality(u.games) > 0
),
placed as (
    select
        o.uid,
        o.target,
        (
            select coalesce(jsonb_agg(merged.name order by merged.position), '[]'::jsonb)
            from (
                select listed.name, listed.position
                from jsonb_array_elements_text(
                    case when jsonb_typeof(u.platform_games -> o.target) = 'array' then u.platform_games -> o.target else '[]'::jsonb end
                ) with ordinality as listed(name, position)
                union all
                select extra.name, 1000 + extra.position
                from unnest(o.names) with ordinality as extra(name, position)
                order by 2
                limit 30
            ) as merged
        ) as list
    from orphans o
    join users u on u.uid = o.uid
    where cardinality(o.names) > 0
)
update users u
set platform_games = jsonb_set(u.platform_games, array[p.target], p.list, true),
    platforms = case when p.target = any(u.platforms) then u.platforms else array_append(u.platforms, p.target) end
from placed p
where u.uid = p.uid;
