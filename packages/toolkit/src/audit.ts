import { existsSync } from "node:fs";
import path from "node:path";

import { answerOptionFor, auditTask } from "../../../agents/requester/src/audit.js";
import { readConfig, tasksDir } from "./config.js";
import { platformRefusal, trustedLab } from "./delivery.js";

const TASK_ID = /^task-[a-z0-9-]{1,64}$/;

/**
 * `poc audit <taskId>` (witness design 6.5): re-derives every check of a finished task from the requester's saved
 * evidence with the local delivery binary. It asks no network service, appends nothing to the ledger, and writes only
 * the audit report (`audit.json`) in the task's requester home. The report is printed as JSON; it holds digests,
 * reason codes and public identifiers only.
 */
export async function runAudit(dataDir: string, taskId: string | undefined, env: Readonly<Record<string, string | undefined>>, print: (line: string) => void): Promise<boolean> {
  const refusal = platformRefusal();
  if (refusal !== undefined) {
    print(`poc audit: ${refusal}`);
    return false;
  }
  if (taskId === undefined || !TASK_ID.test(taskId)) {
    print("usage: poc audit <taskId>   (a task id such as task-0123abcd, from task_status or get_result)");
    return false;
  }
  const config = readConfig(dataDir);
  if (config === undefined) {
    print(`poc audit: no complete configuration in ${dataDir}; run: poc setup`);
    return false;
  }
  const dir = path.join(tasksDir(dataDir), taskId);
  const home = path.join(dir, "requester-home");
  if (!existsSync(home)) {
    print(`poc audit: no task ${taskId} in ${tasksDir(dataDir)}`);
    return false;
  }
  // The binary decrypts with the task's keys: it runs only while it is the one setup recorded.
  const lab = await trustedLab(config, env["PATH"]);
  if (!lab.ok) {
    print(`poc audit: ${lab.reason}`);
    return false;
  }
  const audited = await auditTask({ lab: lab.lab }, { home, ...answerOptionFor(home, path.join(dir, "handoff")) });
  if (!audited.ok) {
    print(`poc audit: ${audited.reason}`);
    return false;
  }
  print(JSON.stringify({ taskId, disagreements: audited.report.disagreements, calls: audited.report.calls, ...(audited.report.hire === undefined ? {} : { hire: audited.report.hire }), ...(audited.report.task === undefined ? {} : { task: audited.report.task }), file: audited.file }, null, 2));
  return audited.report.disagreements === 0;
}
