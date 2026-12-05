-- Harden the automatic stock-shortage reconciliation entry point.
-- It is intended to be called by SECURITY DEFINER trigger functions only.
-- The Sales Orders UI uses the existing role-checked reservation approval RPC.
REVOKE ALL ON FUNCTION public.reconcile_product_shortages(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reconcile_product_shortages(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.reconcile_product_shortages(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_product_shortages(uuid) TO postgres, service_role;

COMMENT ON FUNCTION public.reconcile_product_shortages(uuid) IS
  'Internal trigger-only FIFO shortage reconciliation. Direct client RPC execution is revoked to prevent bypassing the canonical reservation approval authorization checks.';
;
