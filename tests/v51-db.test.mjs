import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setup} from './travel-db.mjs';
import {A,B,asUser} from './db-harness.mjs';

async function fixture(t) {
  const db=await setup();
  t.after(()=>db.close());
  await db.exec(readFileSync('supabase/proposals/v51.sql','utf8'));
  return db;
}

test('deletion checks the confirmed city/album membership on every batch, even for equal counts', async t=>{
  const db=await fixture(t);
  for (const kind of ['city','album']) {
    const city=crypto.randomUUID(), album=crypto.randomUUID(), target=kind==='city'?city:album;
    await db.exec(`reset role; insert into travel_cities(id,author_id,name,country_code,longitude,latitude) values('${city}','${A}','${kind}','CN',1,2);
      insert into travel_albums(id,city_id,author_id) values('${album}','${city}','${A}')`);
    const add=(i,n,user=A)=>db.exec(`insert into travel_photos(album_id,author_id,bytes,sha256,content_type,state,version)
      select '${album}','${user}',4,lpad(i::text,64,'0'),'image/jpeg','ready',i::text from generate_series(${i},${n}) i`);
    await add(1,9);
    const scope=(token=null,user=A)=>db.query('select love_travel_delete_scope($1,$2,$3,$4) as result',[kind,target,user,token]).then(r=>r.rows[0].result);
    const plan=await scope();
    assert.equal(plan.total,9);
    assert.equal((await scope(null,B)).error,'missing');
    await db.exec("delete from travel_photos where version='1'");
    await add(10,10);
    assert.equal((await scope(plan.token)).error,'changed');
    const batch=await scope((await scope()).token);
    assert.equal(batch.files.length,8);
    await db.exec("delete from travel_photos where state='deleting'");
    await add(11,11);
    assert.equal((await scope(batch.token)).error,'changed');
    assert.equal((await db.query("select id from travel_photos where version='11' and state='ready'")).rows.length,1);
    await add(12,12,B);
    assert.equal((await scope()).error,'partner');
    await db.exec("delete from travel_photos where version='12'");
    const last=await scope((await scope()).token);
    assert.equal(last.files.length,2);
    await db.exec("delete from travel_photos where state='deleting'");
    assert.equal((await scope(last.token)).done,true);
    assert.equal((await db.query('select id from travel_albums')).rows.length,0);
  }
  await assert.rejects(asUser(db,A,"select love_travel_delete_scope('city',gen_random_uuid(),auth.uid(),null)"),{code:'42501'});
});
