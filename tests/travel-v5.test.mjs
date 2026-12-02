import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {A, B, C, asUser, database} from './db-harness.mjs';
import {countryName, searchCities} from '../assets/travel/city-data.js';

const city = '10000000-0000-4000-8000-000000000001';
const other = '10000000-0000-4000-8000-000000000002';
const album = '20000000-0000-4000-8000-000000000001';
const nextAlbum = '20000000-0000-4000-8000-000000000002';
const photo = '30000000-0000-4000-8000-000000000001';
const path = `travel/${A}/${photo}.jpg`;
const thumbnail = '_thumb/v1/' + path + '.webp';
const metadata = `select * from love_travel_photo_metadata(array['${photo}']::uuid[])`;

async function setup() {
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

function objectSql(path, owner, type, size = 4) {
  return `insert into storage.objects(bucket_id,name,owner_id,metadata) values('love-photos','${path}','${owner}',
    '{"size":${size},"mimetype":"${type}","eTag":"v1"}')`;
}

test('local city catalog matches Chinese and English names, and distinguishes same-named places', () => {
  const rows = JSON.parse(readFileSync('assets/travel/cities.json', 'utf8'));
  assert(rows.length >= 7000);
  const hongKong = searchCities(rows, '香港')[0];
  assert.equal(hongKong[0], searchCities(rows, 'Hong Kong')[0][0]);
  assert.equal(countryName(hongKong[3]), '中国香港');
  assert.equal(searchCities(rows, '北京')[0][2], 'Beijing');
  assert.equal(searchCities(rows, 'Ｔｏｋｙｏ')[0][1], '东京');
  assert(searchCities(rows, 'Paris').some(row => row[3] === 'FR'));
  assert(searchCities(rows, 'Cambridge').some(row => row[3] === 'GB'));
  assert(searchCities(rows, 'Cambridge').some(row => row[3] === 'US'));
});

test('travel migration keeps private media isolated, enforces unique records, and paginates 1,000 photos', async () => {
  const db = await setup();
  try {
    await db.exec(`insert into travel_cities(id,author_id,catalog_id,name,name_en,country_code,longitude,latitude)
      values ('${city}','${A}',1819729,'香港','Hong Kong','HK',114.16,22.28),('${other}','${B}',1850147,'东京','Tokyo','JP',139.69,35.68);
      insert into travel_albums(id,city_id,author_id,travel_date) values
      ('${album}','${city}','${A}',null),('${nextAlbum}','${city}','${B}','2026-10-01');
      insert into travel_photos(id,album_id,author_id,content_type,bytes,sha256)
      values('${photo}','${album}','${A}','image/jpeg',4,repeat('a',64));`);
    await assert.rejects(db.exec(`insert into travel_cities(author_id,catalog_id,name,country_code,longitude,latitude)
      values('${B}',1819729,'Hong Kong','HK',114.16,22.28)`), {code: '23505'});
    await assert.rejects(db.exec(`insert into travel_cities(author_id,name,name_en,country_code,longitude,latitude)
      values('${B}','Hong Kong','Ｈｏｎｇ－Ｋｏｎｇ','HK',114.16,22.28)`), {code: '23505'});
    await assert.rejects(db.exec(`insert into travel_albums(city_id,author_id) values('${city}','${B}')`), {code: '23505'});
    await assert.rejects(db.exec(`insert into travel_photos(album_id,author_id,content_type,bytes,sha256)
      values('${album}','${A}','image/jpeg',4,repeat('a',64))`), {code: '23505'});
    await assert.rejects(asUser(db, null, 'select * from travel_cities'));
    assert.equal((await asUser(db, C, 'select * from travel_cities')).rows.length, 0);
    assert.equal((await asUser(db, B, metadata)).rows.length, 0);
    assert.equal((await asUser(db, B, 'select id from travel_photos')).rows.length, 0);
    await assert.rejects(asUser(db, B, `update travel_photos set description='updated' where id='${photo}'`));
    await assert.rejects(asUser(db, B, objectSql(path, B, 'image/jpeg')));
    await assert.rejects(asUser(db, A, objectSql(path + '.wrong', A, 'image/jpeg')));
    await asUser(db, A, objectSql(path, A, 'image/jpeg'));
    await assert.rejects(asUser(db, A, objectSql(thumbnail, A, 'image/webp')));
    await db.exec(`reset role; update travel_photos set state='ready',version='v1' where id='${photo}'`);
    await assert.rejects(asUser(db, B, objectSql(thumbnail, B, 'image/webp')));
    await asUser(db, A, objectSql(thumbnail, A, 'image/webp', 2));
    assert.equal((await asUser(db, B, metadata)).rows[0].thumbnail.type, 'image/webp');
    for (const operation of ['object.get_authenticated', 'object.sign', 'object.list']) {
      await db.exec(`set storage.operation='${operation}'`);
      assert.deepEqual((await asUser(db, B, `select name from storage.objects where name='${path}'`)).rows, []);
    }
    await db.exec('reset role; reset storage.operation');
    await assert.rejects(db.exec(`update travel_cities set cover_photo_id='${photo}' where id='${other}'`), {code: '23514'});
    await db.exec(`update travel_cities set cover_photo_id='${photo}' where id='${city}'`);
    await assert.rejects(db.exec(`delete from travel_albums where id='${album}'`), {code: '23503'});
    await db.exec(`insert into travel_photos(album_id,author_id,content_type,bytes,sha256,state,version)
      select case when i<500 then '${album}'::uuid else '${nextAlbum}'::uuid end,'${B}','image/jpeg',4,lpad(i::text,64,'0'),'ready','v1'
      from generate_series(1,999) i`);
    const overview = (await asUser(db, B, `select photo_count::int,cover_photo_id from love_travel_cities() where id='${city}'`)).rows[0];
    assert.deepEqual(overview, {photo_count: 1000, cover_photo_id: photo});
    const paged = await asUser(db, B, `select count(*)::int as n,count(distinct p.id)::int as unique_photos
      from generate_series(0,999,36) offset_no cross join lateral
       (select id from love_travel_photos('${city}',true,offset_no) limit 36) p`);
    assert.deepEqual(paged.rows[0], {n: 1000, unique_photos: 1000});
    await db.exec('reset role; set role service_role');
    const usage = (await db.query('select travel_original::int,travel_thumbnail::int from love_travel_storage_usage()')).rows[0];
    assert.deepEqual(usage, {travel_original: 4, travel_thumbnail: 2});
    await assert.rejects(asUser(db, A, 'select * from love_travel_storage_usage()'));
    await db.exec(`reset role; update travel_photos set state='deleting' where id='${photo}'`);
    assert.equal((await asUser(db, B, metadata)).rows.length, 0);
    assert.equal((await asUser(db, B, `select cover_photo_id from travel_cities where id='${city}'`)).rows[0].cover_photo_id, null);
    await db.exec(`reset role; delete from auth.sessions where user_id='${B}'`);
    assert.equal((await asUser(db, B, 'select * from travel_cities')).rows.length, 0);
  } finally { await db.close(); }
});
