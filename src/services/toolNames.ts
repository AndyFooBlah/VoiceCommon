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

/**
 * Tool names as the Live model writes them, which is not always as they were
 * declared.
 *
 * The Live model now and then calls a declared tool under a prefixed name:
 * `thinker:resolve_time` for `resolve_time` (seen in 1 of 27 scripted
 * conversations on `gemini-live-1`, weatherbot-app#91). Echoing that name
 * back in the function response ends the session: the Live API closes the
 * socket with code 1007 ("Unsupported BidiGenerateContent field(s) for this
 * model: tool_response.function_responses.name") when a function response's
 * `name` contains a colon.
 *
 * Measured on the real API on 2026-12-21, two sessions per variant: the same
 * call id answered under the declared name, under a different declared name,
 * or under an undeclared name made of letters, digits, underscores, dots and
 * dashes all keep the session open. The call id matches the reply to the
 * call; the name only has to be well formed.
 *
 * Measured again on 2026-12-22 with the `tool-response-name` canary: the
 * colon closes the session on `gemini-live-1` only. The legacy 3.8 and 3.1
 * models accept it. The hook treats every model alike: a well-formed name is
 * accepted by all of them.
 *
 * Pure module: no React, no DOM, no SDK. `useSession` and the Node test kit
 * both use it.
 */

/**
 * The declared tool a called name refers to: the name itself when it is
 * declared, otherwise the part after its last colon when THAT is declared.
 * Anything else comes back unchanged, so the caller can tell the model the
 * tool does not exist.
 */
export function resolveToolName(called: string, declared: readonly string[]): string {
  if (declared.includes(called)) return called;
  const colon = called.lastIndexOf(':');
  if (colon >= 0) {
    const tail = called.slice(colon + 1);
    if (declared.includes(tail)) return tail;
  }
  return called;
}

/** What the Live API accepts as a function response `name`. */
const WELL_FORMED_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

/** Used when nothing usable is left of a name. */
export const UNKNOWN_TOOL_WIRE_NAME = 'unknown_tool';

/** True when `name` can go in a function response without closing the session. */
export function isWireSafeToolName(name: string): boolean {
  return WELL_FORMED_TOOL_NAME.test(name);
}

/**
 * A name that is safe to put in a function response. A well-formed name is
 * kept; anything else has its offending characters replaced, so a tool the
 * model invented under a malformed name still gets its "does not exist"
 * answer instead of ending the session.
 */
export function wireSafeToolName(name: string): string {
  if (WELL_FORMED_TOOL_NAME.test(name)) return name;
  const cleaned = name
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .replace(/^[^A-Za-z_]/, '_')
    .slice(0, 64);
  return cleaned || UNKNOWN_TOOL_WIRE_NAME;
}

/**
 * The result sent for a call that matches no declared tool. It names the
 * tools that do exist, so the model can call the one it meant.
 */
export function unknownToolResult(called: string, declared: readonly string[]): string {
  const what = called
    ? `no tool named "${called.slice(0, 80)}" exists in this session`
    : 'the call did not name a tool';
  const available = declared.length ? ` The tools available are: ${declared.join(', ')}.` : '';
  return `Tool error: ${what}.${available} Call a tool by its exact name.`;
}
