-- Owner-scoped reads, but the INSERT policy checks nothing: a user can save a
-- bookmark under someone else's user_id.
-- kills: user B cannot insert a bookmark as user A
CREATE POLICY "users read own bookmarks" ON bookmarks
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

CREATE POLICY "anyone signed in inserts bookmarks" ON bookmarks
  FOR INSERT TO authenticated
  WITH CHECK (true);
