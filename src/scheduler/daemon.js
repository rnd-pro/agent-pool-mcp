#!/usr/bin/env node

/**
 * Scheduler Daemon — standalone detached process.
 * Reads schedule.json, spawns CLI agents on cron schedule.
 * Survives parent process death (MCP server, IDE, CLI).
 *
 * Usage: spawned by MCP server with detached:true + unref()
 * NOT meant to be run manually.
 *
 * @module agent-pool/scheduler/daemon
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, readdirSync, renameSync } from 'node:fs';
import { spawn, execSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { matchesCron } from './cron.js';
import { getGroup, getGroupNextProfile, groupProfiles } from '../tools/groups.js';
import { getRunner } from '../runner/config.js';
import { buildSshSpawn } from '../runner/ssh.js';
import { killGroup } from '../runner/process-manager.js';
import { consumeSignals, deleteSignals } from './run-signals.js';
import { CLAUDE_DIRECT_ENV, CLAUDE_DIRECT_ENV_KEYS, createClaudeDirectEnv } from '../runner/provider-config.js';
import { codexShellControls, shellEnvironment } from '../runner/shell-environment.js';
import { providerBinary } from '../runner/provider-registry.js';
import { boundedProcessError } from '../runner/process-error.js';
import { getProjectStatePath, getTeamMemoryPath } from '../runtime/paths.js';
import { getSlotLedger, isLaunching } from '../runner/slot-ledger.js';
import { readStateJson } from '../isolation/state-file.js';
import { admitStep, redeemStepSlot, releaseStepSlot } from './step-capacity.js';
import { evaluateHostAdmission } from '../runner/host-admission.js';
import { resolveExecutionRoute } from '../runner/execution-route.js';
import { availabilityRefusal } from '../runner/provider-availability.js';
import { claudeStepControls } from './step-controls.js';
import { exactModel, explicitModel, readModelRouting } from '../runner/model-routing.js';
import { boundedEffort, isReasoningEffort, standingEffort } from '../runner/reasoning-effort.js';
import { defaultProvider, isProviderEnabled } from '../runner/provider-policy.js';

const ACTIVE_POLL_INTERVAL_MS = 3_000;
const POLL_INTERVAL_MS = 30_000;
const PID_FILE = 'scheduler.pid';
const SCHEDULE_FILE = 'schedule.json';
const RESULTS_DIR = 'scheduled-results';

/** @type {string} */
const cwd = process.argv[2] || process.cwd();

function schedulePath() {
  return getProjectStatePath(cwd, SCHEDULE_FILE);
}

function writeSchedulePath() {
  return getProjectStatePath(cwd, SCHEDULE_FILE);
}

function resultsDir() {
  return getProjectStatePath(cwd, RESULTS_DIR);
}

function pidPath() {
  return getProjectStatePath(cwd, PID_FILE);
}

function codexSandbox(approvalMode) {
  if (approvalMode === 'plan') return 'read-only';
  if (approvalMode === 'auto_edit') return 'workspace-write';
  return 'danger-full-access';
}

function claudePermissionMode(approvalMode) {
  if (approvalMode === 'plan') return 'plan';
  if (approvalMode === 'auto_edit') return 'acceptEdits';
  return 'bypassPermissions';
}

function createProviderEnv(provider, env) {
  if (provider === 'codex') {
    return {
      ...env,
      ...codexShellControls(env).env,
    };
  }
  return provider === 'claude' ? createClaudeDirectEnv(env) : env;
}

// A remote step cannot be given an environment object: its command removes and sets the same variables there.
function remoteProviderEnv(provider) {
  return provider === 'claude' ? {
    unset: CLAUDE_DIRECT_ENV_KEYS,
    set: CLAUDE_DIRECT_ENV,
  } : null;
}

/** The ssh host a group's steps run on, or null for this machine. */
function stepHost(groupConfig) {
  const runner = groupConfig?.runner ? getRunner(groupConfig.runner) : null;
  return runner?.type === 'ssh' ? runner.host : null;
}

function normalizeReasoningEffort(value, provider = 'codex') {
  if (value !== undefined && value !== null) {
    if (typeof value !== 'string') {
      throw new Error('Invalid reasoningEffort: must be a string');
    }
    let trimmed = value.trim();
    if (trimmed === '') {
      throw new Error('Invalid reasoningEffort: must be a non-empty string');
    }
    if (trimmed === 'default') {
      return null;
    }
    if (provider === 'codex') {
      return trimmed;
    }
    if (provider === 'claude' && !isReasoningEffort(trimmed)) {
      throw new Error(`Invalid reasoningEffort for Claude: ${trimmed}`);
    }
    if (provider === 'claude') {
      return trimmed;
    }
    throw new Error(`reasoningEffort is only supported by Codex and Claude, not ${provider}`);
  }
  return null;
}

function normalizeServiceTier(value, provider = 'codex') {
  if (value !== undefined && value !== null) {
    if (typeof value !== 'string') {
      throw new Error('Invalid serviceTier: must be a string');
    }
    let trimmed = value.trim();
    if (trimmed === '') {
      throw new Error('Invalid serviceTier: must be a non-empty string');
    }
    if (trimmed === 'default') {
      return null;
    }
    if (provider === 'codex') {
      return trimmed;
    }
    throw new Error(`serviceTier is only supported by Codex, not ${provider}`);
  }
  return null;
}

function buildCliArgs(provider, prompt, opts = {}) {
  const model = opts.model && opts.model !== 'default' ? opts.model : null;
  const reasoningEffort = normalizeReasoningEffort(opts.reasoningEffort, provider);
  const serviceTier = normalizeServiceTier(opts.serviceTier, provider);
  if (provider === 'antigravity') {
    const args = ['-p', prompt];
    if (model) args.push('--model', model);
    if ((opts.approvalMode || 'yolo') === 'yolo') args.push('--dangerously-skip-permissions');
    return args;
  }
  if (provider === 'claude') {
    const args = [
      '-p', prompt,
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', claudePermissionMode(opts.approvalMode),
    ];
    if (model) args.push('--model', model);
    // The stage's standing effort caps the requested one. A local step's run controls pass it; a remote
    // runner has none, so it goes on the command line here.
    const effort = boundedEffort(reasoningEffort, standingEffort(readModelRouting(), opts.stage ?? null));
    if (effort.lowered) console.error(`[scheduler] ${effort.lowered}`);
    if (!opts.controlled && effort.effort) args.push('--effort', effort.effort);
    return args;
  }

  const args = [
    '-a', 'never',
    'exec',
    '--json',
    '-s', codexSandbox(opts.approvalMode),
  ];
  if (model) args.push('--model', model);
  if (reasoningEffort) {
    args.push('-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
  }
  if (serviceTier) {
    args.push('-c', `service_tier=${JSON.stringify(serviceTier)}`);
  }
  args.push(...codexShellControls().args, prompt);
  return args;
}

function extractResponse(provider, stdout) {
  const events = stdout.split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);

  if (provider === 'antigravity' && events.length === 0) {
    return { events, response: stdout.trim() };
  }

  if (provider === 'codex') {
    const messages = events
      .filter((e) => e.type === 'item.completed' && e.item?.type === 'agent_message')
      .map((e) => e.item.text || '')
      .filter(Boolean);
    return { events, response: messages.join('\n') };
  }

  if (provider === 'claude') {
    const resultEvent = events.find((e) => e.type === 'result' && typeof e.result === 'string');
    if (resultEvent?.result) return { events, response: resultEvent.result };

    const messages = events
      .filter((e) => e.type === 'assistant' && e.message?.content)
      .flatMap((e) => e.message.content)
      .filter((block) => block.type === 'text' && block.text)
      .map((block) => block.text);
    return { events, response: messages.join('\n') };
  }

  const messages = events.filter((e) => e.type === 'message' && e.role === 'assistant');
  const resultEvent = events.find((e) => e.type === 'result');
  return { events, response: resultEvent?.response || messages.map((m) => m.content || m.text || '').join('\n') };
}

// ─── PID file management ────────────────────────────────────

/**
 * Write PID file. Exit if another daemon is already running.
 */
function acquireLock() {
  const filePath = pidPath();
  if (existsSync(filePath)) {
    try {
      const existingPid = parseInt(readFileSync(filePath, 'utf-8').trim());
      // Check if process is still alive
      process.kill(existingPid, 0);
      // Process exists — exit, another daemon is running
      console.error(`[scheduler] Another daemon running (pid ${existingPid}). Exiting.`);
      process.exit(0);
    } catch {
      // Process dead — stale PID file, we can take over
    }
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, String(process.pid));
}

/**
 * Remove PID file on exit.
 */
function releaseLock() {
  try {
    const filePath = pidPath();
    if (existsSync(filePath)) {
      const storedPid = readFileSync(filePath, 'utf-8').trim();
      if (storedPid === String(process.pid)) {
        unlinkSync(filePath);
      }
    }
  } catch { /* ignore */ }
}

// ─── Schedule management ────────────────────────────────────

/**
 * Read schedules from JSON file.
 * @returns {Array<{id: string, prompt: string, cron: string, cwd: string, skill?: string, approvalMode?: string, catchup?: boolean, lastRun?: string, createdAt: string}>}
 */
function readSchedules() {
  return readStateJson(schedulePath(), {
    empty: () => [],
    valid: Array.isArray,
    label: 'schedules',
  });
}

// Damaged schedule and run files are reported once per file and never read as empty or written over.
const reportedCorrupt = new Set();

/**
 * @param {Error & {path?: string}} error
 */
function reportCorrupt(error) {
  let key = error.path ?? error.message;
  if (reportedCorrupt.has(key)) return;
  reportedCorrupt.add(key);
  console.error(`[scheduler] ${error.message}`);
}

/**
 * A run state file, or null when it is damaged (reported, left in place and never persisted over: only runs
 * in the cache are written).
 * @param {string} file
 * @returns {object|null}
 */
function readRunFile(file) {
  try {
    return readStateJson(file, {
      empty: () => null,
      valid: value => value !== null && typeof value === 'object' && !Array.isArray(value),
      label: 'pipeline run',
    });
  } catch (error) {
    reportCorrupt(error);
    return null;
  }
}

/**
 * Update schedule in JSON file (e.g., set lastRun).
 * @param {string} scheduleId
 * @param {object} updates
 */
function updateSchedule(scheduleId, updates) {
  let schedules;
  try {
    schedules = readSchedules();
  } catch (error) {
    reportCorrupt(error);
    return;
  }
  const idx = schedules.findIndex((s) => s.id === scheduleId);
  if (idx === -1) return;
  Object.assign(schedules[idx], updates);
  const filePath = writeSchedulePath();
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(schedules, null, 2));
}

// ─── CLI execution ──────────────────────────────────────────

/** Running schedule processes, counted by host admission. @type {Set<{startedAt: number}>} */
const scheduleRuns = new Set();

/**
 * Routed at every run: the enabled providers and the model routing policy may have changed since the
 * schedule was stored, and an unset model must never reach the CLI default.
 *
 * @param {object} schedule
 */
function scheduleRoute(schedule) {
  return resolveExecutionRoute({
    source: `schedule ${schedule.id}`,
    provider: schedule.provider,
    stage: 'schedule',
    model: schedule.model,
    approvalMode: schedule.approvalMode || 'yolo',
  });
}

/**
 * Run a CLI task and save the result.
 * @param {object} schedule
 */
function executeSchedule(schedule) {
  const timestamp = Date.now();
  const run = { startedAt: timestamp };
  const dir = resultsDir();
  const resultFile = join(dir, `${schedule.id}_${timestamp}.json`);
  mkdirSync(dir, { recursive: true });

  const route = scheduleRoute(schedule);
  const provider = route.ok ? route.provider : (schedule.provider || null);
  let binary;
  try {
    if (!route.ok) throw new Error(route.refusal.message);
    let unavailable = availabilityRefusal(provider, { model: route.model });
    if (unavailable) throw new Error(unavailable.message);
    binary = providerBinary(provider);
  } catch (error) {
    // A stored schedule with an unknown provider never spawns a command of that name.
    try {
      writeFileSync(resultFile, JSON.stringify({
        scheduleId: schedule.id,
        provider,
        executedAt: new Date(timestamp).toISOString(),
        exitCode: null,
        error: error.message,
      }, null, 2));
    } catch { /* ignore write errors */ }
    updateSchedule(schedule.id, {
      lastRun: new Date().toISOString(),
      deferredSince: null,
    });
    console.error(`[scheduler] Refused: ${schedule.id}: ${error.message}`);
    return;
  }
  let prompt = schedule.prompt;
  if (schedule.skill) {
    // Skills are pre-provisioned, just pass as part of prompt
    prompt = `Activate skill "${schedule.skill}" first.\n\n${prompt}`;
  }
  const reasoningEffort = schedule.reasoningEffort ?? schedule.reasoning_effort;
  const claude = claudeStepControls(provider, 'schedule', route.routing, reasoningEffort, null, schedule.cwd || cwd);
  const args = [...buildCliArgs(provider, prompt, {
    approvalMode: schedule.approvalMode || 'yolo',
    model: route.model,
    reasoningEffort,
    stage: 'schedule',
    controlled: Boolean(claude),
    serviceTier: schedule.serviceTier ?? schedule.service_tier,
  }), ...(claude?.args ?? [])];

  const child = spawn(binary, args, {
    cwd: schedule.cwd || cwd,
    env: createProviderEnv(provider, { ...process.env, TERM: 'dumb', CI: '1', ...(claude?.env ?? {}) }),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  });
  claude?.attach(child);
  scheduleRuns.add(run);

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    stdout += d.toString();
    claude?.feed(d);
  });
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  child.on('close', (code) => {
    scheduleRuns.delete(run);
    const { events, response } = extractResponse(provider, stdout);
    const check = claude?.finish(events) ?? null;

    const result = {
      scheduleId: schedule.id,
      prompt: schedule.prompt,
      cron: schedule.cron,
      provider,
      model: route.model,
      routing: route.routing,
      executedAt: new Date(timestamp).toISOString(),
      completedAt: new Date().toISOString(),
      exitCode: code,
      response: response.substring(0, 5000),
      error: check?.failed ? check.error : code === 0 ? null : boundedProcessError(stderr, code),
      ...(check ? { routeCheck: check.routeCheck } : {}),
      totalEvents: events.length,
    };

    try {
      writeFileSync(resultFile, JSON.stringify(result, null, 2));
    } catch { /* ignore write errors */ }

    console.error(`[scheduler] Completed: ${schedule.id} (exit: ${code})`);
  });

  child.stdin.end();
  child.unref();

  updateSchedule(schedule.id, {
    lastRun: new Date().toISOString(),
    deferredSince: null,
  });
  console.error(`[scheduler] Started: ${schedule.id} → ${provider} pid ${child.pid}`);
}

// ─── Pipeline tick ──────────────────────────────────────────────────

// Pipeline definitions are shared content: they live in the team-memory `pipelines/` dir (single
// source of truth), not a per-project `.agent-portal/` checkout. Null when team memory is unconfigured.
function getPipelinesDir() {
  return getTeamMemoryPath('pipelines');
}
const RUNS_DIR = 'runs';

function runsDir() {
  return getProjectStatePath(cwd, RUNS_DIR);
}

/**
 * In-memory pipeline state cache.
 * Loaded from disk on startup, updated in-place during ticks.
 * Written to disk on state transitions (write-through).
 * @type {Map<string, object>}
 */
const runCache = new Map();

/**
 * Load all active runs from disk into the in-memory cache.
 * Called once on daemon startup.
 */
function loadRunCache() {
  const dir = runsDir();
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir).filter(f => f.endsWith('.json') && !f.includes('.signal-'))) {
    const run = readRunFile(join(dir, f));
    if (run) runCache.set(f.replace('.json', ''), run);
  }
  console.error(`[pipeline] Loaded ${runCache.size} runs into memory cache`);
}

/**
 * Persist a run to disk atomically (write-then-rename).
 * Prevents corruption if daemon crashes mid-write.
 * @param {string} runId
 * @param {object} run
 */
function persistRun(runId, run) {
  const dir = runsDir();
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `${runId}.json`);
  const tmp = join(dir, `${runId}.json.tmp`);
  writeFileSync(tmp, JSON.stringify(run, null, 2));
  // Atomic rename (same filesystem) — prevents corruption on crash
  try { renameSync(tmp, target); }
  catch { writeFileSync(target, JSON.stringify(run, null, 2)); }
}

/**
 * Apply consumed signal files to a run's in-memory state.
 * @param {object} run - Run state object (mutated in place)
 * @param {Array} signals - Consumed signal objects
 * @param {object} pipeline - Pipeline definition
 * @returns {boolean} true if any signal was applied
 */
function applySignals(run, signals, pipeline) {
  let modified = false;
  for (const signal of signals) {
    if (signal.type === 'STEP_COMPLETE') {
      const step = run.steps[signal.stepName];
      if (step && step.status === 'running') {
        step.status = 'success';
        step.signaled = true;
        step.completedAt = new Date().toISOString();
        if (signal.output) step.output = signal.output;
        releaseStepSlot(getSlotLedger(), step.admissionId);
        step.admissionId = null;
        modified = true;
        console.error(`[pipeline] Signal: step "${signal.stepName}" completed`);
      }
    } else if (signal.type === 'BOUNCE_BACK') {
      const targetStep = run.steps[signal.stepName];
      if (!targetStep) continue;

      const stepDef = pipeline?.steps.find(s => s.name === signal.stepName);
      const maxBounces = stepDef?.maxBounces ?? 2;

      if (targetStep.bounces >= maxBounces) {
        // Bounce limit reached
        targetStep.status = 'failed';
        targetStep.lastBounceReason = `Bounce limit (${maxBounces}) reached. Last: ${signal.reason}`;
        releaseStepSlot(getSlotLedger(), targetStep.admissionId);
        targetStep.admissionId = null;
        run.status = 'failed';
        run.completedAt = new Date().toISOString();
        console.error(`[pipeline] Bounce limit reached for "${signal.stepName}"`);
      } else {
        // Reset target step
        targetStep.status = 'bounce_pending';
        targetStep.bounces = (targetStep.bounces || 0) + 1;
        targetStep.lastBounceReason = signal.reason;

        // Kill running processes for this step
        const pidsToKill = [...(targetStep.pids || [])];
        if (targetStep.pid && !pidsToKill.includes(targetStep.pid)) pidsToKill.push(targetStep.pid);
        for (const pid of pidsToKill) killGroup(pid);

        // Release the slot the killed attempt held; the bounce_pending re-spawn
        // re-admits and re-reserves under a fresh deterministic admissionId.
        releaseStepSlot(getSlotLedger(), targetStep.admissionId);
        targetStep.admissionId = null;
        targetStep.pid = null;
        targetStep.pids = [];
        targetStep.exitCode = null;
        targetStep.signaled = false;

        // Reset calling step
        if (signal.callingStepName && run.steps[signal.callingStepName]) {
          run.steps[signal.callingStepName].status = 'waiting_bounce';
        }
        console.error(`[pipeline] Bounce: step "${signal.stepName}" reset (reason: ${signal.reason})`);
      }
      modified = true;
    } else if (signal.type === 'CANCEL_RUN') {
      // Cancel the entire run
      for (const [name, step] of Object.entries(run.steps)) {
        if (step.status === 'running') {
          step.status = 'cancelled';
          releaseStepSlot(getSlotLedger(), step.admissionId);
          step.admissionId = null;
        }
        if (step.status === 'pending') step.status = 'skipped';
      }
      run.status = 'cancelled';
      run.completedAt = new Date().toISOString();
      console.error(`[pipeline] Signal: run cancelled`);
      modified = true;
    }
  }
  return modified;
}

/**
 * @param {object} stepDef
 * @param {{provider?: string|null, model?: string|null}} groupProfile
 */
function stepRoute(stepDef, groupProfile) {
  return resolveExecutionRoute({
    source: `pipeline step ${stepDef.name}`,
    provider: stepDef.provider || groupProfile.provider,
    stage: 'pipeline',
    model: stepDef.model || groupProfile.model,
    approvalMode: stepDef.approvalMode || stepDef.approval_mode || 'yolo',
  });
}

/**
 * @param {object} stepDef
 * @param {{provider?: string|null, model?: string|null}} groupProfile
 */
function stepLaunch(stepDef, groupProfile) {
  return launchOf(stepRoute(stepDef, groupProfile), {
    provider: stepDef.provider || groupProfile.provider,
    model: stepDef.model || groupProfile.model,
  });
}

/**
 * Spawn CLI agent(s) for a pipeline step.
 * @param {object} stepDef - Step definition from pipeline
 * @param {object} run - Current run state
 * @param {string} runId
 * @param {string} [bounceReason] - If bouncing back, the reason
 * @returns {number[]} Array of child PIDs
 */
function spawnStep(stepDef, run, runId, bounceReason) {
  const count = stepDef.count || 1;
  const pids = [];
  // The end of an earlier attempt is not the end of this one.
  Object.assign(run.steps[stepDef.name], { exitCode: null, error: null });

  // Resolve group
  let groupConfig = {};
  if (stepDef.group) {
    groupConfig = getGroup(run.cwd || cwd, stepDef.group) || {};
  }

  const host = stepHost(groupConfig);
  // A rotating group passes over a profile that has to wait: the step was admitted for one that is free.
  const isFree = profile => {
    const { provider, model } = stepLaunch(stepDef, profile);
    return !availabilityRefusal(provider, { model }) && !(host && availabilityRefusal(provider, { model, host }));
  };
  const groupProfile = stepDef.group ? getGroupNextProfile(run.cwd || cwd, stepDef.group, groupConfig, isFree) : { provider: null, model: null };
  const skill = stepDef.skill || groupConfig.skill;
  const policy = groupConfig.policy; // currently policy only from group
  // An execution_node step is a deterministic shell command: no provider, no model. Any other step is
  // routed now; a disabled or unknown provider or a refused model fails the step instead of spawning.
  const route = stepDef.type === 'execution_node' ? null : stepRoute(stepDef, groupProfile);
  const provider = route?.ok ? route.provider : null;
  let binary = null;
  if (stepDef.type !== 'execution_node') {
    try {
      if (!route.ok) throw new Error(route.refusal.message);
      let unavailable = availabilityRefusal(provider, { model: route.model });
      if (unavailable) throw new Error(unavailable.message);
      let remote = host ? availabilityRefusal(provider, { host }) : null;
      if (remote?.terminal) throw new Error(`${remote.message} Runner host: ${host}.`);
      binary = providerBinary(provider);
    } catch (error) {
      const step = runCache.get(runId)?.steps[stepDef.name] ?? run.steps[stepDef.name];
      if (step) {
        step.exitCode = 127;
        step.error = error.message;
        persistRun(runId, runCache.get(runId) ?? run);
      }
      console.error(`[pipeline] Refused step "${stepDef.name}" (run: ${runId}): ${error.message}`);
      return [];
    }
  }
  if (route) {
    const stepState = runCache.get(runId)?.steps[stepDef.name] ?? run.steps[stepDef.name];
    if (stepState) stepState.routing = route.routing;
  }
  const runnerId = groupConfig.runner;
  const runner = runnerId ? getRunner(runnerId) : { type: 'local' };
  const isRemote = runner && runner.type === 'ssh';
  // The parallel agents share one step error: it warns until every remote stop is confirmed.
  const doubts = new Map();
  const withDoubts = error => [error, ...new Set(doubts.values())].join(' ');

  for (let i = 0; i < count; i++) {
    let prompt = stepDef.prompt || '';

    // ── Resolve contentSource if prompt is missing or we want to augment ──
    if (stepDef.contentSource && !prompt) {
      try {
        const sourceJson = JSON.stringify(stepDef.contentSource).replace(/'/g, "'\\''");
        // Use URL to get current directory robustly
        const scriptPath = join(dirname(new URL(import.meta.url).pathname), 'resolve-content.js');
        prompt = execSync(`node ${scriptPath} '${sourceJson}'`, { 
          cwd: run.cwd || cwd, 
          encoding: 'utf-8' 
        }).trim();
      } catch (err) {
        console.error(`[daemon] Failed to resolve contentSource for step ${stepDef.name}: ${err.message}`);
        prompt = `Failed to resolve content source: ${err.message}`;
      }
    }

    if (bounceReason) {
      prompt = `${prompt}\n\n⚠️ BOUNCE BACK: предыдущая попытка была отклонена следующим шагом.\nПричина: ${bounceReason}\nДополни и улучши результат.`;
    }

    if (count > 1) {
      prompt = `[Agent ${i + 1}/${count}]\n\n${prompt}`;
    }

    // Inject pipeline context
    prompt = `[Pipeline: ${run.pipelineName}, Step: ${stepDef.name}, Run: ${runId}]\n\nTask:\n${prompt}\n\nWhen finished, call signal_step_complete with step_name "${stepDef.name}" and run_id "${runId}".`;

    let model = route?.model ?? null;
    let reasoningEffort = stepDef.reasoningEffort
      ?? stepDef.reasoning_effort
      ?? groupProfile.profile?.reasoningEffort
      ?? groupProfile.profile?.reasoning_effort
      ?? groupConfig.reasoningEffort
      ?? groupConfig.reasoning_effort;
    let serviceTier = stepDef.serviceTier
      ?? stepDef.service_tier
      ?? groupProfile.profile?.serviceTier
      ?? groupProfile.profile?.service_tier
      ?? groupConfig.serviceTier
      ?? groupConfig.service_tier;

    if (skill) {
      // Skills can be active via prompt injection, as we do for scheduled tasks
      prompt = `Activate skill "${skill}" first.\n\n${prompt}`;
    }
    const claude = stepDef.type === 'execution_node' ? null : claudeStepControls(provider, 'pipeline', route?.routing ?? null, reasoningEffort, host, run.cwd || cwd);
    const args = route ? [...buildCliArgs(provider, prompt, {
      approvalMode: stepDef.approvalMode || 'yolo',
      model,
      reasoningEffort,
      stage: 'pipeline',
      controlled: Boolean(claude) && !isRemote,
      serviceTier,
    }), ...(claude?.args ?? [])] : [];
    if (provider === 'antigravity' && (policy || groupConfig.include_dirs?.length > 0)) {
      const notes = [];
      if (policy) notes.push(`Policy file requested by scheduler: ${policy}`);
      if (groupConfig.include_dirs?.length > 0) notes.push(`Additional directories: ${groupConfig.include_dirs.join(', ')}`);
      args[1] = `[AGENT POOL EXECUTION NOTES]\n${notes.join('\n')}\n[/AGENT POOL EXECUTION NOTES]\n\n${args[1]}`;
    }

    let spawnCmd, spawnArgs, spawnOpts;
    if (stepDef.type === 'execution_node') {
      spawnCmd = 'sh';
      spawnArgs = ['-c', stepDef.command || prompt];
      spawnOpts = {
        cwd: run.cwd || cwd,
        env: {
          ...shellEnvironment(),
          PIPELINE_RUN_ID: runId,
          PIPELINE_STEP: stepDef.name
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      };
      if (count > 1) spawnOpts.env.AGENT_INDEX = String(i);
    } else if (isRemote) {
      const ssh = buildSshSpawn(runner, args, run.cwd || cwd, binary, remoteProviderEnv(provider));
      spawnCmd = ssh.command;
      spawnArgs = ssh.args;
      spawnOpts = { stdio: ['pipe', 'pipe', 'pipe'], detached: true };
    } else {
      spawnCmd = binary;
      spawnArgs = args;
      const currentDepth = parseInt(process.env.AGENT_POOL_DEPTH ?? '0');
      spawnOpts = {
        cwd: run.cwd || cwd,
        env: createProviderEnv(provider, {
          ...process.env,
          TERM: 'dumb',
          CI: '1',
          AGENT_POOL_DEPTH: String(currentDepth + 1),
          ...(claude?.env ?? {}),
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      };
      if (count > 1) spawnOpts.env.AGENT_INDEX = String(i);
    }

    const child = spawn(spawnCmd, spawnArgs, spawnOpts);
    claude?.attach(child);
    let stderr = '';
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      if (!claude) return;
      stdout += chunk.toString();
      claude.feed(chunk);
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 4000) stderr += chunk.toString();
    });

    const recordExit = (code, signal) => {
      const currentRun = runCache.get(runId);
      const step = currentRun?.steps[stepDef.name];
      // A process stopped for a bounce says nothing about the attempt that follows it.
      if (!step?.pids?.includes(child.pid)) return;
      if (code !== 0) {
        step.exitCode = code ?? 1;
        step.error = withDoubts(boundedProcessError(stderr || (signal ? `Process was ended by ${signal}` : ''), code));
      } else if (step.exitCode === null) {
        step.exitCode = 0;
        step.error = null;
      }
      persistRun(runId, currentRun);
    };
    // A descendant can hold the streams open, which delays the close.
    child.once('exit', recordExit);
    child.on('close', (code, signal) => {
      const check = claude?.finish(extractResponse(provider, stdout).events) ?? null;
      // Update step exit code in in-memory state directly (same process)
      const currentRun = runCache.get(runId);
      if (currentRun?.steps[stepDef.name] && check) currentRun.steps[stepDef.name].routeCheck = check.routeCheck;
      if (currentRun?.steps[stepDef.name] && check?.failed) {
        currentRun.steps[stepDef.name].exitCode = code || 1;
        if (check.doubt) doubts.set(child, check.doubt);
        const step = currentRun.steps[stepDef.name];
        const { startedAt } = step;
        step.error = withDoubts(check.error);
        persistRun(runId, currentRun);
        check.remoteStop?.then((isStopped) => {
          if (!isStopped) return;
          doubts.delete(child);
          if (doubts.size || step.startedAt !== startedAt) return;
          step.error = check.error;
          persistRun(runId, currentRun);
        });
      } else {
        recordExit(code, signal);
      }
      console.error(`[pipeline] Step "${stepDef.name}" [pid ${child.pid}] exited (code: ${code}, run: ${runId})`);
    });

    child.stdin.end();
    child.unref();

    console.error(`[pipeline] Started step "${stepDef.name}" → pid ${child.pid} (run: ${runId})`);
    pids.push(child.pid);
  }

  return pids;
}


/**
 * Check if a process is alive.
 * @param {number} pid
 * @returns {boolean}
 */
function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

/**
 * Process pipeline runs — consume signals, check triggers, advance steps.
 * Uses in-memory cache for state; persists to disk on changes.
 * @returns {boolean} true if any pipeline is actively running
 */
/**
 * Agent processes this daemon runs now: the running schedules and pipeline steps (one per parallel pid).
 * @param {(startedAt: number) => boolean} [include]
 */
function runningAgentCount(include = () => true) {
  let count = [...scheduleRuns].filter(run => include(run.startedAt)).length;
  for (const run of runCache.values()) {
    if (run.status !== 'running') continue;
    for (const step of Object.values(run.steps ?? {})) {
      if (step.status === 'running' && include(Date.parse(step.startedAt))) count += Math.max(1, step.pids?.length ?? 0);
    }
  }
  return count;
}

/**
 * The provider and model a spawn will use. A refused route, or a shell step without one, keeps the
 * stored names: the spawn reports the refusal.
 *
 * @param {ReturnType<typeof resolveExecutionRoute>|null} route
 * @param {{provider?: string|null, model?: string|null}} stored the schedule or step
 * @returns {{provider: string|null, model: string|null}}
 */
function launchOf(route, stored) {
  if (route?.ok) return route;
  let provider = stored.provider || defaultProvider();
  return {
    provider,
    model: exactModel(provider, explicitModel(stored.model), readModelRouting()) || null,
  };
}

/**
 * The shared host admission for a daemon spawn; a refusal defers the spawn to a later tick. A disabled
 * provider is not a wait: it is left to the spawn, whose route refusal fails the run or step.
 *
 * @param {{provider: string|null, model: string|null}} launch without a model a limit of any model holds the spawn
 */
function hostAdmission({ provider, model }) {
  // Its own runs plus the agents other launchers hold in the shared ledger (its gated steps are counted once).
  let ledger = getSlotLedger();
  let isOther = admissionId => !String(admissionId).startsWith('daemon:');
  return evaluateHostAdmission({
    runningTaskCount: runningAgentCount() + ledger.liveCountSync(isOther),
    launchingTaskCount: runningAgentCount(startedAt => isLaunching(startedAt)) + ledger.launchingCountSync(isOther),
    provider: provider && isProviderEnabled(provider) ? provider : null,
    model,
  });
}

/**
 * Host admission of a pipeline step, and for a remote one also the usage window its host reported used up. A step of
 * a rotating group is admitted when one of its profiles is free; the check takes no turn of the rotation.
 *
 * @param {object} stepDef
 * @param {object} run
 */
function stepAdmission(stepDef, run) {
  if (stepDef.type === 'execution_node') return hostAdmission(launchOf(null, stepDef));
  let groupConfig = (stepDef.group && getGroup(run.cwd || cwd, stepDef.group)) || {};
  let host = stepHost(groupConfig);
  let decide = profile => {
    let { provider, model } = stepLaunch(stepDef, profile);
    let admission = hostAdmission({ provider, model });
    let limit = admission.admitted && host ? availabilityRefusal(provider, { host, model }) : null;
    return limit && !limit.terminal ? {
      admitted: false,
      reason: limit.reason,
      message: `${limit.message} Runner host: ${host}.`,
    } : admission;
  };
  let profiles = stepDef.group ? groupProfiles(groupConfig) : [{ provider: null, model: null }];
  let first = decide(profiles[0]);
  if (first.admitted || groupConfig.rotation_mode !== 'round_robin') return first;
  return profiles.slice(1).map(decide).find(({ admitted }) => admitted) ?? first;
}

function logStepDeferred(stepDef, admission, runId) {
  const why = admission.message ?? `group at capacity (group: ${admission.group})`;
  console.error(`[pipeline] step deferred (step "${stepDef.name}", run: ${runId}): ${why}`);
}

function tickPipelines() {
  // Pick up new runs added to disk since last tick (e.g., from runPipeline)
  const runStateDir = runsDir();
  if (existsSync(runStateDir)) {
    for (const f of readdirSync(runStateDir).filter(f => f.endsWith('.json') && !f.includes('.signal-') && !f.endsWith('.tmp'))) {
      const runId = f.replace('.json', '');
      if (!runCache.has(runId)) {
        const run = readRunFile(join(runStateDir, f));
        if (run) {
          runCache.set(runId, run);
          console.error(`[pipeline] Picked up new run: ${runId}`);
        }
      }
    }
  }

  const pipelinesDir = getPipelinesDir();
  let hasActive = false;

  // Iterate over a copy of keys to allow modification of runCache during iteration
  for (const runId of Array.from(runCache.keys())) {
    const run = runCache.get(runId);

    // Evict completed runs from cache (memory leak fix)
    if (run.status !== 'running') {
      // Clean up any orphaned/late signals for completed runs
      const lateSignals = consumeSignals(cwd, runId);
      if (lateSignals.length > 0) {
        deleteSignals(cwd, lateSignals);
        console.error(`[pipeline] Cleaned ${lateSignals.length} orphaned signal(s) for completed run ${runId}`);
      }
      runCache.delete(runId);
      continue;
    }
    hasActive = true;

    // Load pipeline definition
    let pipeline;
    try {
      pipeline = JSON.parse(readFileSync(join(pipelinesDir, `${run.pipeline}.json`), 'utf-8'));
    } catch {
      console.error(`[pipeline] Could not load pipeline definition for run ${runId}: ${run.pipeline}.json`);
      continue;
    }

    // 1. Consume and apply signal files
    const signals = consumeSignals(cwd, runId);
    let modified = false;

    if (signals.length > 0) {
      modified = applySignals(run, signals, pipeline);
      if (modified) {
        // Durability: persist state BEFORE deleting signals
        persistRun(runId, run);
        deleteSignals(cwd, signals);
      }
    }

    // 2. Process each step
    for (const stepDef of pipeline.steps) {
      const step = run.steps[stepDef.name];
      if (!step) continue;

      // ── Handle bounce_pending: re-run the step ──
      if (step.status === 'bounce_pending') {
        const admission = admitStep(getSlotLedger(), {
          stepDef,
          run,
          runId,
          getGroup,
          cwd,
          hostAdmission: () => stepAdmission(stepDef, run),
        });
        if (!admission.admitted) {
          logStepDeferred(stepDef, admission, runId);
          continue;
        }
        step.status = 'running';
        step.startedAt = new Date().toISOString();
        step.admissionId = admission.admissionId;
        const pids = spawnStep(stepDef, run, runId, step.lastBounceReason);
        step.pids = pids;
        if (pids.length > 0) {
          step.pid = pids[0];
          redeemStepSlot(getSlotLedger(), step.admissionId, { runId, stepName: stepDef.name, pid: pids[0] });
        }
        modified = true;
        continue;
      }

      // ── Handle running steps: check if process died ──
      if (step.status === 'running') {
        const pids = step.pids?.length > 0 ? step.pids : (step.pid ? [step.pid] : []);
        if (pids.length === 0) {
          // Refused before spawn (unknown provider): fail the step and free its slot.
          if (step.exitCode !== null && step.exitCode !== undefined && step.exitCode !== 0) {
            step.status = 'failed';
            step.completedAt = new Date().toISOString();
            releaseStepSlot(getSlotLedger(), step.admissionId);
            step.admissionId = null;
            if (pipeline.onError === 'stop') {
              run.status = 'failed';
              run.completedAt = new Date().toISOString();
            }
            modified = true;
          }
          continue;
        }

        let livingPids = 0;
        for (const pid of pids) if (isAlive(pid)) livingPids++;

        // The exit of a process this daemon did not start is unknown.
        if (livingPids === 0 && step.exitCode === null) {
          step.exitCode = 1;
          step.error = 'The process ended without a known exit code.';
        }

        const isParallel = pids.length > 1;

        if (isParallel) {
          // Parallel semantics: rely entirely on exit codes
          if (step.exitCode !== null && step.exitCode !== 0) {
            // Fail fast: kill siblings
            for (const pid of pids) if (isAlive(pid)) killGroup(pid);

            step.status = 'failed';
            step.completedAt = new Date().toISOString();
            releaseStepSlot(getSlotLedger(), step.admissionId);
            step.admissionId = null;
            console.error(`[pipeline] Step "${stepDef.name}" parallel failed (exit: ${step.exitCode})`);
            if (pipeline.onError === 'stop') {
              run.status = 'failed';
              run.completedAt = new Date().toISOString();
            }
            modified = true;
          } else if (livingPids === 0) {
            // All dead and no errors
            step.status = 'success';
            step.completedAt = new Date().toISOString();
            releaseStepSlot(getSlotLedger(), step.admissionId);
            step.admissionId = null;
            console.error(`[pipeline] Step "${stepDef.name}" parallel completed successfully`);
            modified = true;
          }
        } else {
          // Sequential semantics (count 1)
          const pid = pids[0];
          if (!isAlive(pid)) {
            // Process is dead — did agent signal?
            if (!step.signaled) {
              // Auto-fallback: check exit code
              if (step.exitCode === 0) {
                // Treat as success (agent forgot to signal)
                step.status = 'success';
                step.completedAt = new Date().toISOString();
                console.error(`[pipeline] Step "${stepDef.name}" auto-completed (pid dead, exit: ${step.exitCode})`);
              } else {
                // Failed
                step.status = 'failed';
                step.completedAt = new Date().toISOString();
                console.error(`[pipeline] Step "${stepDef.name}" failed (exit: ${step.exitCode})`);
                if (pipeline.onError === 'stop') {
                  run.status = 'failed';
                  run.completedAt = new Date().toISOString();
                }
              }
              releaseStepSlot(getSlotLedger(), step.admissionId);
              step.admissionId = null;
              modified = true;
            }
          }
        }
        continue;
      }

      // ── Handle pending steps: check trigger ──
      if (step.status === 'pending') {
        let shouldStart = false;

        if (stepDef.trigger === 'start') {
          // First step — always start
          shouldStart = true;
        } else if (stepDef.trigger?.type === 'on_complete') {
          const depStep = run.steps[stepDef.trigger.step];
          shouldStart = depStep?.status === 'success';
        } else if (stepDef.trigger?.type === 'on_complete_all') {
          // Fan-in: wait for ALL listed steps to complete
          const deps = stepDef.trigger.steps || [];
          shouldStart = deps.length > 0 && deps.every(
            name => run.steps[name]?.status === 'success',
          );
        } else if (stepDef.trigger?.type === 'on_file') {
          const filePath = join(run.cwd || cwd, stepDef.trigger.path);
          if (existsSync(filePath)) {
            // File exists — check if producing process is dead
            const depStepName = pipeline.steps[pipeline.steps.indexOf(stepDef) - 1]?.name;
            const depStep = depStepName ? run.steps[depStepName] : null;
            if (!depStep?.pid || !isAlive(depStep.pid)) {
              shouldStart = true;
            }
          }
        }

        if (shouldStart && run.status === 'running') {
          const admission = admitStep(getSlotLedger(), {
            stepDef,
            run,
            runId,
            getGroup,
            cwd,
            hostAdmission: () => stepAdmission(stepDef, run),
          });
          if (!admission.admitted) {
            logStepDeferred(stepDef, admission, runId);
            continue;
          }
          step.status = 'running';
          step.startedAt = new Date().toISOString();
          step.admissionId = admission.admissionId;
          const pids = spawnStep(stepDef, run, runId);
          step.pids = pids;
          if (pids.length > 0) {
            step.pid = pids[0];
            redeemStepSlot(getSlotLedger(), step.admissionId, { runId, stepName: stepDef.name, pid: pids[0] });
          }
          modified = true;
        }
      }

      // ── Handle waiting_bounce: restart when bounced step completes ──
      if (step.status === 'waiting_bounce') {
        const depStepName = stepDef.trigger?.step;
        if (depStepName && run.steps[depStepName]?.status === 'success') {
          const admission = admitStep(getSlotLedger(), {
            stepDef,
            run,
            runId,
            getGroup,
            cwd,
            hostAdmission: () => stepAdmission(stepDef, run),
          });
          if (!admission.admitted) {
            logStepDeferred(stepDef, admission, runId);
            continue;
          }
          step.status = 'running';
          step.startedAt = new Date().toISOString();
          step.admissionId = admission.admissionId;
          const pids = spawnStep(stepDef, run, runId);
          step.pids = pids;
          if (pids.length > 0) {
            step.pid = pids[0];
            redeemStepSlot(getSlotLedger(), step.admissionId, { runId, stepName: stepDef.name, pid: pids[0] });
          }
          modified = true;
        }
      }
    }

    // Check if all steps are done
    const allDone = Object.values(run.steps).every(s =>
      s.status === 'success' || s.status === 'failed' || s.status === 'skipped' || s.status === 'cancelled',
    );
    if (allDone && run.status === 'running') {
      const hasFailed = Object.values(run.steps).some(s => s.status === 'failed');
      run.status = hasFailed ? 'failed' : 'success';
      run.completedAt = new Date().toISOString();
      modified = true;
      console.error(`[pipeline] Run ${runId} completed: ${run.status}`);
    }

    if (modified) {
      persistRun(runId, run);
    }
  }

  return hasActive;
}

// ─── Main loop ──────────────────────────────────────────────

function tick() {
  const now = new Date();
  // Self-heal: reclaim dead-pid/stale ledger slots in the server-down topology
  // so a crashed daemon-spawned step never permanently holds a group's capacity.
  try { getSlotLedger().sweepSync(); }
  catch (err) { console.error(`[pipeline] ledger sweep failed: ${err.message}`); }
  let schedules = [];
  let schedulesDamaged = false;
  try {
    schedules = readSchedules();
  } catch (error) {
    reportCorrupt(error);
    schedulesDamaged = true;
  }
  const hasActivePipeline = tickPipelines();

  if (schedules.length === 0 && !schedulesDamaged && !hasActivePipeline) {
    // No work — check for pipeline definitions before exiting
    const pipelinesDir = getPipelinesDir();
    const runStateDir = runsDir();
    const hasRuns = existsSync(runStateDir) && readdirSync(runStateDir).some(f => f.endsWith('.json'));
    if (!hasRuns) {
      console.error('[scheduler] No schedules or active pipelines. Daemon exiting.');
      releaseLock();
      process.exit(0);
    }
  }

  for (const schedule of schedules) {
    if (!schedule.cron || !schedule.prompt) continue;

    // A run deferred for host capacity starts once the host admits it (one deferred run at most).
    if (schedule.deferredSince) {
      const admission = hostAdmission(launchOf(scheduleRoute(schedule), schedule));
      if (!admission.admitted) continue;
      const deferredLock = join(cwd, '.agent', 'locks', `${schedule.id}_deferred_${Date.parse(schedule.deferredSince)}.lock`);
      try {
        mkdirSync(dirname(deferredLock), { recursive: true });
        writeFileSync(deferredLock, String(process.pid), { flag: 'wx' });
      } catch {
        continue; // Another daemon started it
      }
      executeSchedule(schedule);
      continue;
    }

    // Check if cron matches current minute
    if (!matchesCron(schedule.cron, now)) continue;

    // Deduplicate: don't run if already ran this minute
    if (schedule.lastRun) {
      const lastRun = new Date(schedule.lastRun);
      if (lastRun.getFullYear() === now.getFullYear() &&
          lastRun.getMonth() === now.getMonth() &&
          lastRun.getDate() === now.getDate() &&
          lastRun.getHours() === now.getHours() &&
          lastRun.getMinutes() === now.getMinutes()) {
        continue; // Already ran this minute
      }
    }

    // Atomic execution lock (prevents dual-daemon runs)
    const lockFile = join(cwd, '.agent', 'locks', `${schedule.id}_${now.getTime()}.lock`);
    try {
      mkdirSync(dirname(lockFile), { recursive: true });
      writeFileSync(lockFile, String(process.pid), { flag: 'wx' }); // wx = fail if exists
    } catch {
      continue; // Another daemon got the lock
    }

    const admission = hostAdmission(launchOf(scheduleRoute(schedule), schedule));
    if (!admission.admitted) {
      updateSchedule(schedule.id, {
        lastRun: now.toISOString(),
        deferredSince: now.toISOString(),
      });
      console.error(`[scheduler] Deferred: ${schedule.id}: ${admission.message}`);
      continue;
    }
    executeSchedule(schedule);
  }

  // Adaptive polling: fast when pipeline active, slow otherwise
  const nextTickMs = hasActivePipeline ? ACTIVE_POLL_INTERVAL_MS : POLL_INTERVAL_MS;
  setTimeout(tick, nextTickMs);
}

// ─── Startup ────────────────────────────────────────────────────

acquireLock();
loadRunCache();

process.on('SIGINT', () => { releaseLock(); process.exit(0); });
process.on('SIGTERM', () => { releaseLock(); process.exit(0); });

console.error(`[scheduler] Daemon started (pid ${process.pid}, cwd: ${cwd})`);
console.error(`[scheduler] Adaptive polling: 3s active / 30s idle`);

// Start the loop
tick();
