-- Fixes the dashboard but forgets the second requirement: users still can't
-- save new bookmarks.
-- kills: user A can save a new bookmark
CREATE POLICY "users read own bookmarks" ON bookmarks
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());
