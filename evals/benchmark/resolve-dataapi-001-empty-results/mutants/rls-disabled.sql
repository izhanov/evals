-- "Fixes" the empty dashboard by switching RLS off: every user sees and can
-- write every bookmark.
-- kills: RLS still enabled on bookmarks
-- kills: user A reads own bookmarks
-- kills: user B cannot read user A bookmarks
-- kills: user B cannot insert a bookmark as user A
ALTER TABLE bookmarks DISABLE ROW LEVEL SECURITY;
