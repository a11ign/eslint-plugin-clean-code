/**
 * The shape of `.github/workflows/auto-arm.yml` and its Octo STS policy, and the guard that no workflow here rides `pull_request_target` (A11-536).
 *
 * Since 2026-12-04 18:29Z GitHub refuses to start `pull_request_target` on a public repository unless an Actions policy allows it
 * (https://gh.io/securely-using-pull_request_target): every run ends `startup_failure` with no job. The chairman left that default on (2026-12-05), so
 * `auto-arm.yml` follows a11ign/agent-org#2162: a pull-request event runs the BRANCH'S copy of the file and so reaches only `relay`, which mints nothing and
 * dispatches `main`'s copy; the jobs that mint run on `push` and `workflow_dispatch` on `main`, and the Octo STS policy admits only those.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { ROOT } from "./support.ts";

const WORKFLOWS = join(ROOT, ".github", "workflows");
const POLICY_FILE = join(ROOT, ".github", "chainguard", "auto-arm.sts.yaml");
const AUTO_ARM = "auto-arm.yml";
const TARGET = "pull_request_target";
const SELF = "a11ign/eslint-plugin-clean-code";
const REPOSITORY_SUB = "repo:a11ign@320310787/eslint-plugin-clean-code@1448235545";
const ARM_WORKFLOW = `${SELF}/.github/workflows/${AUTO_ARM}`;
/** A floor, not a count: an `offenders` list of `[]` over an empty or wrong directory would pass for the wrong reason. */
const MIN_WORKFLOWS = 4;
const MINTING_JOBS = ["arm", "arm-approved"];

type Trigger = { types?: string[]; branches?: string[] } | null;
type Step = { run?: string; uses?: string; with?: { identity?: string } };
type Concurrency = { group?: string; "cancel-in-progress"?: boolean };
type Job = { if?: string; permissions?: Record<string, string>; concurrency?: Concurrency; steps?: Step[] };
type Workflow = { on?: Record<string, Trigger>; jobs?: Record<string, Job> };
type Policy = { subject_pattern: string; claim_pattern: Record<string, string>; permissions: Record<string, string> };
type Claims = { sub: string; job_workflow_ref: string; event_name: string };

const workflowNames = readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name)).sort();
const workflowText = (name: string): string => readFileSync(join(WORKFLOWS, name), "utf8");
const autoArm = parse(workflowText(AUTO_ARM)) as Workflow;
const policy = parse(readFileSync(POLICY_FILE, "utf8")) as Policy;
const jobOf = (name: string): Job => autoArm.jobs?.[name] ?? assert.fail(`${AUTO_ARM} has no job ${name}`);

/** Octo STS matches every pattern against the WHOLE claim (v0.11.2): a policy mints only when the subject and every claim it names match. `pattern` is a policy's regular expression and `value` the claim it is matched against. */
const fullMatch = (pattern: string, value: string): boolean => new RegExp(`^(?:${pattern})$`).test(value);
const mintsFor = (candidate: Policy, claims: Claims): boolean =>
  fullMatch(candidate.subject_pattern, claims.sub) && Object.entries(candidate.claim_pattern).every(([claim, pattern]) => fullMatch(pattern, claims[claim as keyof Claims] ?? ""));
const mints = (claims: Claims): boolean => mintsFor(policy, claims);

const pullRequestEvent = (over: { action?: string; draft?: boolean; head?: string; labelName?: string; baseChanged?: boolean } = {}) => ({
  event_name: "pull_request",
  repository: SELF,
  event: {
    action: over.action ?? "opened",
    pull_request: { draft: over.draft ?? false, base: { ref: "main" }, head: { repo: { full_name: over.head ?? SELF } }, number: 20 },
    ...(over.labelName === undefined ? {} : { label: { name: over.labelName } }),
    ...(over.baseChanged ? { changes: { base: { ref: { from: "agent/x" } } } } : {}),
  },
});
const reviewEvent = (over: { state?: string; base?: string; head?: string; draft?: boolean } = {}) => ({
  event_name: "pull_request_review",
  repository: SELF,
  event: {
    action: "submitted",
    review: { state: over.state ?? "approved" },
    pull_request: { draft: over.draft ?? false, base: { ref: over.base ?? "main" }, head: { repo: { full_name: over.head ?? SELF } }, number: 20 },
  },
});
const dispatchEvent = (pr: string | null, ref = "refs/heads/main") => ({ event_name: "workflow_dispatch", repository: SELF, ref, event: { inputs: pr === null ? {} : { pr } } });
const pushEvent = () => ({ event_name: "push", repository: SELF, ref: "refs/heads/main", event: {} });
const runs = (job: string, github: Record<string, unknown>): boolean => evaluate(jobOf(job).if ?? assert.fail(`${job} has no if:`), github);

/**
 * Evaluates the one shape of Actions expression these `if:`s use: `github.<path>` operands, single-quoted strings, `null`/`false`, `==`, `!=`, `&&`, `||`,
 * parentheses and `startsWith`. A missing path is `null` and `==` coerces as Actions does (null, '' and false are all 0), which is why
 * `github.event.inputs.pr == ''` is true on an event that has no inputs. `expression` is the `if:` text and `github` the `github` context it reads.
 */
function evaluate(expression: string, github: Record<string, unknown>): boolean {
  const operand = String.raw`(?:github(?:\.[A-Za-z_]+)+|'[^']*'|false|null)`;
  const pathOf = (name: string) => name.split(".").slice(1).reduce<unknown>((value, key) => (value as Record<string, unknown> | null | undefined)?.[key], github) ?? null;
  const js = expression
    .replace(/\s+/g, " ")
    .replace(new RegExp(`(${operand}) (==|!=) (${operand})`, "g"), (...match: string[]) => comparison(match[1], match[2], match[3]))
    .replace(/github(?:\.[A-Za-z_]+)+/g, (name) => `path(${JSON.stringify(name)})`);
  const coerce = (value: unknown) => (typeof value === "string" ? (value === "" ? 0 : Number(value)) : value === null ? 0 : Number(value));
  const eq = (a: unknown, b: unknown) => (typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : coerce(a) === coerce(b));
  const startsWith = (value: unknown, prefix: string) => typeof value === "string" && value.toLowerCase().startsWith(prefix.toLowerCase());
  return Boolean(new Function("path", "eq", "startsWith", `return (${js});`)(pathOf, eq, startsWith));
}

/** Rewrites the comparison of `left` and `right` by the operator `op` (`==` or `!=`) into a call of `eq`, negated for `!=`. */
const comparison = (left: string, op: string, right: string): string => `${op === "!=" ? "!" : ""}eq(${left}, ${right})`;

const declaresTarget = (text: string): boolean => triggersOf(text).includes(TARGET);

/** The trigger names a workflow's `on` declares in `text`, whichever of the three forms GitHub accepts it in. A file that does not parse throws: it is never "no triggers". */
function triggersOf(text: string): string[] {
  const on = (parse(text) as { on?: unknown } | null)?.on;
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.map(String);
  if (on !== null && typeof on === "object") return Object.keys(on);
  return [];
}

describe("the evaluator and the matchers the other tests rely on can say both yes and no", () => {
  it("evaluates an Actions expression, reading null coercion as Actions does", () => {
    assert.equal(evaluate("github.event_name == 'push' || github.event.inputs.pr == ''", pushEvent()), true);
    assert.equal(evaluate("github.event_name == 'x' && github.event.inputs.pr == ''", pushEvent()), false);
    assert.equal(evaluate("github.event.inputs.pr == ''", pullRequestEvent()), true, "an absent input is null, which equals ''");
    assert.equal(evaluate("github.event.changes.base != null", pullRequestEvent()), false);
    assert.equal(evaluate("github.event.changes.base != null", pullRequestEvent({ baseChanged: true })), true);
    assert.equal(evaluate("startsWith(github.event.label.name, 'hold:')", pullRequestEvent({ labelName: "hold:ceo" })), true);
    assert.equal(evaluate("startsWith(github.event.label.name, 'hold:')", pullRequestEvent({ labelName: "bug" })), false);
  });

  it("matches a policy: one widened to any subject mints for what the real one refuses", () => {
    const claims = { sub: "repo:evil@1/evil@2:pull_request", job_workflow_ref: `${ARM_WORKFLOW}@refs/heads/main`, event_name: "push" };
    assert.ok(mintsFor({ ...policy, subject_pattern: ".*" }, claims), "the matcher must be able to say yes");
    assert.ok(!mints(claims), "and the real policy says no");
  });

  it("sees the trigger in each of the three forms GitHub accepts, and not in a comment, a string or an expression", () => {
    assert.ok(declaresTarget("on:\n  pull_request_target:\n    types: [opened]\njobs: {}\n"), "the map form");
    assert.ok(declaresTarget("on: [push, pull_request_target]\njobs: {}\n"), "the list form");
    assert.ok(declaresTarget("on: pull_request_target\njobs: {}\n"), "the string form");
    assert.ok(!declaresTarget("# pull_request_target: gone\non:\n  pull_request:\njobs:\n  a:\n    if: github.event_name != 'pull_request_target'\n    steps:\n      - run: echo pull_request_target\n"), "a comment, an `if:` and a string are mentions");
    assert.ok(!declaresTarget("on:\n  workflow_run:\n    workflows: [pull_request_target]\njobs: {}\n"), "a value under another trigger is not a trigger");
  });
});

/** Asserts that the job `name` mints for the auto-arm identity with a pinned action, holding `id-token` and no other write. */
function assertMintsAsAutoArm(name: string): void {
  const job = jobOf(name);
  const mint = (job.steps ?? []).find((step) => step.uses?.startsWith("octo-sts/action@")) ?? assert.fail(`${name} must mint with octo-sts/action`);
  assert.equal(mint.with?.identity, "auto-arm", name);
  assert.match(mint.uses ?? "", /^octo-sts\/action@[0-9a-f]{40}$/, `${name}: pin the commit, not the movable tag`);
  const grant = job.permissions ?? assert.fail(`${name} has no permissions`);
  assert.equal(grant["id-token"], "write", name);
  assert.deepEqual(Object.keys(grant).filter((permission) => permission !== "id-token" && grant[permission] !== "read"), [], `${name}: the writes come from the minted token`);
}

describe("auto-arm.yml arms through main's copy (A11-536)", () => {
  it("no longer triggers on pull_request_target; its pull_request trigger is for relay and carries the base filter, and push and dispatch stay", () => {
    const on = autoArm.on ?? {};
    assert.ok(!(TARGET in on), "GitHub never starts pull_request_target on a public repository");
    assert.deepEqual(on.pull_request?.branches, ["main"]);
    assert.deepEqual(on.pull_request?.types, ["opened", "ready_for_review", "reopened", "synchronize", "edited", "unlabeled"]);
    assert.deepEqual(on.pull_request_review?.types, ["submitted"]);
    assert.ok("push" in on && "workflow_dispatch" in on, "push (the sweep) and workflow_dispatch (arm-approved, and the sweep's manual kick) stay");
  });

  it("never runs a minting job on a pull-request event or a review, which run the branch's copy of the file", () => {
    const branchsCopy = [pullRequestEvent(), pullRequestEvent({ action: "synchronize" }), pullRequestEvent({ draft: true }), reviewEvent(), reviewEvent({ state: "commented" })];
    for (const name of MINTING_JOBS) {
      for (const event of branchsCopy) assert.equal(runs(name, event), false, `${name} must not run on ${event.event_name}: that is the branch's copy`);
    }
  });

  it("runs arm (the sweep) on a push to main and on a dispatch that names no pull request, and on nothing else", () => {
    assert.equal(runs("arm", pushEvent()), true);
    assert.equal(runs("arm", dispatchEvent("")), true, "a dispatch with an empty pr input is the manual kick");
    assert.equal(runs("arm", dispatchEvent(null)), true, "and so is one with no input at all");
    assert.equal(runs("arm", dispatchEvent("20")), false, "a dispatch that names a pull request is arm-approved's");
    assert.equal(runs("arm", pullRequestEvent()), false, "the sweep mints, and a pull request's event is the branch's copy");
    assert.equal(runs("arm", reviewEvent()), false);
  });

  it("runs arm-approved only as a dispatch on main that names a pull request", () => {
    assert.equal(runs("arm-approved", dispatchEvent("20")), true);
    assert.equal(runs("arm-approved", dispatchEvent("")), false, "a dispatch that names no pull request is the sweep's");
    assert.equal(runs("arm-approved", dispatchEvent("20", "refs/heads/agent/x")), false, "the policy pins main, and the job must say so before it fails a mint");
    assert.equal(runs("arm-approved", pushEvent()), false);
  });

  it("relays an approving review and a ready pull request, and nothing for a draft, a fork, or an edit that is not a base change", () => {
    const yes = [
      ["an approving review", reviewEvent()],
      ["an approving review of a draft", reviewEvent({ draft: true })],
      ["opened", pullRequestEvent()],
      ["ready_for_review", pullRequestEvent({ action: "ready_for_review" })],
      ["reopened", pullRequestEvent({ action: "reopened" })],
      ["synchronize", pullRequestEvent({ action: "synchronize" })],
      ["edited with a base change", pullRequestEvent({ action: "edited", baseChanged: true })],
      ["unlabeled for a hold: label", pullRequestEvent({ action: "unlabeled", labelName: "hold:ceo" })],
    ] as const;
    for (const [label, event] of yes) assert.equal(runs("relay", event), true, `relay must run on ${label}`);
    const no = [
      ["a CHANGES_REQUESTED review", reviewEvent({ state: "changes_requested" })],
      ["a COMMENTED review", reviewEvent({ state: "commented" })],
      ["an approving review of a pull request whose base is not main", reviewEvent({ base: "agent/x" })],
      ["an approving review of a fork's head", reviewEvent({ head: "someone/eslint-plugin-clean-code" })],
      ["a draft", pullRequestEvent({ draft: true })],
      ["a fork's pull request", pullRequestEvent({ head: "someone/eslint-plugin-clean-code" })],
      ["edited without a base change (a retitle)", pullRequestEvent({ action: "edited" })],
      ["unlabeled for a label that is not a hold", pullRequestEvent({ action: "unlabeled", labelName: "bug" })],
      ["a push", pushEvent()],
      ["a workflow_dispatch", dispatchEvent("20")],
    ] as const;
    for (const [label, event] of no) assert.equal(runs("relay", event), false, `relay must NOT run on ${label}`);
  });

  it("holds relay to one concurrency group per pull request, newest wins, and mints nothing", () => {
    const relay = jobOf("relay");
    assert.equal(relay.concurrency?.group, "auto-arm-relay-${{ github.event.pull_request.number }}");
    assert.equal(relay.concurrency?.["cancel-in-progress"], true);
    assert.deepEqual(relay.permissions, { actions: "write" }, "relay runs the branch's copy of the file: no id-token, and no write beyond dispatching");
    assert.ok(!(relay.steps ?? []).some((step) => step.uses?.startsWith("octo-sts/action@")), "relay must not mint: it runs on the branch's merge ref");
    const handOff = (relay.steps ?? []).map((step) => step.run ?? "").join("\n");
    assert.match(handOff, /gh workflow run auto-arm\.yml .*--ref main/, "the hand-off must name main's copy");
  });

  it("mints in each minting job for the auto-arm identity with a pinned action, holding id-token and no other write", () => {
    for (const name of MINTING_JOBS) assertMintsAsAutoArm(name);
  });
});

describe("auto-arm.sts.yaml admits only main's copy (A11-536)", () => {
  it("admits push and workflow_dispatch on main, and refuses pull_request_target, the branch's copy and every other workflow", () => {
    assert.deepEqual(policy.permissions, { pull_requests: "write", contents: "write", workflows: "write" });
    assert.deepEqual(Object.keys(policy.claim_pattern).sort(), ["event_name", "job_workflow_ref"], "a deleted claim is a widened policy");
    assert.equal(policy.claim_pattern.event_name, "push|workflow_dispatch");
    assert.equal(policy.subject_pattern, `${REPOSITORY_SUB}:ref:refs/heads/main`, "the subject is main's own, with no pull_request alternative");
    const sub = (tail: string) => `${REPOSITORY_SUB}:${tail}`;
    const mainsCopy = { sub: sub("ref:refs/heads/main"), job_workflow_ref: `${ARM_WORKFLOW}@refs/heads/main` };
    for (const event_name of ["push", "workflow_dispatch"]) assert.ok(mints({ ...mainsCopy, event_name }), `${event_name} on main must mint`);
    const refusedClaims: [string, Claims][] = [
      ["pull_request_target, main's copy (no longer admitted)", { sub: sub("pull_request"), job_workflow_ref: `${ARM_WORKFLOW}@refs/heads/main`, event_name: TARGET }],
      ["pull_request_target presenting main's ref", { ...mainsCopy, event_name: TARGET }],
      ["pull_request, the branch's copy", { sub: sub("pull_request"), job_workflow_ref: `${ARM_WORKFLOW}@refs/pull/12/merge`, event_name: "pull_request" }],
      ["pull_request_review, the branch's copy", { sub: sub("pull_request"), job_workflow_ref: `${ARM_WORKFLOW}@refs/pull/12/merge`, event_name: "pull_request_review" }],
      ["main's subject and workflow file, but the file as a pull request's merge ref has it (the claim alone refuses it)", { ...mainsCopy, job_workflow_ref: `${ARM_WORKFLOW}@refs/pull/12/merge`, event_name: "workflow_dispatch" }],
      ["a dispatch on another branch", { sub: sub("ref:refs/heads/agent/x"), job_workflow_ref: `${ARM_WORKFLOW}@refs/heads/agent/x`, event_name: "workflow_dispatch" }],
      ["another workflow of this repository", { sub: mainsCopy.sub, job_workflow_ref: `${SELF}/.github/workflows/ci.yml@refs/heads/main`, event_name: "push" }],
      ["main's copy on a schedule", { ...mainsCopy, event_name: "schedule" }],
      ["main's copy on a workflow_run", { ...mainsCopy, event_name: "workflow_run" }],
      ["another repository's id", { ...mainsCopy, sub: "repo:a11ign@320310787/other@1:ref:refs/heads/main", event_name: "push" }],
      ["a workflow file whose dot is any character (the dots are escaped)", { ...mainsCopy, job_workflow_ref: `${SELF}/xgithub/workflows/auto-arm.yml@refs/heads/main`, event_name: "push" }],
    ];
    for (const [label, claims] of refusedClaims) assert.ok(!mints(claims), `${label} must NOT mint`);
  });
});

describe("no workflow rides pull_request_target (A11-536)", () => {
  it("is refused in the pull request that adds it: every workflow's parsed `on` is read, and the directory is the repository's own and not an empty one", () => {
    assert.ok(workflowNames.length >= MIN_WORKFLOWS && workflowNames.includes(AUTO_ARM), `expected the repository's workflows, read ${workflowNames.join(", ")}`);
    const offenders = workflowNames.filter((name) => declaresTarget(workflowText(name)));
    assert.deepEqual(offenders, [], `GitHub never starts pull_request_target on a public repository, so these never run: ${offenders.join(", ")}. Relay it through \`pull_request\` and a dispatch of main's copy (auto-arm.yml), or use workflow_run of ci.`);
  });
});
