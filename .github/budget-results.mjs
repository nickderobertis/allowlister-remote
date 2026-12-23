// Reconciles .github/budget-results.json with the tree: every budgets file and
// budget is listed; each measured one's Nx target saves its report (named in
// `outputs` when Nx caches it), its job uploads that report even after a failure,
// and the collect-only `budget-results` job reads every upload on pull requests
// and, alone in its own workflow, on every push to main.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse } from "yaml";
import { evaluate } from "./workflow-graph.mjs";

export const MANIFEST = ".github/budget-results.json";
const COLLECTOR = "budget-results";
const ACTION = "nickderobertis/onebudgetspec-github-action@";
const COLLECTOR_PERMISSIONS = { contents: "read", actions: "read", "pull-requests": "write" };

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const words = (command) => command.split(/\s+/).filter(Boolean);

/** Expands each `${{ }}` in `text` against `context`. */
function render(text, context) {
  return String(text).replace(/\$\{\{(.*?)\}\}/g, (_, inner) => String(evaluate(inner.trim(), context)));
}

const globToRegExp = (glob) =>
  new RegExp(`^${glob.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);

/** Files git would show in `dir`, tracked or new, honouring .gitignore. */
function listFiles(dir) {
  return execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: dir,
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean);
}

/** Reads and shape-checks the manifest, returning its entries or problems. */
function readManifest(dir, problems) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8"));
  } catch (error) {
    problems.push(`${MANIFEST} cannot be read: ${error.message}`);
    return [];
  }
  if (!isObject(manifest) || !Array.isArray(manifest.files)) {
    problems.push(`${MANIFEST} must hold a \`files\` array`);
    return [];
  }
  const measuredKeys = ["target", "report", "workflow", "job", "step", "artifact"];
  return manifest.files.filter((entry, index) => {
    const ok =
      isObject(entry) &&
      typeof entry.file === "string" &&
      Array.isArray(entry.budgets) &&
      entry.budgets.every((id) => typeof id === "string") &&
      (entry.notMeasured !== undefined
        ? typeof entry.notMeasured === "string" &&
          entry.notMeasured.trim() !== "" &&
          measuredKeys.every((key) => entry[key] === undefined)
        : measuredKeys.every((key) => typeof entry[key] === "string" && entry[key]));
    if (!ok)
      problems.push(
        `${MANIFEST} files[${index}] must name its file and budgets, and either every one of ${measuredKeys.join(", ")} or a \`notMeasured\` reason`,
      );
    return ok;
  });
}

function budgetIds(dir, file, problems) {
  try {
    const parsed = parse(readFileSync(join(dir, file), "utf8"));
    if (!isObject(parsed) || !Array.isArray(parsed.budgets)) throw new Error("no `budgets` list");
    return parsed.budgets.map((budget) => {
      if (!isObject(budget) || typeof budget.id !== "string") throw new Error("a budget has no id");
      return budget.id;
    });
  } catch (error) {
    problems.push(`${file} cannot be read as a budgets file: ${error.message}`);
    return [];
  }
}

function loadWorkflow(dir, file, problems) {
  try {
    const workflow = parse(readFileSync(join(dir, file), "utf8"));
    if (!isObject(workflow) || !isObject(workflow.jobs)) throw new Error("no `jobs`");
    for (const [id, job] of Object.entries(workflow.jobs)) {
      if (!isObject(job)) throw new Error(`job ${id} is not a mapping`);
      if (job.steps !== undefined && !(Array.isArray(job.steps) && job.steps.every(isObject)))
        throw new Error(`job ${id}'s steps are not a list of mappings`);
    }
    return workflow;
  } catch (error) {
    problems.push(`${file} cannot be read as a workflow: ${error.message}`);
    return undefined;
  }
}

/** Evaluates an `if:` the way GitHub does: one naming no status function also needs success(). */
function conditionHolds(condition, context, status) {
  const text = String(condition ?? "success()").replace(/^\$\{\{\s*|\s*\}\}$/g, "");
  const gated = /\b(always|success|failure|cancelled)\(\)/.test(text) ? text : `success() && (${text})`;
  try {
    return evaluate(gated, context, status) === true;
  } catch {
    return false;
  }
}

/** Checks one collect-only job's shape; `where` prefixes each problem. */
function checkCollector(job, where, artifacts, problems) {
  if (JSON.stringify(job.permissions) !== JSON.stringify(COLLECTOR_PERMISSIONS))
    problems.push(
      `${where} must hold exactly the permissions ${JSON.stringify(COLLECTOR_PERMISSIONS)}`,
    );
  const steps = Array.isArray(job.steps) ? job.steps : [];
  if (steps.some((step) => step.run !== undefined))
    problems.push(`${where} must run no command: it collects and never measures`);
  const action = steps.find((step) => typeof step.uses === "string" && step.uses.startsWith(ACTION));
  if (!action) {
    problems.push(`${where} must use ${ACTION}<release>`);
    return;
  }
  if (String(action.with?.["collect-only"]) !== "true")
    problems.push(`${where} must be collect-only: give the action collect-only: true`);
  const pattern = action.with?.["saved-results-artifacts"];
  for (const artifact of artifacts)
    if (typeof pattern !== "string" || !globToRegExp(pattern).test(artifact))
      problems.push(`${where} does not read the upload ${artifact}: saved-results-artifacts is ${pattern}`);
  if (job.concurrency?.["cancel-in-progress"] !== false)
    problems.push(`${where} must never cancel an earlier collection: cancel-in-progress: false`);
}

/** Two contexts that must land in different concurrency groups. */
function distinctGroups(concurrency, contexts) {
  const group = isObject(concurrency) ? concurrency.group : concurrency;
  if (typeof group !== "string") return false;
  const [a, b] = contexts.map((context) => render(group, context));
  return a !== b;
}

/** Every way the tree has drifted from the manifest; empty when it holds. */
export function budgetResultsProblems(dir) {
  const problems = [];
  const entries = readManifest(dir, problems);
  const files = listFiles(dir);
  const budgetFiles = files.filter((file) => basename(file) === "budgets.yaml");
  const byFile = new Map(entries.map((entry) => [entry.file, entry]));
  for (const file of budgetFiles) {
    const entry = byFile.get(file);
    if (!entry) {
      problems.push(`${file} is missing from ${MANIFEST}: name how CI measures it, or why it does not`);
      continue;
    }
    const ids = budgetIds(dir, file, problems);
    for (const id of ids)
      if (!entry.budgets.includes(id)) problems.push(`budget ${id} (${file}) is missing from ${MANIFEST}`);
    for (const id of entry.budgets)
      if (!ids.includes(id)) problems.push(`${MANIFEST} lists ${id}, which ${file} does not hold`);
  }
  for (const entry of entries)
    if (!budgetFiles.includes(entry.file))
      problems.push(`${MANIFEST} lists ${entry.file}, which is not a budgets file here`);

  const readJson = (file) => {
    try {
      const value = JSON.parse(readFileSync(join(dir, file), "utf8"));
      if (!isObject(value)) throw new Error("not an object");
      return value;
    } catch (error) {
      problems.push(`${file} cannot be read as an Nx configuration: ${error.message}`);
      return {};
    }
  };
  const nx = readJson("nx.json");
  const targetDefaults = isObject(nx.targetDefaults) ? nx.targetDefaults : {};
  const projects = new Map();
  for (const file of files.filter((file) => basename(file) === "project.json")) {
    const project = readJson(file);
    if (typeof project.name === "string" && (project.targets === undefined || isObject(project.targets)))
      projects.set(project.name, project);
  }
  const justfile = readFileSync(join(dir, "justfile"), "utf8");
  const workflowCache = new Map();
  const workflow = (file) => {
    if (!workflowCache.has(file)) workflowCache.set(file, loadWorkflow(dir, file, problems));
    return workflowCache.get(file);
  };

  const measured = entries.filter((entry) => entry.notMeasured === undefined);
  for (const entry of measured) {
    const [projectName, targetName] = entry.target.split(":");
    const target = projects.get(projectName)?.targets?.[targetName];
    const command = isObject(target) && isObject(target.options) ? target.options.command : undefined;
    if (!isObject(target) || typeof command !== "string") {
      problems.push(`${entry.target} (measuring ${entry.file}) is not an Nx target with a command`);
    } else {
      const argv = words(command);
      const check = argv.findIndex((word, i) => /onebudgetspec(\.js)?$/.test(word) && argv[i + 1] === "check");
      if (check < 0 || !argv.includes(entry.file))
        problems.push(`${entry.target} no longer runs onebudgetspec check ${entry.file}`);
      const save = argv.indexOf("--save-results");
      if (save < 0 || argv[save + 1] !== entry.report)
        problems.push(`${entry.target} no longer saves its report: give it --save-results ${entry.report}`);
      const defaults = isObject(targetDefaults[targetName]) ? targetDefaults[targetName] : {};
      const cached = (target.cache ?? defaults.cache ?? false) === true;
      const declared = target.outputs ?? defaults.outputs ?? [];
      const outputs = Array.isArray(declared) ? declared : [];
      const covers = (output) => {
        const path = String(output).replace(/^\{workspaceRoot\}\//, "").replace(/\/$/, "");
        return entry.report === path || entry.report.startsWith(`${path}/`);
      };
      if (cached && !outputs.some(covers))
        problems.push(
          `${entry.target} is cached but its outputs do not name ${entry.report}, so a cached run would not restore it`,
        );
    }

    const job = workflow(entry.workflow)?.jobs?.[entry.job];
    if (!job) {
      problems.push(`${entry.workflow} has no job ${entry.job} to measure ${entry.file}`);
      continue;
    }
    const steps = Array.isArray(job.steps) ? job.steps : [];
    const measuring = steps.findIndex((step) => typeof step.run === "string" && step.run.includes(entry.step));
    if (measuring < 0) problems.push(`${entry.workflow} job ${entry.job} no longer runs ${entry.step}`);
    else if (!entry.step.includes(entry.target)) {
      const budgetsRecipe = /^budgets\b[^\n]*:\n((?:[ \t]+[^\n]*\n?)*)/m.exec(justfile)?.[1] ?? "";
      const reaches =
        /^just check\b/.test(entry.step) &&
        /^check\b[^\n]*:[^\n]*\(budgets\b/m.test(justfile) &&
        new RegExp(`-t\\b[^\\n]*\\s${targetName}(\\s|$)`, "m").test(budgetsRecipe);
      if (!reaches) problems.push(`${entry.step} no longer reaches ${entry.target}`);
    }
    if (entry.artifact !== `budget-check-results-${entry.job}`)
      problems.push(`${entry.file}'s upload must be named budget-check-results-${entry.job}`);
    const uploadIndex = steps.findIndex(
      (step) =>
        typeof step.uses === "string" &&
        step.uses.startsWith("actions/upload-artifact@") &&
        step.with?.name === entry.artifact,
    );
    const upload = steps[uploadIndex];
    if (!upload) {
      problems.push(`${entry.workflow} job ${entry.job} does not upload ${entry.artifact}`);
      continue;
    }
    if (uploadIndex < measuring)
      problems.push(`${entry.workflow} job ${entry.job} uploads ${entry.artifact} before measuring`);
    const linuxPullRequest = { runner: { os: "Linux" }, github: { event_name: "pull_request" } };
    if (!conditionHolds(upload.if, linuxPullRequest, "failure"))
      problems.push(`${entry.workflow} job ${entry.job} skips uploading ${entry.artifact} after a failure: make its if hold, as always() does`);
    const path = String(upload.with?.path ?? "").replace(/\/$/, "");
    if (!(entry.report === path || entry.report.startsWith(`${path}/`)))
      problems.push(`${entry.artifact} does not upload ${entry.report}`);
  }

  const artifacts = [...new Set(measured.map((entry) => entry.artifact))];
  const prWorkflows = [...new Set(measured.map((entry) => entry.workflow))];
  for (const file of prWorkflows) {
    const wf = workflow(file);
    const job = wf?.jobs?.[COLLECTOR];
    const where = `${file} job ${COLLECTOR}`;
    if (!job) {
      problems.push(`${file} has no ${COLLECTOR} job collecting on pull requests`);
      continue;
    }
    const needs = [job.needs ?? []].flat();
    for (const measuring of measured.filter((entry) => entry.workflow === file))
      if (!needs.includes(measuring.job)) problems.push(`${where} must need ${measuring.job}`);
    const runs = (event, status) => conditionHolds(job.if, { github: { event_name: event } }, status);
    if (!["success", "failure", "cancelled"].every((status) => runs("pull_request", status)))
      problems.push(`${where} must run on every pull request however its needs ended: if: always() && github.event_name == 'pull_request'`);
    if (runs("push", "success"))
      problems.push(`${where} must not collect pushes, which ${file} cancels when the next push arrives`);
    checkCollector(job, where, artifacts, problems);
    if (
      !distinctGroups(job.concurrency, [
        { github: { event: { pull_request: { number: 1 } }, sha: "a" } },
        { github: { event: { pull_request: { number: 2 } }, sha: "a" } },
      ])
    )
      problems.push(`${where} must give each pull request its own concurrency group`);
  }

  const workflowFiles = files.filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file));
  const pushCollectors = [];
  for (const file of workflowFiles) {
    const wf = workflow(file);
    if (!wf) continue;
    for (const [id, job] of Object.entries(wf.jobs)) {
      if ([job.needs ?? []].flat().includes(COLLECTOR))
        problems.push(`${file} job ${id} waits for ${COLLECTOR}; no check may wait for it`);
      // Branch protection requires contexts by name; reporting as itself keeps it off that list.
      if (id === COLLECTOR && (job.name ?? id) !== COLLECTOR)
        problems.push(`${file} job ${COLLECTOR} must report as ${COLLECTOR}, never as another context`);
    }
    if (wf.jobs[COLLECTOR] && isObject(wf.on) && Object.keys(wf.on).join() === "push")
      pushCollectors.push(file);
  }
  if (pushCollectors.length !== 1)
    problems.push(`exactly one workflow must collect pushes to main alone; found ${pushCollectors.length}`);
  for (const file of pushCollectors) {
    const wf = workflow(file);
    const where = `${file} job ${COLLECTOR}`;
    const branches = wf.on.push?.branches;
    if (!Array.isArray(branches) || branches.join() !== "main" || Object.keys(wf.on.push).length !== 1)
      problems.push(`${file} must run on every push to main: on.push.branches: [main], no filter`);
    if (Object.keys(wf.jobs).length !== 1) problems.push(`${file} must hold the ${COLLECTOR} job alone`);
    const job = wf.jobs[COLLECTOR];
    if ([job.needs ?? []].flat().length) problems.push(`${where} must need no other job`);
    if (job.if !== undefined) problems.push(`${where} must run on every push: give it no if`);
    checkCollector(job, where, artifacts, problems);
    const pushes = [{ github: { sha: "a", ref: "refs/heads/main" } }, { github: { sha: "b", ref: "refs/heads/main" } }];
    for (const [level, concurrency] of [
      ["workflow", wf.concurrency],
      ["job", job.concurrency],
    ]) {
      if (!distinctGroups(concurrency, pushes))
        problems.push(`${file} must give each push its own concurrency group at the ${level}`);
      if (concurrency?.["cancel-in-progress"] !== false)
        problems.push(`${file} must not cancel a push's collection at the ${level}: cancel-in-progress: false`);
    }
  }
  return problems;
}
