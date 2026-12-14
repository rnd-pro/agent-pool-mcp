#!/usr/bin/env node
/**
 * Shell door of the capability core, for scripts and workflow steps that are not agent runs:
 *
 *   node src/capabilities/cli.js run <capability> --input '<json>' [--project P] [--workflow W] [--step S]
 *        [--task T] [--run-id R] [--request-id ID] [--resource ID] [--pin ID@MODEL] [--role ROLE]
 *   node src/capabilities/cli.js import <file>             put a file into the artifact store, print its ref
 *   node src/capabilities/cli.js preview <capability> [--project P] [--workflow W] [--step S] [--resource ID]
 *   node src/capabilities/cli.js availability
 *   node src/capabilities/cli.js records [--task T] [--limit N]
 *   node src/capabilities/cli.js cancel <invocation>
 *
 * Output is JSON on stdout. SIGINT or SIGTERM cancels a running `run` (its lease is released, nothing is
 * published). Exit status: 0 success, 2 refused, 3 failed or cancelled, 64 usage error.
 *
 * @module agent-pool/capabilities/cli
 */
import { parseArgs } from 'node:util';

import { artifactStore } from './artifacts.js';
import { availabilityFrom, checkAvailability } from './availability.js';
import { adaptersFor } from './extensions.js';
import { cancelInvocation, invokeCapability } from './invoke.js';
import { readCapabilityPolicy } from './policy.js';
import { listRecords, recordsDir } from './records.js';
import { resolveCapabilityRoute } from './resolve.js';
import { OperationLedger } from '../operations/operation-ledger.js';

/** @type {import('node:util').ParseArgsOptionsConfig} */
const OPTIONS = {
  input: {
    type: 'string',
  },
  project: {
    type: 'string',
  },
  workflow: {
    type: 'string',
  },
  step: {
    type: 'string',
  },
  task: {
    type: 'string',
  },
  'run-id': {
    type: 'string',
  },
  'request-id': {
    type: 'string',
  },
  resource: {
    type: 'string',
  },
  pin: {
    type: 'string',
  },
  role: {
    type: 'string',
  },
  limit: {
    type: 'string',
  },
};

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function runLayer(values) {
  let run = {};
  if (values.resource) run.resource = values.resource;
  if (values.pin) run.pin = values.pin;
  return Object.keys(run).length ? run : null;
}

const COMMANDS = {
  async run(positionals, values) {
    let controller = new AbortController();
    let stop = () => controller.abort(new Error('cancelled by signal'));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    let outcome = await invokeCapability({
      capability: positionals[0],
      input: JSON.parse(values.input ?? '{}'),
      projectId: values.project ?? null,
      workflowId: values.workflow ?? null,
      stepId: values.step ?? null,
      taskId: values.task ?? null,
      runId: values['run-id'] ?? null,
      requestId: values['request-id'] ?? null,
      run: runLayer(values),
      consumer: values.role ? {
        role: values.role,
      } : null,
      signal: controller.signal,
    });
    print(outcome);
    if (outcome.ok) return 0;
    return outcome.state === 'refused' ? 2 : 3;
  },
  async import(positionals) {
    print({
      ref: artifactStore().put(positionals[0]),
    });
    return 0;
  },
  async preview(positionals, values) {
    let policy = readCapabilityPolicy();
    let states = await checkAvailability(policy, {
      adapters: await adaptersFor(policy),
      capability: positionals[0],
    });
    print(resolveCapabilityRoute({
      capability: positionals[0],
      projectId: values.project ?? null,
      workflowId: values.workflow ?? null,
      stepId: values.step ?? null,
      run: runLayer(values),
      consumer: values.role ? {
        role: values.role,
      } : null,
    }, policy, {
      availability: availabilityFrom(states),
    }));
    return 0;
  },
  async availability() {
    let policy = readCapabilityPolicy();
    print(await checkAvailability(policy, {
      adapters: await adaptersFor(policy),
      fresh: true,
    }));
    return 0;
  },
  async records(_positionals, values) {
    print(listRecords(recordsDir(new OperationLedger().dir), {
      taskId: values.task ?? null,
      limit: values.limit ? Number(values.limit) : 50,
    }));
    return 0;
  },
  async cancel(positionals) {
    print(await cancelInvocation(positionals[0]));
    return 0;
  },
};

let { positionals, values } = parseArgs({
  args: process.argv.slice(2),
  options: OPTIONS,
  allowPositionals: true,
});
let [command, ...rest] = positionals;
if (!Object.hasOwn(COMMANDS, command)) {
  process.stderr.write('usage: cli.js run|import|preview|availability|records|cancel ... (see the file header)\n');
  process.exit(64);
}
process.exitCode = await COMMANDS[command](rest, values);
