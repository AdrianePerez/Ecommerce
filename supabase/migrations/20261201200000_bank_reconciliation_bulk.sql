-- =====================================================================
-- 0021 · Conciliação em massa + novas regras automáticas do Mercado Pago
--  * Nova categoria reserva_mp: "Reserva por vendas", "Dinheiro reservado",
--    "Dinheiro retirado" (o dinheiro continua no Mercado Pago) — automática.
--  * Reembolsos do ML (envio cancelado, tarifas, programa de proteção) e
--    "Cancelamento de liberação" passam a ser automáticos.
--  * Nome de cliente em "Reembolso Envio cancelado a <nome>" é retirado.
--  * reconcile_bank_transactions: concilia vários lançamentos de uma vez.
-- =====================================================================
alter table public.bank_transactions drop constraint bank_transactions_category_check;
alter table public.bank_transactions add constraint bank_transactions_category_check
  check (category in ('repasse_ml', 'reclamacao_ml', 'bonus_ml', 'recebimento', 'reserva_mp', 'pagamento', 'transferencia', 'tarifa', 'outro'));

-- nomes de clientes fora da descrição
update public.bank_transactions
   set description = regexp_replace(description, '^(Reembolso.*?Env[ií]o cancelado)\s+(a|para)\s+.*$', '\1 (cliente)', 'i')
 where description ~* '^Reembolso.*Env[ií]o cancelado\s+(a|para)\s+';

-- recategoriza o que já foi importado e ainda está para conferir
update public.bank_transactions set category = 'reserva_mp'
 where status = 'pendente' and description ~* '^(Reserva por vendas|Dinheiro reservado|Dinheiro retirado)';
update public.bank_transactions set category = 'reclamacao_ml'
 where status = 'pendente' and (description ~* '^Reembolso' or description ~* 'Programa de Prote');
update public.bank_transactions set category = 'repasse_ml'
 where status = 'pendente' and description ~* '^Cancelamento de libera';
update public.bank_transactions
   set status = 'conciliado', link_kind = 'automatico', reconciled_at = now()
 where status = 'pendente' and category in ('repasse_ml', 'reclamacao_ml', 'bonus_ml', 'recebimento', 'reserva_mp');

create or replace function public.import_bank_statement(p_account_id uuid, p_rows jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r jsonb; v_new int := 0; v_dup int := 0; v_auto boolean; v_id uuid;
begin
  if not public.is_staff() then raise exception 'Acesso negado.' using errcode = '42501'; end if;
  if not exists (select 1 from public.bank_accounts where id = p_account_id) then raise exception 'Conta não encontrada.' using errcode = 'P0002'; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then raise exception 'Extrato vazio.' using errcode = '22023'; end if;
  if jsonb_array_length(p_rows) > 20000 then raise exception 'Extrato grande demais (máx. 20.000 linhas).' using errcode = '22023'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    v_auto := r->>'category' in ('repasse_ml', 'reclamacao_ml', 'bonus_ml', 'recebimento', 'reserva_mp');
    insert into public.bank_transactions (account_id, fingerprint, posted_on, seq, description, reference, amount, balance_after, category,
      status, link_kind, reconciled_at, reconciled_by)
    values (p_account_id, r->>'fingerprint', (r->>'posted_on')::date, coalesce((r->>'seq')::int, 0), left(r->>'description', 300), nullif(left(r->>'reference', 60), ''),
      (r->>'amount')::numeric, (r->>'balance_after')::numeric, r->>'category',
      case when v_auto then 'conciliado' else 'pendente' end, case when v_auto then 'automatico' end,
      case when v_auto then now() end, case when v_auto then auth.uid() end)
    on conflict (account_id, fingerprint) do nothing
    returning id into v_id;
    if v_id is null then v_dup := v_dup + 1; else v_new := v_new + 1; end if;
    v_id := null;
  end loop;
  return jsonb_build_object('novos', v_new, 'repetidos', v_dup,
    'pendentes', (select count(*) from public.bank_transactions where account_id = p_account_id and status = 'pendente'));
end $$;

-- Em massa: automático (movimentação ML/Mercado Pago), ignorar ou despesa (uma despesa por lançamento).
create or replace function public.reconcile_bank_transactions(p_ids uuid[], p_kind text, p_description text default null,
  p_supplier_id uuid default null, p_notes text default null)
returns int language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_n int := 0;
begin
  if not public.is_staff() then raise exception 'Acesso negado.' using errcode = '42501'; end if;
  if p_kind not in ('automatico', 'ignorado', 'despesa') then raise exception 'Em massa só dá para: movimentação automática, ignorar ou despesa.' using errcode = '22023'; end if;
  if coalesce(array_length(p_ids, 1), 0) > 2000 then raise exception 'Selecione no máximo 2.000 lançamentos por vez.' using errcode = '22023'; end if;
  for v_id in select t.id from public.bank_transactions t where t.id = any(p_ids) and t.status = 'pendente' order by t.posted_on, t.seq loop
    perform public.reconcile_bank_transaction(v_id, p_kind, p_description => p_description, p_supplier_id => p_supplier_id, p_notes => p_notes);
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;
