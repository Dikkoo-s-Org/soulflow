-- 在独立经验库执行 setup.sql 和 research.sql 后按需启用，不迁移旧调研许可。
BEGIN;
CREATE TABLE IF NOT EXISTS public.souflow_planning_path (
  repo text NOT NULL,
  id text NOT NULL,
  generation integer NOT NULL CHECK (generation > 0),
  entry_version integer NOT NULL CHECK (entry_version > 0),
  action text NOT NULL CHECK (action IN ('authorize', 'revoke')),
  revision text NOT NULL CHECK (revision ~ '^[0-9a-f]{40}$'),
  path text NOT NULL CHECK (length(path) > 0),
  repository_id text NOT NULL CHECK (length(repository_id) > 0),
  PRIMARY KEY (repo, id, generation),
  FOREIGN KEY (repo, id, entry_version) REFERENCES public.souflow_experience (repo, id, version)
);
CREATE TABLE IF NOT EXISTS public.souflow_planning_use (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repo text NOT NULL, flow_id text NOT NULL, attempt_id text NOT NULL,
  phase text NOT NULL, artifact_id text NOT NULL, artifact_version integer NOT NULL CHECK (artifact_version > 0),
  state text NOT NULL CHECK (state IN ('matched', 'sent', 'skipped', 'adopted', 'discarded', 'unknown')),
  reason text, revision text, path text, plan_line integer, source_line integer, at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS souflow_planning_use_flow ON public.souflow_planning_use (repo, flow_id, event_id DESC);
CREATE INDEX IF NOT EXISTS souflow_planning_use_recent ON public.souflow_planning_use (repo, event_id DESC);
COMMIT;
