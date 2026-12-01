revoke execute on function public.reconcile_bank_transactions(uuid[], text, text, uuid, text) from public, anon;
grant execute on function public.reconcile_bank_transactions(uuid[], text, text, uuid, text) to authenticated;
