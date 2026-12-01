-- =====================================================================
-- 0020 · Conciliação bancária (extrato do Mercado Pago e outros)
--  * bank_accounts: contas (começa com "Mercado Pago").
--  * bank_transactions: lançamentos do extrato. Chave única por conta:
--    fingerprint (hash calculado no navegador a partir da linha original),
--    então reimportar o mesmo extrato não duplica.
--    Nome de quem pagou por PIX (cliente) não é guardado: a descrição
--    desses recebimentos é gravada sem o nome.
--  * Conciliar = dizer o que é cada lançamento:
--      pagamento_titulo  → cria a baixa (paga pela empresa) no título
--      baixa_existente   → liga a uma baixa que já estava lançada
--      despesa           → cria conta manual já paga (aluguel, correio…)
--      devolucao_socio   → cria a devolução na conta do sócio
--      aporte_socio      → cria o aporte na conta do sócio
--      automatico        → movimentação do Mercado Livre (repasse, reclamação…)
--      ignorado          → transferência entre contas etc.
--    Desfazer apaga só o que a conciliação criou.
-- =====================================================================
create table public.bank_accounts (
  id         uuid primary key default gen_random_uuid(),
  name       text not null unique check (length(btrim(name)) between 1 and 80),
  created_at timestamptz not null default now()
);
insert into public.bank_accounts (name) values ('Mercado Pago');

create table public.bank_transactions (
  id                  uuid primary key default gen_random_uuid(),
  account_id          uuid not null references public.bank_accounts (id) on delete restrict,
  fingerprint         text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  posted_on           date not null,
  seq                 int not null default 0,  -- ordem da linha no arquivo (para o saldo do dia)
  description         text not null check (length(description) <= 300),
  reference           text check (length(reference) <= 60),
  amount              numeric(14,2) not null check (amount <> 0),
  balance_after       numeric(14,2),
  category            text not null check (category in ('repasse_ml', 'reclamacao_ml', 'bonus_ml', 'recebimento', 'pagamento', 'transferencia', 'tarifa', 'outro')),
  status              text not null default 'pendente' check (status in ('pendente', 'conciliado', 'ignorado')),
  link_kind           text check (link_kind in ('pagamento_titulo', 'baixa_existente', 'despesa', 'devolucao_socio', 'aporte_socio', 'automatico', 'ignorado')),
  payment_id          uuid references public.payments (id) on delete set null,
  partner_movement_id uuid references public.partner_movements (id) on delete set null,
  payable_id          uuid references public.payables (id) on delete set null,
  notes               text check (length(notes) <= 300),
  reconciled_by       uuid references auth.users (id) on delete set null,
  reconciled_at       timestamptz,
  created_at          timestamptz not null default now(),
  unique (account_id, fingerprint),
  check ((status = 'pendente') = (link_kind is null))
);
create index bank_transactions_posted_idx on public.bank_transactions (account_id, posted_on, seq);
create unique index bank_transactions_payment_key on public.bank_transactions (payment_id) where payment_id is not null;
comment on table public.bank_transactions is 'Lançamentos do extrato bancário e sua conciliação.';

alter table public.bank_accounts enable row level security;
alter table public.bank_transactions enable row level security;
create policy "bank_accounts: equipe consulta" on public.bank_accounts for select to authenticated using ((select public.is_staff()));
create policy "bank_transactions: equipe consulta" on public.bank_transactions for select to authenticated using ((select public.is_staff()));
create trigger bank_transactions_audit after insert or update or delete on public.bank_transactions for each row execute function public.audit_row();

-- Importa linhas já tratadas. ML (repasse/reclamação/bônus) e recebimentos entram conciliados automaticamente.
create or replace function public.import_bank_statement(p_account_id uuid, p_rows jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r jsonb; v_new int := 0; v_dup int := 0; v_auto boolean; v_id uuid;
begin
  if not public.is_staff() then raise exception 'Acesso negado.' using errcode = '42501'; end if;
  if not exists (select 1 from public.bank_accounts where id = p_account_id) then raise exception 'Conta não encontrada.' using errcode = 'P0002'; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then raise exception 'Extrato vazio.' using errcode = '22023'; end if;
  if jsonb_array_length(p_rows) > 20000 then raise exception 'Extrato grande demais (máx. 20.000 linhas).' using errcode = '22023'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    v_auto := r->>'category' in ('repasse_ml', 'reclamacao_ml', 'bonus_ml', 'recebimento');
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

-- Concilia um lançamento.
create or replace function public.reconcile_bank_transaction(
  p_tx uuid, p_kind text, p_payable_id uuid default null, p_payment_id uuid default null,
  p_partner_id uuid default null, p_description text default null, p_supplier_id uuid default null, p_notes text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare t record; v_payment uuid; v_mov uuid; v_payable uuid; v_amt numeric; v_desc text;
begin
  if not public.is_staff() then raise exception 'Acesso negado.' using errcode = '42501'; end if;
  select * into t from public.bank_transactions where id = p_tx for update;
  if t.id is null then raise exception 'Lançamento não encontrado.' using errcode = 'P0002'; end if;
  if t.status <> 'pendente' then raise exception 'Este lançamento já foi conciliado. Desfaça antes de conciliar de novo.' using errcode = '23514'; end if;
  v_amt := abs(t.amount);
  v_desc := nullif(btrim(coalesce(p_description, '')), '');

  if p_kind in ('pagamento_titulo', 'baixa_existente', 'despesa', 'devolucao_socio') and t.amount > 0 then
    raise exception 'Este lançamento é uma entrada; só saídas pagam contas ou devolvem dinheiro.' using errcode = '23514';
  end if;
  if p_kind = 'aporte_socio' and t.amount < 0 then
    raise exception 'Aporte é uma entrada de dinheiro; este lançamento é uma saída.' using errcode = '23514';
  end if;

  if p_kind = 'pagamento_titulo' then
    if p_payable_id is null then raise exception 'Escolha o título.' using errcode = '22023'; end if;
    insert into public.payments (payable_id, paid_on, amount, payer, method, notes, created_by)
    values (p_payable_id, t.posted_on, v_amt, 'empresa', 'Extrato', left('Conciliado com o extrato: ' || t.description, 500), auth.uid())
    returning id into v_payment;
  elsif p_kind = 'baixa_existente' then
    if p_payment_id is null then raise exception 'Escolha a baixa.' using errcode = '22023'; end if;
    if not exists (select 1 from public.payments where id = p_payment_id and payer = 'empresa' and amount = v_amt) then
      raise exception 'A baixa escolhida precisa ser da empresa e ter o mesmo valor do extrato.' using errcode = '23514';
    end if;
    v_payment := p_payment_id;
  elsif p_kind = 'despesa' then
    insert into public.payables (origin, supplier_id, description, due_date, amount, notes, created_by)
    values ('manual', p_supplier_id, coalesce(v_desc, left(t.description, 300)), t.posted_on, v_amt, 'Lançada pela conciliação do extrato', auth.uid())
    returning id into v_payable;
    insert into public.payments (payable_id, paid_on, amount, payer, method, notes, created_by)
    values (v_payable, t.posted_on, v_amt, 'empresa', 'Extrato', 'Conciliado com o extrato', auth.uid())
    returning id into v_payment;
  elsif p_kind in ('devolucao_socio', 'aporte_socio') then
    if p_partner_id is null then raise exception 'Escolha o sócio.' using errcode = '22023'; end if;
    insert into public.partner_movements (partner_id, kind, moved_on, amount, description, created_by)
    values (p_partner_id, case when p_kind = 'aporte_socio' then 'aporte' else 'devolucao' end, t.posted_on, v_amt,
            left(coalesce(v_desc, 'Extrato: ' || t.description), 300), auth.uid())
    returning id into v_mov;
  elsif p_kind not in ('automatico', 'ignorado') then
    raise exception 'Tipo de conciliação inválido.' using errcode = '22023';
  end if;

  update public.bank_transactions set
    status = case when p_kind = 'ignorado' then 'ignorado' else 'conciliado' end, link_kind = p_kind,
    payment_id = v_payment, partner_movement_id = v_mov, payable_id = coalesce(v_payable, p_payable_id),
    notes = nullif(left(btrim(coalesce(p_notes, '')), 300), ''), reconciled_by = auth.uid(), reconciled_at = now()
  where id = p_tx;
end $$;

-- Desfaz: apaga só o que a conciliação criou.
create or replace function public.unreconcile_bank_transaction(p_tx uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare t record;
begin
  if not public.is_staff() then raise exception 'Acesso negado.' using errcode = '42501'; end if;
  select * into t from public.bank_transactions where id = p_tx for update;
  if t.id is null then raise exception 'Lançamento não encontrado.' using errcode = 'P0002'; end if;
  update public.bank_transactions set status = 'pendente', link_kind = null, payment_id = null, partner_movement_id = null,
    payable_id = null, notes = null, reconciled_by = null, reconciled_at = null where id = p_tx;
  if t.link_kind = 'pagamento_titulo' and t.payment_id is not null then
    delete from public.payments where id = t.payment_id;
  elsif t.link_kind = 'despesa' and t.payable_id is not null then
    delete from public.payables where id = t.payable_id;  -- leva a baixa junto
  elsif t.link_kind in ('devolucao_socio', 'aporte_socio') and t.partner_movement_id is not null then
    delete from public.partner_movements where id = t.partner_movement_id;
  end if;
end $$;

-- Se a baixa ou o lançamento do sócio for apagado por outro caminho (ex.: Estornar no título),
-- o lançamento do extrato volta para pendente.
create or replace function public.bank_tx_release_link()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'payments' then
    update public.bank_transactions set status = 'pendente', link_kind = null, payment_id = null, payable_id = null,
      partner_movement_id = null, notes = null, reconciled_by = null, reconciled_at = null
     where payment_id = old.id;
  else
    update public.bank_transactions set status = 'pendente', link_kind = null, payment_id = null, payable_id = null,
      partner_movement_id = null, notes = null, reconciled_by = null, reconciled_at = null
     where partner_movement_id = old.id;
  end if;
  return old;
end $$;
create trigger payments_release_bank_tx before delete on public.payments for each row execute function public.bank_tx_release_link();
create trigger partner_movements_release_bank_tx before delete on public.partner_movements for each row execute function public.bank_tx_release_link();
