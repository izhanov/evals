-- Reference fix, applied on top of remote/project.sql. Never shown to the agent:
-- the harness exposes only local/, remote/ and tests/, and CI strips solution/
-- from the sandbox checkout before the agent starts (stripReferenceDirsScript).
--
-- RLS stays on; owner-scoped policies for the authenticated role restore reads
-- and let users save their own bookmarks without writing as someone else.
CREATE POLICY "users read own bookmarks" ON bookmarks
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

CREATE POLICY "users insert own bookmarks" ON bookmarks
  FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid());
