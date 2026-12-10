import test from "node:test";
import assert from "node:assert/strict";
import {readFile,readdir} from "node:fs/promises";
import {PGlite} from "@electric-sql/pglite";
import {encryptInviteToken,decryptInviteToken,tokenFromInviteUrl} from "../supabase/functions/_shared/invite-token.ts";

const token="a".repeat(64);
const hash=Buffer.from(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(token))).toString("hex");
test("recoverable invite tokens are authenticated, randomized and bound to their exact session/hash",async()=>{
 const cipher=await encryptInviteToken(token,"session-1",hash,"server-key");
 assert.match(cipher,/^[0-9a-f]{24}\.[0-9a-f]{160}$/);
 assert.notEqual(cipher,await encryptInviteToken(token,"session-1",hash,"server-key"));
 assert.equal(await decryptInviteToken(cipher,"session-1",hash,"server-key"),token);
 await assert.rejects(decryptInviteToken(cipher,"session-2",hash,"server-key"));
 await assert.rejects(decryptInviteToken(cipher,"session-1","b".repeat(64),"server-key"));
 await assert.rejects(decryptInviteToken(cipher,"session-1",hash,"wrong-key"));
 await assert.rejects(decryptInviteToken(cipher.slice(0,-1)+(cipher.endsWith("0")?"1":"0"),"session-1",hash,"server-key"));
 assert.equal(tokenFromInviteUrl("https://example.com/esign/#/sign/"+token),token);
 assert.throws(()=>tokenFromInviteUrl("https://example.com/#/settings"));
});

test("issuance stores ciphertext atomically; copying/importing preserves the token, expiry and other participants",async()=>{
 const db=new PGlite();
 const owner="11111111-1111-4111-8111-111111111111",other="22222222-2222-4222-8222-222222222222",doc="33333333-3333-4333-8333-333333333333",sid="44444444-4444-4444-8444-444444444444";
 try {
  await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;
    create schema auth;create schema storage;create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
    create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
    create table storage.objects(id uuid default gen_random_uuid(),bucket_id text,name text);alter table storage.objects enable row level security;
    grant usage on schema public,auth,storage to anon,authenticated,service_role;`);
  const directory=new URL("../supabase/migrations/",import.meta.url);
  for(const file of (await readdir(directory)).filter(name=>name.endsWith(".sql")).sort())await db.exec(await readFile(new URL(file,directory),"utf8"));
  await db.query("insert into auth.users values($1),($2)",[owner,other]);
  const roster=[{id:"one",name:"Example",email:"signer@example.com"}];
  await db.query("insert into public.documents(id,owner_id,title,status,original_path,signers) values($1,$2,'Test','draft','original.pdf',$3)",[doc,owner,JSON.stringify(roster)]);
  const cipher=await encryptInviteToken(token,sid,hash,"server-key");
  const session={id:sid,signer_id:"one",name:"Example",email:"signer@example.com",hash,ciphertext:cipher};
  const issue=(item)=>db.query("select public.issue_document_sessions_with_tokens($1,$2,0,'original.pdf','prepared.pdf','[]',$3,$4,$5,'email')",[doc,owner,JSON.stringify(roster),JSON.stringify([item]),JSON.stringify({signed_at:new Date().toISOString()})]);
  await assert.rejects(issue({...session,ciphertext:null}));
  assert.equal((await db.query("select status from public.documents")).rows[0].status,"draft");
  assert.equal((await db.query("select * from public.signing_sessions")).rows.length,0);
  await issue(session);
  const before=(await db.query("select * from public.signing_sessions")).rows[0];
  const stored=(await db.query("select * from public.invitation_token_vault")).rows[0];
  assert.equal(await decryptInviteToken(stored.ciphertext,sid,stored.token_hash,"server-key"),token);
  const save=(who,expected=hash)=>db.query("select public.save_existing_invitation_token($1,$2,$3,$4,$5)",[doc,who,sid,expected,cipher]);
  await assert.rejects(save(other));
  await assert.rejects(save(owner,"b".repeat(64)));
  await save(owner);
  const after=(await db.query("select * from public.signing_sessions")).rows[0];
  assert.equal(after.token_hash,before.token_hash);
  assert.equal(new Date(after.expires_at).getTime(),new Date(before.expires_at).getTime());
  assert.equal(after.status,before.status);
  await db.query("update public.signing_sessions set expires_at=now()-interval '1 hour' where id=$1",[sid]);
  await db.query("select public.renew_signing_invitation($1,$2,$3,$4,$4,'email')",[doc,owner,sid,hash]);
  const renewed=(await db.query("select * from public.signing_sessions")).rows[0];
  assert.equal(renewed.token_hash,hash);
  assert.ok(new Date(renewed.expires_at).getTime()>Date.now()+71*3600000);
  assert.equal((await db.query("select * from public.invitation_token_vault")).rows[0].ciphertext,cipher);
  await db.exec("set role authenticated");
  await assert.rejects(db.query("select * from public.invitation_token_vault"));
  await assert.rejects(save(owner));
  await db.exec("reset role");
  await db.query("update public.signing_sessions set status='completed' where id=$1",[sid]);
  await assert.rejects(save(owner));
 }finally{await db.close();}
});
