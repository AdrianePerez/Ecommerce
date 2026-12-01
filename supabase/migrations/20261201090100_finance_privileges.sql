-- 0019b · Privilégios do financeiro
revoke all on public.partners, public.payables, public.payments, public.partner_movements, public.payables_overview, public.partner_balances from anon;
revoke delete, truncate on public.partners, public.payables from authenticated;
revoke update, truncate on public.payments, public.partner_movements from authenticated;
revoke execute on function public.create_invoice_payables(uuid, jsonb, date), public.payable_paid(uuid) from public, anon;
grant execute on function public.create_invoice_payables(uuid, jsonb, date), public.payable_paid(uuid) to authenticated;
revoke execute on function public.payable_guard(), public.payment_before(), public.payment_after(), public.partner_movement_guard(), public.partner_movement_delete_guard() from public, anon, authenticated;
