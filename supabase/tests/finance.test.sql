-- Financeiro: títulos da nota, pagamentos (empresa/sócio), devolução ao sócio e travas
begin;
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000fb', 'opf@dualshop.local');
update public.profiles set role = 'operador', active = true where id = '00000000-0000-0000-0000-0000000000fb';
set local role authenticated;
set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-0000000000fb","role":"authenticated"}';

create temp table _f (k text primary key, v uuid) on commit drop;
insert into _f select 'nf', public.import_invoice($j${
  "invoice": {"access_key":"42261012345678000199550010000009041000000085","number":"904","series":"1","model":"55",
    "issued_at":"2026-10-01T10:00:00-03:00","purpose":1,"issuer_cnpj":"12345678000199",
    "issuer_name":"FORNECEDOR FIN LTDA","totals":{"products":300,"ipi":0,"invoice":300}},
  "items": [{"item_number":1,"supplier_code":"FIN01","description":"MOCHILA FIN","unit_com":"UN","qty_com":3,"unit_price_com":100,
     "total_products":300,"conversion_factor":1,"action":"create"}]}$j$::jsonb);

do $$ declare nf uuid := (select v from _f where k = 'nf'); n int; t1 uuid; t2 uuid; t3 uuid; ana uuid; pay uuid; r record; begin
  -- duplicatas: 2 parcelas; a 1ª venceu antes da data de corte → já entra paga
  n := public.create_invoice_payables(nf, '[{"installment_no":1,"document":"904-001","due_date":"2026-10-31","amount":150},
                                           {"installment_no":2,"document":"904-002","due_date":"2099-11-30","amount":150}]'::jsonb, '2026-11-15');
  if n <> 2 or public.create_invoice_payables(nf, '[]'::jsonb) <> 0 then raise exception 'FALHOU: criação/idempotência dos títulos'; end if;
  select id into t1 from public.payables where invoice_id = nf and installment_no = 1;
  select id into t2 from public.payables where invoice_id = nf and installment_no = 2;
  if (select status from public.payables_overview where id = t1) <> 'pago' or (select status from public.payables_overview where id = t2) <> 'aberto'
     or (select installment_count from public.payables where id = t2) <> 2 then raise exception 'FALHOU: status inicial dos títulos'; end if;
  raise notice 'OK  duplicatas da nota viram títulos (vencidas antes do corte já entram pagas; sem duplicar)';

  -- sócia paga parte do boleto → aporte automático
  insert into public.partners (name) values ('Ana') returning id into ana;
  insert into public.payments (payable_id, paid_on, amount, payer, partner_id) values (t2, current_date, 100, 'socio', ana) returning id into pay;
  select * into r from public.payables_overview where id = t2;
  if r.status <> 'parcial' or r.balance <> 50 or r.partner_names <> 'Ana' then raise exception 'FALHOU: pagamento parcial % %', r.status, r.balance; end if;
  if (select balance from public.partner_balances where id = ana) <> 100 then raise exception 'FALHOU: aporte automático do sócio'; end if;
  raise notice 'OK  pagamento feito pelo sócio vira aporte (empresa passa a dever a ele)';

  begin
    insert into public.payments (payable_id, paid_on, amount, payer) values (t2, current_date, 60, 'empresa');
    raise exception 'FALHOU: pagou mais que o saldo';
  exception when check_violation then null; end;
  insert into public.payments (payable_id, paid_on, amount, payer) values (t2, current_date, 50, 'empresa');
  if (select status from public.payables_overview where id = t2) <> 'pago' then raise exception 'FALHOU: quitação'; end if;
  raise notice 'OK  não paga acima do saldo; quitação muda para pago';

  -- devolução ao sócio
  begin
    insert into public.partner_movements (partner_id, kind, moved_on, amount) values (ana, 'devolucao', current_date, 150);
    raise exception 'FALHOU: devolveu mais que o saldo';
  exception when check_violation then null; end;
  insert into public.partner_movements (partner_id, kind, moved_on, amount) values (ana, 'devolucao', current_date, 60);
  if (select balance from public.partner_balances where id = ana) <> 40 then raise exception 'FALHOU: saldo após devolução'; end if;
  raise notice 'OK  devolução abate o saldo do sócio e não passa do que a empresa deve';

  -- estornar o pagamento do sócio com parte já devolvida: bloqueia
  begin
    delete from public.payments where id = pay;
    raise exception 'FALHOU: estornou aporte já devolvido';
  exception when check_violation then null; end;
  delete from public.partner_movements where partner_id = ana and kind = 'devolucao';
  delete from public.payments where id = pay;
  if exists (select 1 from public.partner_movements where partner_id = ana) or (select balance from public.payables_overview where id = t2) <> 100 then
    raise exception 'FALHOU: estorno do pagamento do sócio';
  end if;
  raise notice 'OK  estornar pagamento do sócio apaga o aporte (bloqueado se já devolvido)';

  -- títulos manuais e travas
  insert into public.payables (description, due_date, amount) values ('Aluguel dezembro', '2026-12-10', 1200) returning id into t3;
  begin
    insert into public.payables (origin, description, due_date, amount) values ('nfe', 'Falso', current_date, 10);
    raise exception 'FALHOU: título de nota lançado à mão';
  exception when insufficient_privilege then null; end;
  begin
    update public.payables set amount = 40 where id = t2;
    raise exception 'FALHOU: valor menor que o pago';
  exception when check_violation then null; end;
  begin
    update public.payables set canceled_at = now() where id = t2;
    raise exception 'FALHOU: cancelou título com pagamento';
  exception when check_violation then null; end;
  update public.payables set canceled_at = now() where id = t3;
  begin
    insert into public.payments (payable_id, paid_on, amount, payer) values (t3, current_date, 10, 'empresa');
    raise exception 'FALHOU: pagou título cancelado';
  exception when check_violation then null; end;
  begin
    insert into public.payments (payable_id, paid_on, amount, payer) values (t2, current_date + 5, 10, 'empresa');
    raise exception 'FALHOU: pagamento no futuro';
  exception when check_violation then null; end;
  begin
    delete from public.payables where id = t3;
    raise exception 'FALHOU: apagou título';
  exception when insufficient_privilege then null; end;
  raise notice 'OK  travas: título de nota só pela importação, valor ≥ pago, cancelar/pagar cancelado, data futura, sem exclusão';
end $$;

reset role;
set local role anon;
do $$ begin
  begin perform 1 from public.payables limit 1; raise exception 'FALHOU: anônimo leu títulos';
  exception when insufficient_privilege then null; end;
  begin perform 1 from public.partner_balances limit 1; raise exception 'FALHOU: anônimo leu sócios';
  exception when insufficient_privilege then null; end;
  raise notice 'OK  anônimo não acessa o financeiro';
end $$;
rollback;
