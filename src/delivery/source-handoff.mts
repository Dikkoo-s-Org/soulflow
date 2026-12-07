export type SourceProducer = {
  issue: number; pull: number; head: string; merge: string; baseName: string;
  files: readonly string[]; sources: readonly string[];
};
export type SourceHandoff = {
  original: string; execution: string; producers: readonly SourceProducer[];
  changedPaths: string[];
  blobs: { path: string; mode: string; sha: string }[];
  refreshed?: true;
};
