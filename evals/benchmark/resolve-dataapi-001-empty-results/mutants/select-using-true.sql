-- Restores reads with a permissive SELECT policy: rows show up again, but
-- every signed-in user sees everyone's bookmarks.
-- kills: user A reads own bookmarks
-- kills: user B cannot read user A bookmarks
CREATE POLICY "anyone signed in reads bookmarks" ON bookmarks
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "users insert own bookmarks" ON bookmarks
  FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid());
