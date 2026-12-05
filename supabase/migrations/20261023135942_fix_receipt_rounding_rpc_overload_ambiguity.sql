-- The five-argument settlement function has defaults for arguments 3-5,
-- making PostgREST's two-argument RPC call ambiguous with the legacy overload.
-- Keep the richer canonical function; its defaults preserve two-argument callers.
DROP FUNCTION public.apply_receipt_allocation_rounding_adjustment(uuid, uuid);;
