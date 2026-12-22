// Copyright 2026 Andrew Brook
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { describe, it, expect } from 'vitest';
import {
  UNKNOWN_TOOL_WIRE_NAME,
  isWireSafeToolName,
  resolveToolName,
  unknownToolResult,
  wireSafeToolName,
} from '../../services/toolNames';

const DECLARED = ['resolve_time', 'summarize_period', 'endSession'];
/** What the Live API accepts as a function response name (measured 2026-12-21). */
const WELL_FORMED = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

describe('resolveToolName', () => {
  it('keeps a declared name', () => {
    expect(resolveToolName('resolve_time', DECLARED)).toBe('resolve_time');
    expect(resolveToolName('endSession', DECLARED)).toBe('endSession');
  });

  it('resolves a prefixed name to the declared tool after its last colon', () => {
    expect(resolveToolName('thinker:resolve_time', DECLARED)).toBe('resolve_time');
    expect(resolveToolName('a:b:summarize_period', DECLARED)).toBe('summarize_period');
    expect(resolveToolName('thinker:endSession', DECLARED)).toBe('endSession');
  });

  it('returns anything else unchanged, so the caller can say the tool does not exist', () => {
    expect(resolveToolName('thinker:lookup_sensor', DECLARED)).toBe('thinker:lookup_sensor');
    expect(resolveToolName('lookup_sensor', DECLARED)).toBe('lookup_sensor');
    expect(resolveToolName('', DECLARED)).toBe('');
    expect(resolveToolName('resolve_time:', DECLARED)).toBe('resolve_time:');
  });

  it('matches the whole tail, not a suffix of it', () => {
    expect(resolveToolName('thinker:my_resolve_time', DECLARED)).toBe('thinker:my_resolve_time');
  });

  it('prefers an exact declared name that itself contains a colon', () => {
    expect(resolveToolName('ns:tool', ['ns:tool', 'tool'])).toBe('ns:tool');
  });
});

describe('wireSafeToolName', () => {
  it('keeps well-formed names, declared or not', () => {
    for (const name of ['resolve_time', 'not_a_declared_tool', 'thinker.resolve_time', 'a-b_c.d', 'endSession']) {
      expect(wireSafeToolName(name)).toBe(name);
      expect(isWireSafeToolName(name)).toBe(true);
    }
  });

  it('never returns a colon, which closes the Live session with 1007', () => {
    expect(wireSafeToolName('thinker:lookup_sensor')).toBe('thinker_lookup_sensor');
    expect(wireSafeToolName('a:b:c')).toBe('a_b_c');
    expect(isWireSafeToolName('thinker:lookup_sensor')).toBe(false);
  });

  it('always returns something the API accepts', () => {
    for (const name of ['', ':', '(unnamed)', '9lives', 'tool with spaces', 'x'.repeat(200), 'ünïcode', '-dash']) {
      expect(wireSafeToolName(name)).toMatch(WELL_FORMED);
    }
    expect(wireSafeToolName('')).toBe(UNKNOWN_TOOL_WIRE_NAME);
  });
});

describe('unknownToolResult', () => {
  it('names the tool the model asked for and the tools that exist', () => {
    const result = unknownToolResult('thinker:lookup_sensor', DECLARED);
    expect(result).toMatch(/^Tool error: /);
    expect(result).toContain('"thinker:lookup_sensor"');
    expect(result).toContain('resolve_time, summarize_period, endSession');
  });

  it('copes with no name and no declared tools', () => {
    expect(unknownToolResult('', [])).toBe(
      'Tool error: the call did not name a tool. Call a tool by its exact name.',
    );
  });

  it('does not echo an arbitrarily long name back', () => {
    expect(unknownToolResult('x'.repeat(5000), DECLARED).length).toBeLessThan(300);
  });
});
