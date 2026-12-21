create table public.comic_frame_project (
 id boolean primary key default true check (id),
 revision bigint not null default 0 check (revision >= 0),
 snapshot jsonb check (snapshot is null or (jsonb_typeof(snapshot) = 'object' and snapshot->>'v' = '1' and jsonb_typeof(snapshot->'pages') = 'array')),
 updated_at timestamptz not null default now()
);
alter table public.comic_frame_project enable row level security;
revoke all on table public.comic_frame_project from public, anon, authenticated;
grant select, insert, update on table public.comic_frame_project to service_role;
insert into public.comic_frame_project (id) values (true);
create function public.comic_frame_save(p_revision bigint, p_snapshot jsonb, p_paths text[])
returns table (revision bigint)
language plpgsql security invoker set search_path = ''
as $$
begin
 if exists (
   select 1 from unnest(p_paths) as path(name)
   where not exists (select 1 from storage.objects as object
      where object.bucket_id = 'comic-vault-shared-files' and object.name = path.name)
 ) then
   raise exception 'One or more frame image chunks are missing' using errcode = '23514';
 end if;
 return query
   update public.comic_frame_project as project
   set revision = project.revision + 1, snapshot = p_snapshot, updated_at = now()
   where project.id = true and project.revision = p_revision
   returning project.revision;
end;
$$;
revoke all on function public.comic_frame_save(bigint,jsonb,text[]) from public, anon, authenticated;
grant execute on function public.comic_frame_save(bigint,jsonb,text[]) to service_role;
