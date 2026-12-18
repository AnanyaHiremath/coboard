-- =============================================================================
-- CoBoard — Supabase PostgreSQL Schema, Security & RLS Policies
-- =============================================================================
-- Run this entire script ONCE in Supabase Dashboard -> SQL Editor -> New query.
-- Project: CoBoard (4 fixed user accounts + 1 admin account)
--
-- Security design (follows Supabase Postgres best practices):
--   1. Non-exposed `private` schema holds SECURITY DEFINER helpers so they are
--      never exposed as public REST RPC endpoints.
--   2. Explicit `TO authenticated` on every RLS policy (no deprecated auth.role()).
--   3. `(select auth.uid())` wrapped in subselect for query-plan caching.
--   4. UPDATE policies always define both USING and WITH CHECK.
--   5. Trigger blocks non-admins from changing `role` or `is_active`, blocks
--      changing `role` for everyone, and prevents admin self-deactivation.
--   6. Deactivated users (`is_active = false`) are blocked at the DB/RLS layer
--      from reading or modifying documents/boards, even via DevTools.
-- =============================================================================

-- 1. Private helper schema (not exposed to PostgREST Data API)
create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;

-- 2. Profiles table (extends auth.users; holds role, activation & last seen)
create table if not exists public.profiles (
    id uuid primary key references auth.users (id) on delete cascade,
    email text not null unique,
    role text not null default 'user' check (role in ('user', 'admin')),
    is_active boolean not null default true,
    last_seen_at timestamptz not null default now(),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

create index if not exists idx_profiles_role on public.profiles (role);
create index if not exists idx_profiles_is_active on public.profiles (is_active);
create index if not exists idx_profiles_last_seen_at on public.profiles (last_seen_at desc);

-- 3. Documents table (one private Text Editor note per user)
create table if not exists public.documents (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null unique references auth.users (id) on delete cascade,
    title text not null default 'Untitled',
    content_html text not null default '',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

create index if not exists idx_documents_user_id on public.documents (user_id);

-- 4. Boards table (one private Whiteboard per user)
create table if not exists public.boards (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null unique references auth.users (id) on delete cascade,
    title text not null default 'My Whiteboard',
    shapes_json jsonb not null default '[]'::jsonb,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

create index if not exists idx_boards_user_id on public.boards (user_id);

-- 5. Helper functions inside `private` schema (prevent RLS recursion on profiles)
create or replace function private.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select exists (
        select 1
        from public.profiles p
        where p.id = (select auth.uid())
          and p.role = 'admin'
          and p.is_active = true
    );
$$;

create or replace function private.is_active_user()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select exists (
        select 1
        from public.profiles p
        where p.id = (select auth.uid())
          and p.is_active = true
    );
$$;

revoke all on function private.is_admin() from public, anon;
revoke all on function private.is_active_user() from public, anon;
grant execute on function private.is_admin() to authenticated;
grant execute on function private.is_active_user() to authenticated;

-- 6. Auto-update `updated_at` trigger function
create or replace function private.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    new.updated_at = now();
    return new;
end;
$$;

drop trigger if exists trg_profiles_updated_at on public.profiles;
create trigger trg_profiles_updated_at
    before update on public.profiles
    for each row execute function private.set_updated_at();

drop trigger if exists trg_documents_updated_at on public.documents;
create trigger trg_documents_updated_at
    before update on public.documents
    for each row execute function private.set_updated_at();

drop trigger if exists trg_boards_updated_at on public.boards;
create trigger trg_boards_updated_at
    before update on public.boards
    for each row execute function private.set_updated_at();

-- 7. Defense-in-depth trigger on profiles UPDATE:
--    - Nobody can change `id`, `email`, or `role` from client API
--    - Only an active admin can toggle `is_active`
--    - Admin cannot deactivate their own account
create or replace function private.guard_profile_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    caller_uid uuid := (select auth.uid());
    caller_is_admin boolean := (select private.is_admin());
begin
    -- Allow SQL Editor / service migrations where auth.uid() is null
    if caller_uid is null then
        return new;
    end if;

    if new.id <> old.id then
        raise exception 'Cannot change profile id';
    end if;

    if new.email <> old.email then
        raise exception 'Cannot change profile email from client';
    end if;

    if new.role <> old.role then
        raise exception 'Cannot change profile role from client';
    end if;

    if new.is_active <> old.is_active then
        if not caller_is_admin then
            raise exception 'Only admins can activate or deactivate users';
        end if;
        if old.id = caller_uid then
            raise exception 'Admins cannot deactivate their own account';
        end if;
    end if;

    return new;
end;
$$;

drop trigger if exists trg_guard_profile_update on public.profiles;
create trigger trg_guard_profile_update
    before update on public.profiles
    for each row execute function private.guard_profile_update();

-- 8. Automatically create a public.profiles row whenever a user is created in Auth
--    Change 'admin@coboard.app' below if you use a different admin email!
create or replace function private.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
    insert into public.profiles (id, email, role, is_active)
    values (
        new.id,
        lower(coalesce(new.email, '')),
        case
            when lower(coalesce(new.email, '')) = 'admin@coboard.app' then 'admin'
            else 'user'
        end,
        true
    )
    on conflict (id) do update
        set email = excluded.email;
    return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
    after insert on auth.users
    for each row execute function private.handle_new_user();

-- 9. Backfill any Auth users created BEFORE running this script
insert into public.profiles (id, email, role, is_active)
select
    u.id,
    lower(coalesce(u.email, '')),
    case
        when lower(coalesce(u.email, '')) = 'admin@coboard.app' then 'admin'
        else 'user'
    end,
    true
from auth.users u
on conflict (id) do nothing;

-- 10. Explicit Data API privileges (defense-in-depth + works if auto-expose is off)
revoke all on table public.profiles from public, anon;
revoke all on table public.documents from public, anon;
revoke all on table public.boards from public, anon;

grant select on table public.profiles to authenticated;
grant update (last_seen_at, is_active) on table public.profiles to authenticated;

grant select, insert, update, delete on table public.documents to authenticated;
grant select, insert, update, delete on table public.boards to authenticated;

-- 11. Enable Row Level Security on every exposed table
alter table public.profiles enable row level security;
alter table public.documents enable row level security;
alter table public.boards enable row level security;

-- 12. RLS Policies — public.profiles
drop policy if exists "profiles_select_self_or_admin" on public.profiles;
create policy "profiles_select_self_or_admin"
    on public.profiles for select
    to authenticated
    using (
        (select auth.uid()) = id
        or (select private.is_admin())
    );

drop policy if exists "profiles_update_self_or_admin" on public.profiles;
create policy "profiles_update_self_or_admin"
    on public.profiles for update
    to authenticated
    using (
        (select auth.uid()) = id
        or (select private.is_admin())
    )
    with check (
        (select auth.uid()) = id
        or (select private.is_admin())
    );

-- 13. RLS Policies — public.documents (private per user, active users only)
drop policy if exists "documents_select_own" on public.documents;
create policy "documents_select_own"
    on public.documents for select
    to authenticated
    using (
        (select auth.uid()) = user_id
        and (select private.is_active_user())
    );

drop policy if exists "documents_insert_own" on public.documents;
create policy "documents_insert_own"
    on public.documents for insert
    to authenticated
    with check (
        (select auth.uid()) = user_id
        and (select private.is_active_user())
    );

drop policy if exists "documents_update_own" on public.documents;
create policy "documents_update_own"
    on public.documents for update
    to authenticated
    using (
        (select auth.uid()) = user_id
        and (select private.is_active_user())
    )
    with check (
        (select auth.uid()) = user_id
        and (select private.is_active_user())
    );

drop policy if exists "documents_delete_own" on public.documents;
create policy "documents_delete_own"
    on public.documents for delete
    to authenticated
    using (
        (select auth.uid()) = user_id
        and (select private.is_active_user())
    );

-- 14. RLS Policies — public.boards (private per user, active users only)
drop policy if exists "boards_select_own" on public.boards;
create policy "boards_select_own"
    on public.boards for select
    to authenticated
    using (
        (select auth.uid()) = user_id
        and (select private.is_active_user())
    );

drop policy if exists "boards_insert_own" on public.boards;
create policy "boards_insert_own"
    on public.boards for insert
    to authenticated
    with check (
        (select auth.uid()) = user_id
        and (select private.is_active_user())
    );

drop policy if exists "boards_update_own" on public.boards;
create policy "boards_update_own"
    on public.boards for update
    to authenticated
    using (
        (select auth.uid()) = user_id
        and (select private.is_active_user())
    )
    with check (
        (select auth.uid()) = user_id
        and (select private.is_active_user())
    );

drop policy if exists "boards_delete_own" on public.boards;
create policy "boards_delete_own"
    on public.boards for delete
    to authenticated
    using (
        (select auth.uid()) = user_id
        and (select private.is_active_user())
    );

-- 15. Admin-only summary RPC (returns activity metadata WITHOUT exposing private note text)
create or replace function public.get_admin_user_summary()
returns table (
    id uuid,
    email text,
    role text,
    is_active boolean,
    last_seen_at timestamptz,
    created_at timestamptz,
    doc_title text,
    doc_updated_at timestamptz,
    board_title text,
    board_shape_count integer,
    board_updated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
    if not (select private.is_admin()) then
        raise exception 'Forbidden: admin access required';
    end if;

    return query
    select
        p.id,
        p.email,
        p.role,
        p.is_active,
        p.last_seen_at,
        p.created_at,
        d.title as doc_title,
        d.updated_at as doc_updated_at,
        b.title as board_title,
        case
            when b.shapes_json is null then 0
            when jsonb_typeof(b.shapes_json) = 'array' then jsonb_array_length(b.shapes_json)
            else 0
        end::integer as board_shape_count,
        b.updated_at as board_updated_at
    from public.profiles p
    left join public.documents d on d.user_id = p.id
    left join public.boards b on b.user_id = p.id
    order by (p.role = 'admin') desc, p.email asc;
end;
$$;

revoke all on function public.get_admin_user_summary() from public, anon;
grant execute on function public.get_admin_user_summary() to authenticated;

-- 16. Enable Supabase Realtime on `public.profiles` so deactivated users are
--     signed out immediately if an admin toggles them off while active.
do $$
begin
    alter publication supabase_realtime add table public.profiles;
exception
    when duplicate_object then null;
    when undefined_object then null;
end $$;
