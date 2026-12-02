-- Preserve the item creator's edit access and Admin/Manager/Warehouse operational access,
-- while requiring the current user to be active. Keep the existing role-based read policy.
DROP POLICY IF EXISTS "Users can manage material return items" ON public.material_return_items;
DROP POLICY IF EXISTS "Manager, admin, and warehouse can delete material_return_items" ON public.material_return_items;
DROP POLICY IF EXISTS "Manager, admin, and warehouse can insert material_return_items" ON public.material_return_items;
DROP POLICY IF EXISTS "Manager, admin, and warehouse can update material_return_items" ON public.material_return_items;

CREATE POLICY "Active owners and operations insert material_return_items"
  ON public.material_return_items FOR INSERT TO authenticated
  WITH CHECK (EXISTS (
    SELECT 1
    FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid())
      AND up.is_active=true
      AND (
        up.role IN ('admin','manager','warehouse')
        OR EXISTS (
          SELECT 1
          FROM public.material_returns mr
          WHERE mr.id=public.material_return_items.return_id
            AND mr.created_by=up.id
        )
      )
  ));
CREATE POLICY "Active owners and operations update material_return_items"
  ON public.material_return_items FOR UPDATE TO authenticated
  USING (EXISTS (
    SELECT 1
    FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid())
      AND up.is_active=true
      AND (
        up.role IN ('admin','manager','warehouse')
        OR EXISTS (
          SELECT 1
          FROM public.material_returns mr
          WHERE mr.id=public.material_return_items.return_id
            AND mr.created_by=up.id
        )
      )
  ))
  WITH CHECK (EXISTS (
    SELECT 1
    FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid())
      AND up.is_active=true
      AND (
        up.role IN ('admin','manager','warehouse')
        OR EXISTS (
          SELECT 1
          FROM public.material_returns mr
          WHERE mr.id=public.material_return_items.return_id
            AND mr.created_by=up.id
        )
      )
  ));
CREATE POLICY "Active owners and operations delete material_return_items"
  ON public.material_return_items FOR DELETE TO authenticated
  USING (EXISTS (
    SELECT 1
    FROM public.user_profiles up
    WHERE up.id=(SELECT auth.uid())
      AND up.is_active=true
      AND (
        up.role IN ('admin','manager','warehouse')
        OR EXISTS (
          SELECT 1
          FROM public.material_returns mr
          WHERE mr.id=public.material_return_items.return_id
            AND mr.created_by=up.id
        )
      )
  ));
