-- 在独立的项目经验库中执行。应用只需该表的 SELECT 和 INSERT。
CREATE TABLE IF NOT EXISTS public.souflow_experience (
  repo text NOT NULL,
  id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  title text NOT NULL,
  category text NOT NULL,
  body text NOT NULL,
  source text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'withdrawn', 'rejected')),
  author text NOT NULL CHECK (author IN ('souflow', 'owner')),
  reason text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (repo, id, version)
);
