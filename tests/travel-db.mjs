import {readFileSync,readdirSync} from 'node:fs';
import {database} from './db-harness.mjs';
export async function setup() {
  const db = await database(readdirSync('supabase/migrations').sort());
  await db.exec(`alter table storage.objects add column metadata jsonb, add column archived_at timestamptz,
    add column is_delete_marker boolean, add column owner_id text;
    create table storage.buckets(id text primary key,public boolean);
    insert into storage.buckets values('love-photos',false);
    create function storage.operation() returns text language sql stable as $$ select current_setting('storage.operation',true) $$;
    create function storage.allow_any_operation(text[]) returns boolean language sql stable as $$ select storage.operation() = any($1) $$;`);
  for (const file of ['restore-storage.sql','photo-v4.sql','photo-v4-server-only.sql','photo-v41.sql','travel-v5.sql']) {
    await db.exec(readFileSync('supabase/proposals/' + file,'utf8'));
  }
  return db;
}

