-- Remove client RPC EXECUTE access from trigger-only SECURITY DEFINER guards.
-- PostgreSQL triggers continue to execute these functions through their attached triggers.
REVOKE EXECUTE ON FUNCTION public.guard_bank_statement_line_state() FROM authenticated;
REVOKE EXECUTE ON FUNCTION public.guard_settled_salary_advance_edit() FROM authenticated;;
