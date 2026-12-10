-- Reversible invitation credentials are encrypted by the Edge Function.
-- This vault is service-only; public/session detail responses never include ciphertext.
create table public.invitation_token_vault (
 session_id uuid primary key references public.signing_sessions(id) on delete cascade,
 token_hash text not null check (token_hash ~ '^[0-9a-f]{64}$'),
 ciphertext text not null check (ciphertext ~ '^[0-9a-f]{24}[.][0-9a-f]{160}
);
alter table public.invitation_token_vault enable row level security;
revoke all on public.invitation_token_vault from public,anon,authenticated;
grant all on public.invitation_token_vault to service_role;

create function public.issue_document_sessions_with_tokens(p_document uuid,p_owner uuid,p_revision integer,p_source text,p_path text,p_fields jsonb,p_signers jsonb,p_sessions jsonb,p_metadata jsonb,p_delivery text)
returns void language plpgsql security definer set search_path='' as $$
declare item jsonb;
begin
 perform public.issue_document_sessions(p_document,p_owner,p_revision,p_source,p_path,p_fields,p_signers,p_sessions,p_metadata,p_delivery);
 for item in select * from jsonb_array_elements(p_sessions) loop
  insert into public.invitation_token_vault(session_id,token_hash,ciphertext)
   values((item->>'id')::uuid,item->>'hash',item->>'ciphertext');
 end loop;
end; $$;

create function public.save_existing_invitation_token(p_document uuid,p_owner uuid,p_session uuid,p_expected_hash text,p_ciphertext text)
returns void language plpgsql security definer set search_path='' as $$
begin
 perform pg_advisory_xact_lock(hashtextextended(p_document::text,0));
 if not exists(select 1 from public.documents d join public.signing_sessions s on s.document_id=d.id
   where d.id=p_document and d.owner_id=p_owner and d.status='sent' and s.id=p_session
   and s.status='pending' and s.token_hash=p_expected_hash and s.batch_id is not distinct from d.active_batch)
 then raise exception 'Invitation is no longer current'; end if;
 insert into public.invitation_token_vault(session_id,token_hash,ciphertext) values(p_session,p_expected_hash,p_ciphertext)
 on conflict(session_id) do update set token_hash=excluded.token_hash,ciphertext=excluded.ciphertext;
end; $$;

revoke all on function public.issue_document_sessions_with_tokens(uuid,uuid,integer,text,text,jsonb,jsonb,jsonb,jsonb,text),public.save_existing_invitation_token(uuid,uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.issue_document_sessions_with_tokens(uuid,uuid,integer,text,text,jsonb,jsonb,jsonb,jsonb,text),public.save_existing_invitation_token(uuid,uuid,uuid,text,text) to service_role;
)
);
alter table public.invitation_token_vault enable row level security;
revoke all on public.invitation_token_vault from public,anon,authenticated;
grant all on public.invitation_token_vault to service_role;

create function public.issue_document_sessions_with_tokens(p_document uuid,p_owner uuid,p_revision integer,p_source text,p_path text,p_fields jsonb,p_signers jsonb,p_sessions jsonb,p_metadata jsonb,p_delivery text)
returns void language plpgsql security definer set search_path='' as $$
declare item jsonb;
begin
 perform public.issue_document_sessions(p_document,p_owner,p_revision,p_source,p_path,p_fields,p_signers,p_sessions,p_metadata,p_delivery);
 for item in select * from jsonb_array_elements(p_sessions) loop
  insert into public.invitation_token_vault(session_id,token_hash,ciphertext)
   values((item->>'id')::uuid,item->>'hash',item->>'ciphertext');
 end loop;
end; $$;

create function public.save_existing_invitation_token(p_document uuid,p_owner uuid,p_session uuid,p_expected_hash text,p_ciphertext text)
returns void language plpgsql security definer set search_path='' as $$
begin
 perform pg_advisory_xact_lock(hashtextextended(p_document::text,0));
 if not exists(select 1 from public.documents d join public.signing_sessions s on s.document_id=d.id
   where d.id=p_document and d.owner_id=p_owner and d.status='sent' and s.id=p_session
   and s.status='pending' and s.token_hash=p_expected_hash and s.batch_id is not distinct from d.active_batch)
 then raise exception 'Invitation is no longer current'; end if;
 insert into public.invitation_token_vault(session_id,token_hash,ciphertext) values(p_session,p_expected_hash,p_ciphertext)
 on conflict(session_id) do update set token_hash=excluded.token_hash,ciphertext=excluded.ciphertext;
end; $$;

revoke all on function public.issue_document_sessions_with_tokens(uuid,uuid,integer,text,text,jsonb,jsonb,jsonb,jsonb,text),public.save_existing_invitation_token(uuid,uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.issue_document_sessions_with_tokens(uuid,uuid,integer,text,text,jsonb,jsonb,jsonb,jsonb,text),public.save_existing_invitation_token(uuid,uuid,uuid,text,text) to service_role;
