import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { applyInstallationProfile, describeInstallationProfile, profileEnv } from '../src/runner/installation-profile.js';

describe('installation profile', () => {
  it('moves every CLI home and the portal state under the profile root, keeping explicit values', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-profile-'));
    try {
      const env = { AGENT_POOL_PROFILE_DIR: root, CODEX_HOME: '/explicit/codex' };
      const { applied } = applyInstallationProfile(env);
      assert.equal(env.CLAUDE_CONFIG_DIR, path.join(root, 'claude'));
      assert.equal(env.KIMI_CODE_HOME, path.join(root, 'kimi'));
      assert.equal(env.AGENT_PORTAL_CONFIG_DIR, path.join(root, 'portal'));
      assert.equal(env.CODEX_HOME, '/explicit/codex');
      assert.equal(applied.CODEX_HOME, undefined);
      assert.ok(fs.statSync(path.join(root, 'claude')).isDirectory());
      const described = describeInstallationProfile(env);
      assert.match(described.homes.claude.signIn, /^CLAUDE_CONFIG_DIR=.* claude/);
      assert.equal(described.homes.portal.signIn, null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('two profiles never share a home', () => {
    const a = profileEnv('/profiles/worker-a');
    const b = profileEnv('/profiles/worker-b');
    for (const key of Object.keys(a)) assert.notEqual(a[key], b[key]);
    assert.deepEqual(profileEnv(null), {});
  });
});
