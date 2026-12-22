import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { builtInModelRouting, mergeModelRouting } from '../src/runner/model-routing.js';
import {
  CONSULTATION_MODES,
  CONSULTATION_RESOURCES,
  consultationPolicyErrors,
  resolveConsultation,
} from '../src/runner/consultation-modes.js';
import { claudeRunControls, claudeRunGuard, decideToolUse } from '../src/runner/claude-run-guard.js';
import { taskScopeOf, consultationScope } from '../src/runner/agent-access.js';
import { consultPeer, consultationAnswer, evidenceOf, peerPrompt } from '../src/tools/consult.js';
import { joinAnswerTurns } from '../src/runner/run-answer.js';
import { completeTask, createTask, listAllTasks, removeTask } from '../src/tools/results.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-consult-modes-'));
const noAccess = {
  enforced: false,
  deniedIds: [],
};
const admitted = () => ({
  admitted: true,
  load: null,
});

function policyWith(override) {
  return mergeModelRouting(builtInModelRouting(), override);
}

function guardFor(mode, resources = [...CONSULTATION_RESOURCES], access = noAccess) {
  return claudeRunGuard({
    stage: 'consult',
    access,
    consultation: {
      mode,
      resources,
      root: ROOT,
    },
  }, builtInModelRouting());
}

function decide(guard, tool_name, tool_input = {}) {
  return decideToolUse({
    tool_name,
    tool_input,
  }, guard, { admit: admitted });
}

describe('consultation modes: resolution', () => {
  it('defaults to advisory, which reads nothing', () => {
    let grant = resolveConsultation(builtInModelRouting());
    assert.equal(grant.ok, true);
    assert.equal(grant.mode, 'advisory');
    assert.deepEqual(grant.resources, []);
    assert.equal(grant.sources.mode, 'global');
  });

  it('grants a requested reading mode every allowed resource, or the requested subset', () => {
    let all = resolveConsultation(builtInModelRouting(), { mode: 'investigative' });
    assert.deepEqual(all.resources, [...CONSULTATION_RESOURCES]);
    assert.equal(all.sources.mode, 'request');
    let some = resolveConsultation(builtInModelRouting(), {
      mode: 'review',
      resources: [
        'git',
        'projectFiles',
      ],
    });
    assert.deepEqual(some.resources, [
      'projectFiles',
      'git',
    ]);
  });

  it('takes the most specific allowed default: global, project, role, stage, task', () => {
    let policy = policyWith({
      consultations: {
        mode: 'investigative',
        roles: {
          auditor: {
            mode: 'review',
          },
        },
      },
      projects: {
        alpha: {
          consultations: {
            stages: {
              execute: {
                mode: 'advisory',
              },
            },
          },
        },
      },
    });
    assert.equal(resolveConsultation(policy).mode, 'investigative');
    assert.equal(resolveConsultation(policy, { role: 'auditor' }).mode, 'review');
    let staged = resolveConsultation(policy, {
      projectId: 'alpha',
      role: 'auditor',
      stage: 'execute',
    });
    assert.equal(staged.mode, 'advisory');
    assert.equal(staged.sources.mode, 'stage');
    let tasked = resolveConsultation(policy, {
      projectId: 'alpha',
      role: 'auditor',
      stage: 'execute',
      task: {
        mode: 'investigative',
      },
    });
    assert.equal(tasked.mode, 'investigative');
    assert.equal(tasked.sources.mode, 'task');
  });

  it('only narrows modes and resources: a later layer cannot widen an earlier one', () => {
    let policy = policyWith({
      consultations: {
        modes: [
          'advisory',
          'investigative',
        ],
        resources: [
          'projectFiles',
          'git',
        ],
      },
      projects: {
        alpha: {
          consultations: {
            modes: [
              'review',
              'investigative',
            ],
            resources: [
              'git',
              'teamMemory',
            ],
          },
        },
      },
    });
    let grant = resolveConsultation(policy, {
      projectId: 'alpha',
      mode: 'investigative',
    });
    assert.deepEqual(grant.resources, ['git']);
    let review = resolveConsultation(policy, {
      projectId: 'alpha',
      mode: 'review',
    });
    assert.equal(review.ok, false);
    assert.equal(review.reason, 'consultation_mode_not_allowed');
    let memory = resolveConsultation(policy, {
      projectId: 'alpha',
      mode: 'investigative',
      resources: ['teamMemory'],
    });
    assert.equal(memory.reason, 'consultation_resource_not_allowed');
  });

  it('falls back to an allowed mode when the inherited default is narrowed away', () => {
    let policy = policyWith({
      consultations: {
        mode: 'investigative',
      },
    });
    let grant = resolveConsultation(policy, {
      task: {
        modes: ['advisory'],
      },
    });
    assert.equal(grant.mode, 'advisory');
  });

  it('refuses unknown modes and resources, no allowed mode, and a layer that turns consultations off', () => {
    assert.equal(resolveConsultation(builtInModelRouting(), { mode: 'execute' }).reason, 'unknown_consultation_mode');
    assert.equal(resolveConsultation(builtInModelRouting(), {
      mode: 'investigative',
      resources: ['shell'],
    }).reason, 'unknown_consultation_resource');
    let none = policyWith({
      consultations: {
        modes: ['advisory'],
      },
      projects: {
        alpha: {
          consultations: {
            modes: ['review'],
          },
        },
      },
    });
    assert.equal(resolveConsultation(none, { projectId: 'alpha' }).reason, 'consultation_mode_not_allowed');
    let off = policyWith({
      projects: {
        alpha: {
          consultations: {
            enabled: false,
          },
        },
      },
    });
    let refused = resolveConsultation(off, { projectId: 'alpha' });
    assert.equal(refused.reason, 'consultations_disabled');
    assert.match(refused.message, /project/);
  });

  it('validates the policy fields at every layer', () => {
    assert.deepEqual(consultationPolicyErrors(builtInModelRouting()), []);
    let errors = consultationPolicyErrors({
      consultations: {
        mode: 'execute',
        modes: ['advisory'],
        resources: ['shell'],
        roles: {
          auditor: {
            mode: 'review',
            modes: ['advisory'],
          },
        },
      },
      projects: {
        alpha: {
          consultations: {
            enabled: 'yes',
          },
        },
      },
    });
    assert.deepEqual(errors, [
      'modelRouting.consultations.mode: must be one of advisory, investigative, review',
      'modelRouting.consultations.resources: must be a list of teamMemory, projectFiles, projectGraph, git',
      'modelRouting.consultations.mode: must be one of the layer\'s own modes',
      'modelRouting.consultations.roles.auditor.mode: must be one of the layer\'s own modes',
      'modelRouting.projects.alpha.consultations.enabled: must be true or false',
    ]);
  });

  it('keeps the task layer in the task scope and in the consultation scope', () => {
    let scope = taskScopeOf({
      schema: 'task-scope/v1',
      fingerprint: 'abc',
      write: ['docs'],
      consultation: {
        modes: [
          'advisory',
          'bogus',
        ],
      },
    });
    assert.deepEqual(scope.consultation, {
      modes: ['advisory'],
    });
    let consult = consultationScope(scope, 'peer-reviewer');
    assert.deepEqual(consult.consultation, scope.consultation);
    assert.deepEqual(consult.write, []);
  });
});

describe('consultation modes: run guard', () => {
  it('makes every consultation read-only, hooks every tool and narrows the built-in tools', () => {
    let advisory = guardFor('advisory', []);
    assert.equal(advisory.readOnly, true);
    let controls = claudeRunControls(advisory, { hookCommand: 'hook' });
    assert.match(controls.args[controls.args.indexOf('--settings') + 1], /"matcher":"\*"/);
    assert.equal(controls.args[controls.args.indexOf('--tools') + 1], '');
    let reading = claudeRunControls(guardFor('investigative', ['git']), { hookCommand: 'hook' });
    assert.equal(reading.args[reading.args.indexOf('--tools') + 1], 'Bash');
    let files = claudeRunControls(guardFor('review', ['projectFiles', 'teamMemory']), { hookCommand: 'hook' });
    assert.equal(files.args[files.args.indexOf('--tools') + 1], 'Read,Glob,Grep,Bash');
  });

  it('runs no tool in an advisory consultation', () => {
    let guard = guardFor('advisory', []);
    for (let [tool, input] of [
      ['Read', { file_path: path.join(ROOT, 'a.js') }],
      ['Bash', { command: 'git log -1' }],
      ['mcp__agent-portal__call_tool', { name: 'get_skeleton', arguments: {} }],
    ]) {
      assert.match(decide(guard, tool, input), /advisory consultation runs no tools/);
    }
  });

  it('reads granted resources in its checkout and refuses everything else', () => {
    let guard = guardFor('investigative');
    assert.equal(decide(guard, 'Read', { file_path: path.join(ROOT, 'src/a.js') }), null);
    assert.equal(decide(guard, 'Grep', { pattern: 'x' }), null);
    assert.match(decide(guard, 'Read', { file_path: '/etc/hosts' }), /outside it/);
    assert.match(decide(guard, 'Glob', { pattern: '~/.ssh/*' }), /outside it/);
    assert.equal(decide(guard, 'Bash', { command: 'git log --oneline -3 | head -3' }), null);
    assert.equal(decide(guard, 'Bash', { command: 'cat src/a.js' }), null);
    assert.equal(decide(guard, 'Bash', { command: 'npx project-graph-mcp skeleton src' }), null);
    assert.match(decide(guard, 'Bash', { command: `cat ${ROOT}/../other/a.js` }), /outside it/);
    assert.match(decide(guard, 'Bash', { command: 'cat $HOME/.netrc' }), /shell variables/);
    assert.equal(decide(guard, 'mcp__agent-portal__call_tool', { name: 'get_skeleton', arguments: { path: 'src' } }), null);
    assert.equal(decide(guard, 'mcp__agent-portal__call_tool', { name: 'google_docs_read_doc', arguments: { documentId: 'doc-placeholder' } }), null);
    assert.equal(decide(guard, 'mcp__agent-portal__discover_tools', {}), null);
    assert.match(decide(guard, 'mcp__agent-portal__call_tool', { name: 'get_skeleton', arguments: { path: '/etc' } }), /outside it/);
  });

  it('refuses writes, checks, the board, sub-agents and the web in every reading mode', () => {
    for (let mode of ['investigative', 'review']) {
      let guard = guardFor(mode);
      assert.match(decide(guard, 'Write', { file_path: path.join(ROOT, 'a.js') }), /read-only/);
      assert.match(decide(guard, 'Edit', { file_path: path.join(ROOT, 'a.js') }), /read-only/);
      assert.match(decide(guard, 'Bash', { command: 'git commit -am x' }), /read-only/);
      assert.match(decide(guard, 'Bash', { command: 'echo x > a.js' }), /read-only/);
      assert.match(decide(guard, 'Bash', { command: 'npm test' }), /only reads in the shell/);
      assert.match(decide(guard, 'Bash', { command: 'node mcp-agent-portal.js call workflow_board \'{"action":"decompose"}\'' }), /only reads in the shell/);
      assert.match(decide(guard, 'mcp__agent-portal__workflow_board', { action: 'get_board' }), /does not use the board/);
      assert.match(decide(guard, 'mcp__agent-portal__workflow_board', { action: 'decompose' }), /does not use the board/);
      assert.match(decide(guard, 'mcp__agent-portal__call_tool', { name: 'google_docs_update_doc', arguments: {} }), /read-only/);
      assert.match(decide(guard, 'mcp__agent-portal__request_consultation', {}), /read-only/);
      assert.match(decide(guard, 'mcp__agent-portal__get_portal_status', {}), /may not call get_portal_status/);
      assert.match(decide(guard, 'Agent', { subagent_type: 'Explore', prompt: 'x' }), /may not use Agent/);
      assert.match(decide(guard, 'WebFetch', { url: 'https://example.com' }), /may not use WebFetch/);
    }
  });

  it('refuses a resource the grant does not include', () => {
    let guard = guardFor('investigative', ['projectFiles']);
    assert.match(decide(guard, 'Bash', { command: 'git log -1' }), /may not read git/);
    assert.match(decide(guard, 'mcp__agent-portal__call_tool', { name: 'get_skeleton', arguments: {} }), /may not read projectGraph/);
    assert.match(decide(guard, 'mcp__agent-portal__call_tool', { name: 'google_drive_read_file_content', arguments: {} }), /may not read teamMemory/);
    let gitOnly = guardFor('investigative', ['git']);
    assert.match(decide(gitOnly, 'Read', { file_path: path.join(ROOT, 'a.js') }), /may not read projectFiles/);
  });

  it('keeps the denied files of the task scope', () => {
    let guard = guardFor('investigative', [...CONSULTATION_RESOURCES], {
      enforced: true,
      deniedIds: ['tracker-placeholder-0001'],
    });
    assert.match(decide(guard, 'mcp__agent-portal__call_tool', {
      name: 'google_sheets_get_values',
      arguments: { spreadsheetId: 'tracker-placeholder-0001' },
    }), /outside every agent route/);
  });
});

describe('consultation modes: prompt, answer and refusal', () => {
  afterEach(() => {
    delete process.env.AGENT_POOL_MODEL_ROUTING;
  });

  it('states the mode and the granted resources, and the acceptance criteria of a review', () => {
    let advisory = peerPrompt({ context: 'c', proposal: 'p' }, { mode: 'advisory', resources: [], sources: {} });
    assert.match(advisory, /MODE: advisory\. You have no tools/);
    assert.match(advisory, /## Evidence/);
    let review = peerPrompt({
      context: 'c',
      proposal: 'p',
      acceptance: 'criterion one',
      artifacts: 'src/a.js at abc123',
    }, {
      mode: 'review',
      resources: [
        'projectFiles',
        'git',
      ],
      sources: {},
    });
    assert.match(review, /MODE: independent review\. You may read the resources granted to you \(projectFiles, git\)/);
    assert.match(review, /ARTIFACT UNDER REVIEW/);
    assert.match(review, /--- ACCEPTANCE CRITERIA ---\ncriterion one/);
    assert.match(review, /--- ARTIFACT REVISIONS ---\nsrc\/a\.js at abc123/);
  });

  it('returns the mode, the evidence and the guard refusals to the initiator', () => {
    createTask('modes-peer', 'peer', null, 'yolo', ROOT, 'peer-reviewer', null, null, null, null, null, {
      routing: {
        provider: 'claude',
        executor: { required: ['mcp-hub'] },
      },
    });
    completeTask('modes-peer', {
      response: '## Verdict: AGREE\n\n## Reasoning\nok\n\n## Evidence\n- src/a.js at abc123: exports one function\n',
      stats: {
        tokens: { total: 10 },
        cost: 0.001,
        guard: { refused: 1 },
      },
    });
    let answer = consultationAnswer('modes-peer', null, { mode: 'investigative', resources: ['projectFiles'], sources: {} });
    assert.equal(answer.structuredContent.mode, 'investigative');
    assert.equal(answer.structuredContent.evidence, '- src/a.js at abc123: exports one function');
    assert.equal(answer.structuredContent.guardRefusals, 1);
    assert.deepEqual(answer.structuredContent.routing.executor.required, ['mcp-hub']);
    assert.match(answer.content[0].text, /\(investigative\) finished/);
    assert.equal(evidenceOf('## Verdict: AGREE'), null);
    removeTask('modes-peer');
  });

  it('reads the verdict of the last turn that states one', () => {
    let first = '## Verdict: AGREE\n\n## Evidence\n- first reading\n';
    let revised = '## Verdict: DISAGREE\n\n## Evidence\n- second reading\n';
    let remark = 'The background task has finished.';
    createTask('turns-peer', 'peer', null, 'yolo', ROOT, 'peer-reviewer');
    completeTask('turns-peer', {
      response: joinAnswerTurns([first, revised, remark]),
    });
    let answer = consultationAnswer('turns-peer', null).structuredContent;
    assert.equal(answer.verdict, 'DISAGREE');
    assert.equal(answer.evidence, '- second reading');
    removeTask('turns-peer');
  });

  it('refuses a mode the policy does not allow before anything starts', async () => {
    process.env.AGENT_POOL_MODEL_ROUTING = JSON.stringify({
      consultations: {
        modes: ['advisory'],
      },
    });
    let before = listAllTasks().length;
    let result = await consultPeer({
      context: 'c',
      proposal: 'p',
      mode: 'investigative',
    }, ROOT);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.reason, 'consultation_mode_not_allowed');
    assert.equal(listAllTasks().length, before);
  });

  it('lists every mode once', () => {
    assert.deepEqual(CONSULTATION_MODES, [
      'advisory',
      'investigative',
      'review',
    ]);
  });
});
