import { homedir } from "node:os";
import { join } from "node:path";
import { openActivityStore } from "../audit/store.mts";
import { sha256Hex } from "../integrity/sha256.mts";
import type { BusinessEvent } from "./business-events.mts";
import { lockWorkbench } from "./recovery.mts";

type AuditThresholds = Parameters<typeof openActivityStore<BusinessEvent>>[2];

function openAutomationAudit(path: string, auditThresholds: AuditThresholds) {
  const unlock = lockWorkbench(path);
  try {
    const audit = openActivityStore<BusinessEvent>(path, Date.now, auditThresholds);
    return {
      audit,
      close() {
        try {
          audit.close();
        } finally {
          unlock();
        }
      },
    };
  } catch (error) {
    try {
      unlock();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "自动化存储打开失败，释放锁时也出错。");
    }
    throw error;
  }
}

export function openWorkbenchStores({ database, auditThresholds, backfillRepo, mergeRepo }: {
  database: string | undefined;
  auditThresholds: AuditThresholds;
  backfillRepo: string | undefined;
  mergeRepo: string | undefined;
}) {
  const release = database ? lockWorkbench(database) : undefined;
  let audit: ReturnType<typeof openActivityStore<BusinessEvent>> | undefined;
  let backfill: ReturnType<typeof openAutomationAudit> | undefined;
  let merge: ReturnType<typeof openAutomationAudit> | undefined;
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    // 主库锁覆盖分库的回收过程。单个资源关闭失败时仍要尝试回收其他资源。
    const errors: unknown[] = [];
    for (const dispose of [() => audit?.close(), () => backfill?.close(), () => merge?.close(), release]) {
      try {
        dispose?.();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "关闭工作台存储时出错。");
  }

  try {
    if (backfillRepo !== undefined) {
      // 同一仓库的各阶段共用补单水位、控制器锁和在途请求。
      const key = sha256Hex(backfillRepo);
      backfill = openAutomationAudit(join(homedir(), ".souflow", "stage-backfill", `${key}.sqlite`), auditThresholds);
    }
    if (mergeRepo !== undefined) {
      const key = sha256Hex(mergeRepo.toLowerCase());
      merge = openAutomationAudit(join(homedir(), ".souflow", "auto-merge", `${key}.sqlite`), auditThresholds);
    }
    audit = openActivityStore<BusinessEvent>(database, Date.now, auditThresholds);
    return { audit, backfillAudit: backfill?.audit, mergeAudit: merge?.audit, close };
  } catch (error) {
    try {
      close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "工作台存储打开失败，回收时也出错。");
    }
    throw error;
  }
}
