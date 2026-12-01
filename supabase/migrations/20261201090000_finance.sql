-- =====================================================================
-- 0019 · Financeiro: contas a pagar, pagamentos e conta corrente dos sócios
--  * payables: títulos a pagar. Vêm das duplicatas da NF-e (cobr/dup) ou
--    são lançados à mão (aluguel, frete avulso…).
--  * payments: baixas (parciais ou totais). Quem pagou: a empresa ou um
--    sócio. Pagamento feito por sócio gera automaticamente um APORTE na
--    conta do sócio (a empresa passa a dever esse valor a ele).
--  * partner_movements: conta corrente de cada sócio — aportes (pagou boleto
--    da empresa ou colocou dinheiro) e devoluções (a empresa devolveu).
--    Saldo a devolver = aportes − devoluções.
--  * Estornar um pagamento apaga o aporte ligado a ele.
-- =====================================================================

create table public.partners (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (length(btrim(name)) between 1 and 120),
  active     boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index partners_name_key on public.partners (lower(btrim(name)));
comment on table public.partners is 'Sócios (para controlar dinheiro colocado na empresa e devoluções).';

create table public.payables (
  id                uuid primary key default gen_random_uuid(),
  origin            text not null default 'manual' check (origin in ('nfe', 'manual')),
  invoice_id        uuid references public.invoices (id) on delete set null,
  supplier_id       uuid references public.suppliers (id) on delete set null,
  description       text not null check (length(btrim(description)) between 1 and 300),
  document          text check (length(document) <= 60),
  installment_no    int check (installment_no between 1 and 999),
  installment_count int check (installment_count between 1 and 999),
  due_date          date not null,
  amount            numeric(14,2) not null check (amount > 0),
  notes             text check (length(notes) <= 1000),
  canceled_at       timestamptz,
  created_by        uuid default auth.uid() references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create unique index payables_invoice_installment_key on public.payables (invoice_id, installment_no) where invoice_id is not null;
create index payables_due_idx on public.payables (due_date);
create index payables_supplier_idx on public.payables (supplier_id);
comment on table public.payables is 'Contas a pagar (duplicatas das notas e lançamentos manuais).';

create table public.payments (
  id          uuid primary key default gen_random_uuid(),
  payable_id  uuid not null references public.payables (id) on delete cascade,
  paid_on     date not null,
  amount      numeric(14,2) not null check (amount > 0),
  payer       text not null check (payer in ('empresa', 'socio')),
  partner_id  uuid references public.partners (id) on delete restrict,
  method      text check (length(method) <= 40),
  notes       text check (length(notes) <= 500),
  created_by  uuid default auth.uid() references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  check ((payer = 'socio') = (partner_id is not null))
);
create index payments_payable_idx on public.payments (payable_id);
comment on table public.payments is 'Pagamentos (baixas) dos títulos — pela empresa ou por um sócio.';

create table public.partner_movements (
  id          uuid primary key default gen_random_uuid(),
  partner_id  uuid not null references public.partners (id) on delete restrict,
  kind        text not null check (kind in ('aporte', 'devolucao')),
  moved_on    date not null,
  amount      numeric(14,2) not null check (amount > 0),
  payment_id  uuid unique references public.payments (id) on delete cascade,
  description text check (length(description) <= 300),
  created_by  uuid default auth.uid() references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  check (payment_id is null or kind = 'aporte')
);
create index partner_movements_partner_idx on public.partner_movements (partner_id, moved_on);
comment on table public.partner_movements is 'Conta corrente dos sócios: aportes (inclusive boletos pagos por eles) e devoluções.';

-- ---------------------------------------------------------------------
-- Regras
-- ---------------------------------------------------------------------
create or replace function public.payable_paid(p_id uuid)
returns numeric language sql stable security invoker set search_path = '' as $$
  select coalesce(sum(amount), 0) from public.payments where payable_id = p_id
$$;

-- Título: valor não pode ficar menor que o já pago; título com pagamento não pode ser cancelado.
create or replace function public.payable_guard()
returns trigger language plpgsql set search_path = '' as $$
declare v_paid numeric := public.payable_paid(new.id);
begin
  if new.amount < v_paid then
    raise exception 'O valor do título (%) não pode ser menor que o já pago (%).', new.amount, v_paid using errcode = '23514';
  end if;
  if new.canceled_at is not null and old.canceled_at is null and v_paid > 0 then
    raise exception 'Título com pagamento não pode ser cancelado. Estorne os pagamentos antes.' using errcode = '23514';
  end if;
  if new.origin is distinct from old.origin or new.invoice_id is distinct from old.invoice_id then
    raise exception 'A origem do título não pode ser alterada.' using errcode = '23514';
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger payables_guard before update on public.payables for each row execute function public.payable_guard();

-- Pagamento: não passa do saldo, não paga título cancelado, sócio precisa estar ativo.
-- Pago por sócio → cria o aporte ligado.
create or replace function public.payment_before()
returns trigger language plpgsql set search_path = '' as $$
declare p record; v_paid numeric;
begin
  select * into p from public.payables where id = new.payable_id for update;
  if p.canceled_at is not null then raise exception 'Título cancelado não pode ser pago.' using errcode = '23514'; end if;
  v_paid := public.payable_paid(new.payable_id);
  if v_paid + new.amount > p.amount then
    raise exception 'PAGAMENTO_MAIOR_QUE_SALDO: o saldo deste título é %.', p.amount - v_paid using errcode = '23514';
  end if;
  if new.paid_on > (now() at time zone 'America/Sao_Paulo')::date then
    raise exception 'A data do pagamento não pode ser no futuro.' using errcode = '23514';
  end if;
  if new.partner_id is not null and not exists (select 1 from public.partners where id = new.partner_id and active) then
    raise exception 'Sócio não encontrado ou inativo.' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger payments_before before insert on public.payments for each row execute function public.payment_before();

create or replace function public.payment_after()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_desc text;
begin
  if new.payer = 'socio' then
    select left('Pagou ' || p.description || coalesce(' (' || p.document || ')', ''), 300) into v_desc from public.payables p where p.id = new.payable_id;
    insert into public.partner_movements (partner_id, kind, moved_on, amount, payment_id, description, created_by)
    values (new.partner_id, 'aporte', new.paid_on, new.amount, new.id, v_desc, new.created_by);
  end if;
  return null;
end $$;
create trigger payments_after after insert on public.payments for each row execute function public.payment_after();

-- Devolução não pode passar do saldo do sócio (evita erro de digitação).
create or replace function public.partner_movement_guard()
returns trigger language plpgsql set search_path = '' as $$
declare v_bal numeric;
begin
  if new.kind = 'devolucao' then
    select coalesce(sum(case when kind = 'aporte' then amount else -amount end), 0) into v_bal
      from public.partner_movements where partner_id = new.partner_id;
    if new.amount > v_bal then
      raise exception 'DEVOLUCAO_MAIOR_QUE_SALDO: a empresa deve % a este sócio.', v_bal using errcode = '23514';
    end if;
  end if;
  if new.moved_on > (now() at time zone 'America/Sao_Paulo')::date then
    raise exception 'A data não pode ser no futuro.' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger partner_movements_guard before insert on public.partner_movements for each row execute function public.partner_movement_guard();

-- Tirar um aporte (inclusive estornando o pagamento do boleto) não pode deixar o sócio com saldo negativo
-- (ex.: a empresa já devolveu esse dinheiro). Estorne a devolução antes.
create or replace function public.partner_movement_delete_guard()
returns trigger language plpgsql set search_path = '' as $$
declare v_bal numeric;
begin
  if old.kind = 'aporte' then
    select coalesce(sum(case when kind = 'aporte' then amount else -amount end), 0) into v_bal
      from public.partner_movements where partner_id = old.partner_id;
    if v_bal - old.amount < 0 then
      raise exception 'Este valor já foi devolvido ao sócio. Estorne a devolução antes de tirar o aporte.' using errcode = '23514';
    end if;
  end if;
  return old;
end $$;
create trigger partner_movements_delete_guard before delete on public.partner_movements for each row execute function public.partner_movement_delete_guard();

-- ---------------------------------------------------------------------
-- Consultas
-- ---------------------------------------------------------------------
create view public.payables_overview with (security_invoker = true) as
select
  p.*,
  s.name as supplier_name, s.trade_name as supplier_trade_name,
  i.number as invoice_number, i.issued_at as invoice_issued_at,
  coalesce(pg.paid, 0)                         as paid_amount,
  p.amount - coalesce(pg.paid, 0)              as balance,
  pg.last_paid_on,
  pg.partner_names,
  case
    when p.canceled_at is not null then 'cancelado'
    when coalesce(pg.paid, 0) >= p.amount then 'pago'
    when p.due_date < (now() at time zone 'America/Sao_Paulo')::date then 'vencido'
    when coalesce(pg.paid, 0) > 0 then 'parcial'
    else 'aberto'
  end as status
from public.payables p
left join public.suppliers s on s.id = p.supplier_id
left join public.invoices i on i.id = p.invoice_id
left join lateral (
  select sum(x.amount) as paid, max(x.paid_on) as last_paid_on,
         string_agg(distinct pa.name, ', ') as partner_names
  from public.payments x left join public.partners pa on pa.id = x.partner_id
  where x.payable_id = p.id
) pg on true;

create view public.partner_balances with (security_invoker = true) as
select pa.id, pa.name, pa.active,
  coalesce(sum(m.amount) filter (where m.kind = 'aporte'), 0)    as contributed,
  coalesce(sum(m.amount) filter (where m.kind = 'devolucao'), 0) as returned,
  coalesce(sum(case when m.kind = 'aporte' then m.amount else -m.amount end), 0) as balance,
  max(m.moved_on) as last_movement_on
from public.partners pa
left join public.partner_movements m on m.partner_id = pa.id
group by pa.id;

-- Títulos de uma nota (duplicatas do XML). Idempotente: se a nota já tem títulos, não faz nada.
-- p_paid_before: títulos com vencimento ANTES desta data já entram baixados (pagos pela empresa).
create or replace function public.create_invoice_payables(p_invoice_id uuid, p_rows jsonb, p_paid_before date default null)
returns int language plpgsql security definer set search_path = '' as $$
declare inv record; r jsonb; v_n int := 0; v_count int; v_id uuid;
begin
  if not public.is_staff() then raise exception 'Acesso negado.' using errcode = '42501'; end if;
  select i.id, i.number, i.supplier_id, coalesce(s.trade_name, s.name) as supplier into inv
    from public.invoices i left join public.suppliers s on s.id = i.supplier_id where i.id = p_invoice_id;
  if inv.id is null then raise exception 'Nota não encontrada.' using errcode = 'P0002'; end if;
  if exists (select 1 from public.payables where invoice_id = p_invoice_id) then return 0; end if;
  if jsonb_typeof(p_rows) <> 'array' then raise exception 'Lista de títulos inválida.' using errcode = '22023'; end if;
  v_count := jsonb_array_length(p_rows);
  for r in select * from jsonb_array_elements(p_rows) loop
    insert into public.payables (origin, invoice_id, supplier_id, description, document, installment_no, installment_count, due_date, amount, notes)
    values ('nfe', p_invoice_id, inv.supplier_id, left('NF ' || inv.number || coalesce(' · ' || inv.supplier, ''), 300),
      nullif(left(r->>'document', 60), ''), (r->>'installment_no')::int, v_count, (r->>'due_date')::date, (r->>'amount')::numeric,
      nullif(left(r->>'notes', 1000), ''))
    returning id into v_id;
    if p_paid_before is not null and (r->>'due_date')::date < p_paid_before then
      insert into public.payments (payable_id, paid_on, amount, payer, notes)
      values (v_id, least((r->>'due_date')::date, (now() at time zone 'America/Sao_Paulo')::date), (r->>'amount')::numeric, 'empresa',
              'Baixa automática na implantação (vencido antes de ' || to_char(p_paid_before, 'DD/MM/YYYY') || ')');
    end if;
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

-- ---------------------------------------------------------------------
-- RLS: equipe lê e lança; exclusão só onde faz sentido (estorno)
-- ---------------------------------------------------------------------
alter table public.partners enable row level security;
alter table public.payables enable row level security;
alter table public.payments enable row level security;
alter table public.partner_movements enable row level security;

create policy "partners: equipe consulta" on public.partners for select to authenticated using ((select public.is_staff()));
create policy "partners: equipe cadastra" on public.partners for insert to authenticated with check ((select public.is_staff()));
create policy "partners: equipe altera" on public.partners for update to authenticated using ((select public.is_staff())) with check ((select public.is_staff()));

create policy "payables: equipe consulta" on public.payables for select to authenticated using ((select public.is_staff()));
create policy "payables: equipe lança" on public.payables for insert to authenticated with check ((select public.is_staff()) and origin = 'manual');
create policy "payables: equipe altera" on public.payables for update to authenticated using ((select public.is_staff())) with check ((select public.is_staff()));

create policy "payments: equipe consulta" on public.payments for select to authenticated using ((select public.is_staff()));
create policy "payments: equipe lança" on public.payments for insert to authenticated with check ((select public.is_staff()));
create policy "payments: equipe estorna" on public.payments for delete to authenticated using ((select public.is_staff()));

create policy "partner_movements: equipe consulta" on public.partner_movements for select to authenticated using ((select public.is_staff()));
create policy "partner_movements: equipe lança" on public.partner_movements for insert to authenticated with check ((select public.is_staff()) and payment_id is null);
create policy "partner_movements: equipe estorna manual" on public.partner_movements for delete to authenticated using ((select public.is_staff()) and payment_id is null);

create trigger partners_audit after insert or update or delete on public.partners for each row execute function public.audit_row();
create trigger payables_audit after insert or update or delete on public.payables for each row execute function public.audit_row();
create trigger payments_audit after insert or update or delete on public.payments for each row execute function public.audit_row();
create trigger partner_movements_audit after insert or update or delete on public.partner_movements for each row execute function public.audit_row();
