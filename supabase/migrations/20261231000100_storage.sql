-- Private bucket for original files. No policies: only the server can touch it, and
-- clients download through short-lived signed links.
do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public) values ('originals', 'originals', false)
    on conflict (id) do nothing;
  else
    raise notice 'storage schema not present: skipping bucket (expected only in local tests)';
  end if;
end $$;
