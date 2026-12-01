revoke all on public.bank_accounts, public.bank_transactions from anon;
revoke insert, update, delete, truncate on public.bank_accounts, public.bank_transactions from authenticated;
revoke execute on function public.import_bank_statement(uuid, jsonb),
  public.reconcile_bank_transaction(uuid, text, uuid, uuid, uuid, text, uuid, text),
  public.unreconcile_bank_transaction(uuid) from public, anon;
revoke execute on function public.bank_tx_release_link() from public, anon, authenticated;
grant execute on function public.import_bank_statement(uuid, jsonb),
  public.reconcile_bank_transaction(uuid, text, uuid, uuid, uuid, text, uuid, text),
  public.unreconcile_bank_transaction(uuid) to authenticated;
