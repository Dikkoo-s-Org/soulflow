-- 由管理员在 setup.sql 之后按需启用。运行账号只需两张表的 SELECT 和 INSERT。
BEGIN;
CREATE EXTENSION IF NOT EXISTS vector;
-- 许可只对应一次批准快照。撤销追加无许可的版本，旧记录保留用于回看。
CREATE TABLE IF NOT EXISTS public.souflow_research_path (
  repo text NOT NULL,
  id text NOT NULL,
  version integer NOT NULL,
  revision text NOT NULL CHECK (revision ~ '^[0-9a-f]{40}$'),
  path text NOT NULL CHECK (length(path) > 0),
  repository_id text NOT NULL CHECK (length(repository_id) > 0),
  PRIMARY KEY (repo, id, version),
  FOREIGN KEY (repo, id, version) REFERENCES public.souflow_experience (repo, id, version)
);
COMMIT;
