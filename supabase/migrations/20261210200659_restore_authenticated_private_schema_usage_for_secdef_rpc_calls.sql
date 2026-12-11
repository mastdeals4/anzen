-- Restore schema traversal for explicitly granted SECURITY DEFINER RPCs in private.
-- This does NOT grant CREATE on the schema or table access to authenticated users.
-- Universal Document Bank backup tables remain protected by their table ACLs and RLS.
GRANT USAGE ON SCHEMA private TO authenticated;
