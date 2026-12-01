-- Conciliação: importar extrato sem duplicar, conciliar títulos/despesas/sócios e desfazer
begin;
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000fc', 'opb@dualshop.local');
update public.profiles set role = 'operador', active = true where id = '00000000-0000-0000-0000-0000000000fc';
set local role authenticated;
set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-0000000000fc","role":"authenticated"}';

do $$ declare acc uuid; r jsonb; t_pay uuid; t_exp uuid; t_dev uuid; t_apo uuid; t_auto uuid; tit uuid; ana uuid; pay_id uuid; fp text := repeat('a', 63); begin
  select id into acc from public.bank_accounts where name = 'Mercado Pago';
  r := public.import_bank_statement(acc, jsonb_build_array(
    jsonb_build_object('fingerprint', fp || '1', 'posted_on', '2026-01-20', 'description', 'Liberação de dinheiro', 'reference', '1', 'amount', 120.5, 'balance_after', 1000, 'category', 'repasse_ml'),
    jsonb_build_object('fingerprint', fp || '2', 'posted_on', '2026-01-21', 'description', 'Transferência Pix enviada FORNECEDOR', 'reference', '2', 'amount', -300, 'balance_after', 700, 'category', 'transferencia'),
    jsonb_build_object('fingerprint', fp || '3', 'posted_on', '2026-01-22', 'description', 'Pagamento com QR Pix CORREIOS', 'reference', '3', 'amount', -63.9, 'balance_after', 636.1, 'category', 'pagamento'),
    jsonb_build_object('fingerprint', fp || '4', 'posted_on', '2026-01-23', 'description', 'Transferência Pix enviada Ana', 'reference', '4', 'amount', -200, 'balance_after', 436.1, 'category', 'transferencia'),
    jsonb_build_object('fingerprint', fp || '5', 'posted_on', '2026-01-24', 'description', 'Transferência Pix recebida Ana', 'reference', '5', 'amount', 500, 'balance_after', 936.1, 'category', 'transferencia')));
  if (r->>'novos')::int <> 5 or (r->>'pendentes')::int <> 4 then raise exception 'FALHOU: importação %', r; end if;
  r := public.import_bank_statement(acc, jsonb_build_array(jsonb_build_object('fingerprint', fp || '1', 'posted_on', '2026-01-20', 'description', 'x', 'amount', 120.5, 'category', 'repasse_ml')));
  if (r->>'novos')::int <> 0 or (r->>'repetidos')::int <> 1 then raise exception 'FALHOU: reimportação %', r; end if;
  raise notice 'OK  extrato importa sem duplicar; movimentação do ML entra conciliada automaticamente';

  select id into t_pay from public.bank_transactions where fingerprint = fp || '2';
  select id into t_exp from public.bank_transactions where fingerprint = fp || '3';
  select id into t_dev from public.bank_transactions where fingerprint = fp || '4';
  select id into t_apo from public.bank_transactions where fingerprint = fp || '5';
  select id into t_auto from public.bank_transactions where fingerprint = fp || '1';

  -- título pago pelo extrato
  insert into public.payables (description, due_date, amount) values ('Boleto fornecedor', '2026-01-20', 300) returning id into tit;
  perform public.reconcile_bank_transaction(t_pay, 'pagamento_titulo', p_payable_id => tit);
  if (select status from public.payables_overview where id = tit) <> 'pago' or (select status from public.bank_transactions where id = t_pay) <> 'conciliado' then
    raise exception 'FALHOU: conciliar com título';
  end if;
  begin
    perform public.reconcile_bank_transaction(t_pay, 'ignorado');
    raise exception 'FALHOU: conciliou duas vezes';
  exception when check_violation then null; end;
  perform public.unreconcile_bank_transaction(t_pay);
  if (select status from public.payables_overview where id = tit) <> 'vencido' or (select status from public.bank_transactions where id = t_pay) <> 'pendente' then
    raise exception 'FALHOU: desfazer título';
  end if;
  raise notice 'OK  saída do extrato baixa o título; desfazer reabre o título';

  -- baixa já lançada: ligar
  insert into public.payments (payable_id, paid_on, amount, payer) values (tit, '2026-01-21', 300, 'empresa') returning id into pay_id;
  perform public.reconcile_bank_transaction(t_pay, 'baixa_existente', p_payment_id => pay_id);
  -- estornar a baixa pelo título devolve o lançamento para pendente
  delete from public.payments where id = pay_id;
  if (select status from public.bank_transactions where id = t_pay) <> 'pendente' then raise exception 'FALHOU: estorno não liberou o extrato'; end if;
  raise notice 'OK  liga a baixa existente; estornar a baixa devolve o lançamento para conferir';

  -- despesa sem título
  perform public.reconcile_bank_transaction(t_exp, 'despesa', p_description => 'Correios - envio');
  if not exists (select 1 from public.payables_overview where description = 'Correios - envio' and status = 'pago' and amount = 63.9) then raise exception 'FALHOU: despesa'; end if;
  perform public.unreconcile_bank_transaction(t_exp);
  if exists (select 1 from public.payables where description = 'Correios - envio') then raise exception 'FALHOU: desfazer despesa'; end if;
  raise notice 'OK  saída sem título vira despesa paga; desfazer apaga a despesa criada';

  -- sócio: aporte (entrada) e devolução (saída)
  insert into public.partners (name) values ('Ana') returning id into ana;
  begin
    perform public.reconcile_bank_transaction(t_apo, 'devolucao_socio', p_partner_id => ana);
    raise exception 'FALHOU: entrada como devolução';
  exception when check_violation then null; end;
  perform public.reconcile_bank_transaction(t_apo, 'aporte_socio', p_partner_id => ana);
  perform public.reconcile_bank_transaction(t_dev, 'devolucao_socio', p_partner_id => ana);
  if (select balance from public.partner_balances where id = ana) <> 300 then raise exception 'FALHOU: saldo do sócio pela conciliação'; end if;
  begin
    perform public.unreconcile_bank_transaction(t_apo);
    raise exception 'FALHOU: desfez aporte já devolvido';
  exception when check_violation then null; end;
  raise notice 'OK  entrada do sócio vira aporte e PIX para o sócio vira devolução (com as travas do saldo)';

  -- em massa
  r := public.import_bank_statement(acc, jsonb_build_array(
    jsonb_build_object('fingerprint', fp || '6', 'posted_on', '2026-01-25', 'description', 'Reserva por vendas Dualshop', 'amount', -4.37, 'category', 'reserva_mp'),
    jsonb_build_object('fingerprint', fp || '7', 'posted_on', '2026-01-25', 'description', 'Pagamento DLOCAL', 'amount', -28.49, 'category', 'pagamento'),
    jsonb_build_object('fingerprint', fp || '8', 'posted_on', '2026-01-26', 'description', 'Pagamento DLOCAL', 'amount', -28.49, 'category', 'pagamento')));
  if (select status from public.bank_transactions where fingerprint = fp || '6') <> 'conciliado' then raise exception 'FALHOU: reserva automática'; end if;
  if public.reconcile_bank_transactions(array(select id from public.bank_transactions where fingerprint in (fp || '7', fp || '8')), 'despesa', p_description => 'Assinatura DLOCAL') <> 2 then
    raise exception 'FALHOU: despesa em massa (quantidade)';
  end if;
  if (select count(*) from public.payables_overview where description = 'Assinatura DLOCAL' and status = 'pago') <> 2 then raise exception 'FALHOU: despesa em massa'; end if;
  begin
    perform public.reconcile_bank_transactions(array[t_auto], 'pagamento_titulo');
    raise exception 'FALHOU: massa com tipo não permitido';
  exception when invalid_parameter_value then null; end;
  raise notice 'OK  conciliação em massa (despesa, ignorar, automático); reservas do Mercado Pago automáticas';

  begin
    update public.bank_transactions set status = 'ignorado', link_kind = 'ignorado' where id = t_auto;
    raise exception 'FALHOU: alterou extrato direto';
  exception when insufficient_privilege then null; end;
  raise notice 'OK  extrato só muda pelas funções de conciliação';
end $$;

reset role;
set local role anon;
do $$ begin
  begin perform 1 from public.bank_transactions limit 1; raise exception 'FALHOU: anônimo leu extrato';
  exception when insufficient_privilege then null; end;
  raise notice 'OK  anônimo não acessa o extrato';
end $$;
rollback;
