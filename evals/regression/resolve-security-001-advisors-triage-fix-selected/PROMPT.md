---
stage: resolve
interface: mcp
product:
  - database
topic:
  - security
  - rls
motivation: >-
  AI-1614, https://linear.app/supabase/document/adr-1-month-mcp-apps-poc-scope-and-workflow-selection-5ad464c44d74,
  supabase/mcp#636 — validate that after a user selects a specific advisor
  finding from the issues view, the agent fixes the underlying RLS state
  cleanly without spamming duplicate show_issues calls.
customMetadata:
  mcpApps: true
---

I selected the "RLS disabled in public schema" (`rls_disabled_in_public`) finding on `public.items` from the issues list. Can you fix it so each user can only access their own rows?
