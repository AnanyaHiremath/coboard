-- =============================================================================
-- CoBoard — Shared Workspace Invitations & Live Collaboration Migration
-- =============================================================================
-- Run this script ONCE in Supabase Dashboard -> SQL Editor -> New query
-- (Safe to run AFTER supabase/schema.sql — it preserves all existing data!)
-- =============================================================================

-- 1. Invitations / Shared Workspace Access table
create table if not exists public.workspace_shares (
    id uuid primary key default gen_random_uuid(),
    owner_id uuid not null references auth.users (id) on delete cascade,
    guest_id uuid not null references auth.users (id) on delete cascade,
    status text not null default 'pending' check (status in ('pending', 'accepted', 'declined')),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    constraint chk_workspace_shares_not_self check (owner_id <> guest_id),
    constraint uq_workspace_shares_pair unique (owner_id, guest_id)
);

create index if not exists idx_workspace_shares_guest_status
    on public.workspace_shares (guest_id, status);
create index if not exists idx_workspace_shares_owner_status
    on public.workspace_shares (owner_id, status);

drop trigger if exists trg_workspace_shares_updated_at on public.workspace_shares;
create trigger trg_workspace_shares_updated_at
    before update on public.workspace_shares
    for each row execute function private.set_updated_at();

-- 2. Guard trigger on workspace_shares UPDATE:
--    Only the invited guest can accept/decline; owner/guest IDs cannot change.
create or replace function private.guard_workspace_share_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    caller_uid uuid := (select auth.uid());
begin
    if caller_uid is null then
        return new;
    end if;

    if new.id <> old.id or new.owner_id <> old.owner_id or new.guest_id <> old.guest_id then
        raise exception 'Cannot change share ownership fields';
    end if;

    if caller_uid = old.owner_id and new.status <> 'pending' then
        raise exception 'Only the invited user can accept or decline an invitation';
    end if;

    return new;
end;
$$;

drop trigger if exists trg_guard_workspace_share_update on public.workspace_shares;
create trigger trg_guard_workspace_share_update
    before update on public.workspace_shares
    for each row execute function private.guard_workspace_share_update();

-- 3. Authorization helper: active owner OR active guest with accepted invite
create or replace function private.can_access_workspace(target_owner_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select (select private.is_active_user()) and (
        (select auth.uid()) = target_owner_id
        or exists (
            select 1
            from public.workspace_shares ws
            where ws.owner_id = target_owner_id
              and ws.guest_id = (select auth.uid())
              and ws.status = 'accepted'
        )
    );
$$;

revoke all on function private.can_access_workspace(uuid) from public, anon;
grant execute on function private.can_access_workspace(uuid) to authenticated;

-- 4. Explicit privileges + RLS on workspace_shares
revoke all on table public.workspace_shares from public, anon;
grant select, insert, update, delete on table public.workspace_shares to authenticated;
alter table public.workspace_shares enable row level security;

drop policy if exists "workspace_shares_select" on public.workspace_shares;
create policy "workspace_shares_select"
    on public.workspace_shares for select
    to authenticated
    using (
        (select private.is_active_user()) and (
            (select auth.uid()) = owner_id
            or (select auth.uid()) = guest_id
        )
    );

drop policy if exists "workspace_shares_insert_owner" on public.workspace_shares;
create policy "workspace_shares_insert_owner"
    on public.workspace_shares for insert
    to authenticated
    with check (
        (select private.is_active_user())
        and (select auth.uid()) = owner_id
        and owner_id <> guest_id
        and status = 'pending'
    );

drop policy if exists "workspace_shares_update_participant" on public.workspace_shares;
create policy "workspace_shares_update_participant"
    on public.workspace_shares for update
    to authenticated
    using (
        (select private.is_active_user()) and (
            (select auth.uid()) = guest_id
            or (select auth.uid()) = owner_id
        )
    )
    with check (
        (select private.is_active_user()) and (
            (select auth.uid()) = guest_id
            or (select auth.uid()) = owner_id
        )
    );

drop policy if exists "workspace_shares_delete_participant" on public.workspace_shares;
create policy "workspace_shares_delete_participant"
    on public.workspace_shares for delete
    to authenticated
    using (
        (select private.is_active_user()) and (
            (select auth.uid()) = owner_id
            or (select auth.uid()) = guest_id
        )
    );

-- 5. Update documents & boards RLS to allow accepted collaborators (DELETE remains owner-only)
drop policy if exists "documents_select_own" on public.documents;
create policy "documents_select_own"
    on public.documents for select
    to authenticated
    using ((select private.can_access_workspace(user_id)));

drop policy if exists "documents_insert_own" on public.documents;
create policy "documents_insert_own"
    on public.documents for insert
    to authenticated
    with check ((select private.can_access_workspace(user_id)));

drop policy if exists "documents_update_own" on public.documents;
create policy "documents_update_own"
    on public.documents for update
    to authenticated
    using ((select private.can_access_workspace(user_id)))
    with check ((select private.can_access_workspace(user_id)));

drop policy if exists "boards_select_own" on public.boards;
create policy "boards_select_own"
    on public.boards for select
    to authenticated
    using ((select private.can_access_workspace(user_id)));

drop policy if exists "boards_insert_own" on public.boards;
create policy "boards_insert_own"
    on public.boards for insert
    to authenticated
    with check ((select private.can_access_workspace(user_id)));

drop policy if exists "boards_update_own" on public.boards;
create policy "boards_update_own"
    on public.boards for update
    to authenticated
    using ((select private.can_access_workspace(user_id)))
    with check ((select private.can_access_workspace(user_id)));

-- 6. Safe RPC returning active user emails/ids for the Share dropdown (excludes caller)
create or replace function public.get_invitable_users()
returns table (
    id uuid,
    email text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
    if not (select private.is_active_user()) then
        raise exception 'Forbidden: active account required';
    end if;

    return query
    select p.id, p.email
    from public.profiles p
    where p.is_active = true
      and p.id <> (select auth.uid())
    order by p.email asc;
end;
$$;

revoke all on function public.get_invitable_users() from public, anon;
grant execute on function public.get_invitable_users() to authenticated;

-- 7. Safe RPC returning the caller's outgoing & incoming workspace shares with emails
create or replace function public.get_my_workspace_shares()
returns table (
    id uuid,
    owner_id uuid,
    owner_email text,
    guest_id uuid,
    guest_email text,
    status text,
    direction text,
    updated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
    caller_uid uuid := (select auth.uid());
begin
    if not (select private.is_active_user()) then
        raise exception 'Forbidden: active account required';
    end if;

    return query
    select
        ws.id,
        ws.owner_id,
        po.email as owner_email,
        ws.guest_id,
        pg.email as guest_email,
        ws.status,
        case when ws.owner_id = caller_uid then 'outgoing' else 'incoming' end as direction,
        ws.updated_at
    from public.workspace_shares ws
    join public.profiles po on po.id = ws.owner_id
    join public.profiles pg on pg.id = ws.guest_id
    where ws.owner_id = caller_uid or ws.guest_id = caller_uid
    order by (ws.status = 'pending') desc, ws.updated_at desc;
end;
$$;

revoke all on function public.get_my_workspace_shares() from public, anon;
grant execute on function public.get_my_workspace_shares() to authenticated;

-- 8. Enable Realtime on workspace_shares so invites & accepts appear live
do $$
begin
    alter publication supabase_realtime add table public.workspace_shares;
exception
    when duplicate_object then null;
    when undefined_object then null;
end $$;
