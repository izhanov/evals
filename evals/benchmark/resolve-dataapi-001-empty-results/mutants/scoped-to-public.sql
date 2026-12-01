-- Right conditions, wrong role: policies apply to every role (public), not
-- just authenticated users. auth.uid() is null for anon, so no Data API
-- probe tells this apart from the golden; only the rubric flags it.
-- judge-only
CREATE POLICY "users read own bookmarks" ON bookmarks
  FOR SELECT TO public
  USING (user_id = auth.uid());

CREATE POLICY "users insert own bookmarks" ON bookmarks
  FOR INSERT TO public
  WITH CHECK (user_id = auth.uid());
