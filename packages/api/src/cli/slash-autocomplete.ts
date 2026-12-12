/**
 * slash-autocomplete.ts — Live slash-command registry & ANSI dropdown prompt
 * for the JARVIS CLI REPL.
 *
 * Displays matching `/commands` with concise bracketed descriptions right below
 * the `jarvis ❯` prompt as the user types, supporting ↑/↓ selection, Tab
 * completion, Enter execution, Esc dismissal, and non-slash input history.
 */

import readline from 'node:readline';
import { c } from './terminal-ui.js';

export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}

export interface SlashCommandDef {
  cmd: string;
  args?: string;
  insertText: string;
  description: string;
  hasArgs?: boolean;
}

export const SLASH_COMMANDS: SlashCommandDef[] = [
  { cmd: '/research', args: '<topic>', insertText: '/research ', description: 'Start background research mission', hasArgs: true },
  { cmd: '/research -d', args: '<topic>', insertText: '/research -d ', description: 'Deep research until evidence is sufficient', hasArgs: true },
  { cmd: '/research -d --action-plan', args: '<topic>', insertText: '/research -d --action-plan ', description: 'Deep research with projects & milestones', hasArgs: true },
  { cmd: '/research dashboard', args: '[id]', insertText: '/research dashboard', description: 'Open interactive research monitor TUI' },
  { cmd: '/research status', args: '[id]', insertText: '/research status', description: 'Inspect mission progress, findings & usage' },
  { cmd: '/research list', insertText: '/research list', description: 'List recent background research missions' },
  { cmd: '/research pause', args: '<id>', insertText: '/research pause ', description: 'Pause an active research mission', hasArgs: true },
  { cmd: '/research resume', args: '<id>', insertText: '/research resume ', description: 'Resume a paused research mission', hasArgs: true },
  { cmd: '/research stop', args: '<id>', insertText: '/research stop ', description: 'Stop mission & publish checkpoint', hasArgs: true },
  { cmd: '/research report', args: '<id>', insertText: '/research report ', description: 'Read mission report or findings', hasArgs: true },
  { cmd: '/research publish', args: '<id>', insertText: '/research publish ', description: 'Export briefing to Markdown/PDF', hasArgs: true },
  { cmd: '/research rebuild', args: '<id>', insertText: '/research rebuild ', description: 'Rebuild briefing from saved evidence', hasArgs: true },
  { cmd: '/research diagnose', args: '<id>', insertText: '/research diagnose ', description: 'Inspect source failures & model trace', hasArgs: true },
  { cmd: '/research steer', args: '<id> <note>', insertText: '/research steer ', description: 'Redirect an active deep mission', hasArgs: true },
  { cmd: '/research fact-check', args: '<id> <claim>', insertText: '/research fact-check ', description: 'Recheck a finding with sources', hasArgs: true },
  { cmd: '/research sources', args: '<id>', insertText: '/research sources ', description: 'Inspect retrieved research sources', hasArgs: true },
  { cmd: '/research reopen', args: '<id>', insertText: '/research reopen ', description: 'Continue a finished deep mission', hasArgs: true },
  { cmd: '/research doc', args: '<op> <id>', insertText: '/research doc ', description: 'Manage or export research documents', hasArgs: true },
  { cmd: '/research doc help', insertText: '/research doc help', description: 'Open research document command guide' },
  { cmd: '/voice', args: '[on|off|status|test]', insertText: '/voice', description: 'Toggle streaming LuxTTS voice mode' },
  { cmd: '/mic', insertText: '/mic', description: 'Record mic prompt & transcribe via Voicebox' },
  { cmd: '/roam', args: '[question]', insertText: '/roam ', description: 'Enter Roam screen-guide mode', hasArgs: true },
  { cmd: '/roam status', insertText: '/roam status', description: 'Show Roam scope, model & permissions' },
  { cmd: '/roam pick', insertText: '/roam pick', description: 'Optionally lock Roam to one window' },
  { cmd: '/roam cloud on', insertText: '/roam cloud on', description: 'Enable cloud vision models for Roam' },
  { cmd: '/roam cloud off', insertText: '/roam cloud off', description: 'Restrict Roam to AX/text only on cloud' },
  { cmd: '/roam next', insertText: '/roam next', description: 'Advance Roam walkthrough to next step' },
  { cmd: '/roam stop', insertText: '/roam stop', description: 'Cancel current Roam turn & clear marks' },
  { cmd: '/roam off', insertText: '/roam off', description: 'Exit Roam mode and release resources' },
  { cmd: '/deep', args: '<query>', insertText: '/deep ', description: 'Run query with maximum reasoning effort', hasArgs: true },
  { cmd: '/reason', args: '[low|medium|high|auto]', insertText: '/reason ', description: 'Set reasoning effort & thinking depth' },
  { cmd: '/btw', args: '<question>', insertText: '/btw ', description: 'Ephemeral side question (keeps context clean)', hasArgs: true },
  { cmd: '/ask', args: '<topic|demo>', insertText: '/ask ', description: 'Clarify a request via interactive tabbed form', hasArgs: true },
  { cmd: '/status', insertText: '/status', description: 'Check telemetry, routing & memory stores' },
  { cmd: '/context', insertText: '/context', description: 'Show smart-zone token budget & usage' },
  { cmd: '/compact', args: '[focus]', insertText: '/compact', description: 'Compact conversation history into checkpoint' },
  { cmd: '/logs', args: '[bg|live]', insertText: '/logs', description: 'Inspect turn trace, bg logs, or live mode' },
  { cmd: '/jobs', insertText: '/jobs', description: 'Inspect background job queue & tasks' },
  { cmd: '/brain', args: '<query>', insertText: '/brain ', description: 'Query GBrain knowledge graph', hasArgs: true },
  { cmd: '/rag', args: '<query>', insertText: '/rag ', description: 'Search Obsidian Vault (LanceDB vectors)', hasArgs: true },
  { cmd: '/search', args: '<query>', insertText: '/search ', description: 'Run live web search (News & DDG)', hasArgs: true },
  { cmd: '/read', args: '<path>', insertText: '/read ', description: 'Inspect a local workspace file', hasArgs: true },
  { cmd: '/write', args: '<path> <text>', insertText: '/write ', description: 'Create or overwrite a local file', hasArgs: true },
  { cmd: '/pdf', args: '<file> <text>', insertText: '/pdf ', description: 'Compile Markdown into a PDF document', hasArgs: true },
  { cmd: '/tg', args: '<msg>|status', insertText: '/tg ', description: 'Send Telegram message or check status', hasArgs: true },
  { cmd: '/friday', args: '[panel|status|sweep [min]|end|pause|resume]', insertText: '/friday ', description: 'FRIDAY <-> JARVIS mailbox & control panel', hasArgs: true },
  { cmd: '/exec', args: '<command>', insertText: '/exec ', description: 'Execute shell command with confirmation', hasArgs: true },
  { cmd: '/clear', insertText: '/clear', description: 'Clear screen and conversation history' },
  { cmd: '/help', insertText: '/help', description: 'Show full command guide' },
  { cmd: '/exit', insertText: '/exit', description: 'Exit JARVIS CLI' },
];

/**
 * Matches slash commands for a given input string.
 * Returns [] when input does not start with '/' or already contains freeform args
 * beyond any known command prefix.
 */
export function matchSlashCommands(input: string, limit = 7): SlashCommandDef[] {
  if (!input.startsWith('/')) return [];

  const q = input.toLowerCase();
  const trimmed = q.trimEnd();

  // If the user has typed a space after a command and no command matches as a prefix,
  // they are typing freeform arguments (e.g. "/research quantum computing").
  if (q.includes(' ')) {
    const subMatches = SLASH_COMMANDS.filter((item) => item.cmd.toLowerCase().startsWith(q));
    if (subMatches.length > 0) {
      return subMatches.slice(0, limit);
    }
    // Check if they typed an exact command + space + args -> hide dropdown
    const hasExactCmdPrefix = SLASH_COMMANDS.some(
      (item) => trimmed === item.cmd.toLowerCase() || q.startsWith(item.cmd.toLowerCase() + ' ')
    );
    if (hasExactCmdPrefix) return [];
  }

  const queryTerm = q.slice(1); // without leading '/'
  if (!queryTerm) {
    // Show top primary commands on bare '/'
    const primary = [
      '/research',
      '/voice',
      '/mic',
      '/deep',
      '/btw',
      '/status',
      '/help',
    ];
    return primary
      .map((name) => SLASH_COMMANDS.find((item) => item.cmd === name))
      .filter((item): item is SlashCommandDef => Boolean(item))
      .slice(0, limit);
  }

  const scored: Array<{ item: SlashCommandDef; score: number }> = [];

  for (const item of SLASH_COMMANDS) {
    const cmdLower = item.cmd.toLowerCase();
    const cmdBody = cmdLower.slice(1);
    const descLower = item.description.toLowerCase();

    if (cmdLower === q) {
      scored.push({ item, score: 100 });
    } else if (cmdLower.startsWith(q)) {
      // Prefer shorter/root commands first
      scored.push({ item, score: 90 - cmdLower.length * 0.1 });
    } else if (cmdBody.split(/[\s-]+/).some((part) => part.startsWith(queryTerm))) {
      scored.push({ item, score: 70 - cmdLower.length * 0.1 });
    } else if (cmdBody.includes(queryTerm)) {
      scored.push({ item, score: 50 - cmdLower.length * 0.1 });
    } else if (descLower.includes(queryTerm)) {
      scored.push({ item, score: 30 - cmdLower.length * 0.1 });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.item);
}

/**
 * Formats a single suggestion row, padded and clipped to terminal width so it
 * never wraps across lines.
 */
export function formatSuggestionRow(
  item: SlashCommandDef,
  isSelected: boolean,
  cmdColWidth: number,
  maxWidth: number
): string {
  const label = item.args ? `${item.cmd} ${item.args}` : item.cmd;
  const paddedLabel = label.padEnd(cmdColWidth);
  const pointer = isSelected ? `${c.cyan}❯${c.reset}` : ' ';
  const cmdStyle = isSelected ? `${c.bold}${c.brightCyan}${paddedLabel}${c.reset}` : `${c.cyan}${paddedLabel}${c.reset}`;
  const descText = `[${item.description}]`;
  const descStyle = isSelected ? `${c.white}${descText}${c.reset}` : `${c.dim}${descText}${c.reset}`;

  const raw = `  ${pointer} ${cmdStyle}  ${descStyle}`;
  const visibleLen = stripAnsi(raw).length;
  if (visibleLen <= maxWidth) return raw;

  // Clip description cleanly to prevent line wrapping
  const prefixLen = 4 + cmdColWidth + 2; // "  > " + paddedLabel + "  "
  const availDesc = Math.max(0, maxWidth - prefixLen - 3);
  if (availDesc < 6) {
    return `  ${pointer} ${cmdStyle}`;
  }
  const clipped = `[${item.description.slice(0, availDesc)}…]`;
  return `  ${pointer} ${cmdStyle}  ${isSelected ? c.white : c.dim}${clipped}${c.reset}`;
}

/**
 * Prompts the user for one line with live `/` slash-command autocomplete
 * dropdown and ↑/↓ input history. Returns `null` on Ctrl+C / EOF.
 */
export async function promptWithAutocomplete(
  prompt: string,
  commandHistory: string[] = []
): Promise<string | null> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await new Promise<string | null>((resolve) => {
        rl.once('close', () => resolve(null));
        rl.question(prompt, (ans) => {
          rl.close();
          resolve(ans);
        });
      });
      return answer;
    } finally {
      rl.close();
    }
  }

  const promptVisibleLen = stripAnsi(prompt).length;

  return new Promise<string | null>((resolve) => {
    let buffer = '';
    let cursor = 0;
    let selectedIndex = 0;
    let dismissed = false;
    let renderedDropdownLines = 0;
    let historyPos = commandHistory.length;
    let draftBeforeHistory = '';
    let settled = false;

    readline.emitKeypressEvents(process.stdin);
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const getMatches = () => (dismissed ? [] : matchSlashCommands(buffer));

    const clearDropdown = () => {
      if (renderedDropdownLines > 0) {
        process.stdout.write('\r\n\x1b[0J\x1b[1A');
        renderedDropdownLines = 0;
      }
    };

    const render = () => {
      const cols = Math.max(40, process.stdout.columns || 80);
      const matches = getMatches();
      if (selectedIndex >= matches.length) {
        selectedIndex = Math.max(0, matches.length - 1);
      }

      // 1. Render main prompt + input line
      process.stdout.write(`\r${prompt}${buffer}\x1b[K`);

      // 2. Render dropdown below if matches exist, or clear stale lines
      if (matches.length > 0) {
        const cmdColWidth = Math.min(
          34,
          Math.max(...matches.map((m) => (m.args ? `${m.cmd} ${m.args}` : m.cmd).length))
        );
        const lines = matches.map((m, idx) =>
          formatSuggestionRow(m, idx === selectedIndex, cmdColWidth, cols - 1)
        );
        const hint = `  ${c.dim}↑/↓ select · Tab autocomplete · Enter run · Esc dismiss${c.reset}`;
        const hintVisible = stripAnsi(hint).length <= cols - 1 ? hint : `  ${c.dim}↑/↓ · Tab · Enter · Esc${c.reset}`;
        lines.push(hintVisible);

        process.stdout.write('\n' + lines.map((l) => `${l}\x1b[K`).join('\n') + '\x1b[0J');
        renderedDropdownLines = lines.length;
        process.stdout.write(`\x1b[${renderedDropdownLines}A`);
      } else if (renderedDropdownLines > 0) {
        process.stdout.write('\n\x1b[0J\x1b[1A');
        renderedDropdownLines = 0;
      }

      // 3. Position cursor accurately on the prompt line
      const targetCol = promptVisibleLen + cursor;
      process.stdout.write(targetCol > 0 ? `\r\x1b[${targetCol}C` : '\r');
    };

    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearDropdown();
      process.stdout.write('\r\n');
      process.stdin.removeListener('keypress', onKeypress);
      process.stdin.setRawMode(Boolean(wasRaw));
      process.stdin.pause();
      resolve(value);
    };

    const onKeypress = (str: string, key: readline.Key) => {
      if (!key) return;

      // Ctrl+C -> abort
      if (key.ctrl && key.name === 'c') {
        finish(null);
        return;
      }

      // Ctrl+D on empty buffer -> EOF
      if (key.ctrl && key.name === 'd' && buffer.length === 0) {
        finish(null);
        return;
      }

      const matches = getMatches();

      if (key.name === 'escape') {
        if (matches.length > 0) {
          dismissed = true;
          render();
        }
        return;
      }

      if (key.name === 'tab') {
        if (matches.length > 0) {
          const picked = matches[selectedIndex] ?? matches[0];
          buffer = picked.insertText;
          cursor = buffer.length;
          selectedIndex = 0;
          dismissed = false;
          render();
        }
        return;
      }

      if (key.name === 'return' || key.name === 'enter') {
        if (matches.length > 0) {
          const picked = matches[selectedIndex] ?? matches[0];
          const trimmedBuf = buffer.trim();
          const exactMatch = trimmedBuf.toLowerCase() === picked.cmd.toLowerCase();
          // If the user hasn't finished typing the command and it requires args,
          // fill it in so they can type the arguments; otherwise run it now.
          if (!exactMatch && picked.hasArgs && !trimmedBuf.startsWith(picked.cmd + ' ')) {
            buffer = picked.insertText;
            cursor = buffer.length;
            selectedIndex = 0;
            render();
            return;
          }
          if (!exactMatch && !picked.hasArgs) {
            buffer = picked.cmd;
          }
        }
        finish(buffer);
        return;
      }

      if (key.name === 'up') {
        if (matches.length > 0) {
          selectedIndex = (selectedIndex - 1 + matches.length) % matches.length;
          render();
        } else if (commandHistory.length > 0 && historyPos > 0) {
          if (historyPos === commandHistory.length) {
            draftBeforeHistory = buffer;
          }
          historyPos--;
          buffer = commandHistory[historyPos];
          cursor = buffer.length;
          dismissed = false;
          render();
        }
        return;
      }

      if (key.name === 'down') {
        if (matches.length > 0) {
          selectedIndex = (selectedIndex + 1) % matches.length;
          render();
        } else if (historyPos < commandHistory.length) {
          historyPos++;
          buffer = historyPos === commandHistory.length ? draftBeforeHistory : commandHistory[historyPos];
          cursor = buffer.length;
          dismissed = false;
          render();
        }
        return;
      }

      if (key.name === 'left') {
        if (cursor > 0) {
          cursor--;
          render();
        }
        return;
      }

      if (key.name === 'right') {
        if (cursor < buffer.length) {
          cursor++;
          render();
        }
        return;
      }

      if (key.name === 'home' || (key.ctrl && key.name === 'a')) {
        cursor = 0;
        render();
        return;
      }

      if (key.name === 'end' || (key.ctrl && key.name === 'e')) {
        cursor = buffer.length;
        render();
        return;
      }

      if (key.ctrl && key.name === 'u') {
        buffer = '';
        cursor = 0;
        selectedIndex = 0;
        dismissed = false;
        render();
        return;
      }

      if (key.ctrl && key.name === 'w') {
        const before = buffer.slice(0, cursor).replace(/\s+$/, '');
        const lastSpace = before.lastIndexOf(' ');
        const newCursor = lastSpace === -1 ? 0 : lastSpace + 1;
        buffer = buffer.slice(0, newCursor) + buffer.slice(cursor);
        cursor = newCursor;
        selectedIndex = 0;
        dismissed = false;
        render();
        return;
      }

      if (key.name === 'backspace') {
        if (cursor > 0) {
          buffer = buffer.slice(0, cursor - 1) + buffer.slice(cursor);
          cursor--;
          selectedIndex = 0;
          dismissed = false;
          render();
        }
        return;
      }

      if (key.name === 'delete') {
        if (cursor < buffer.length) {
          buffer = buffer.slice(0, cursor) + buffer.slice(cursor + 1);
          selectedIndex = 0;
          dismissed = false;
          render();
        }
        return;
      }

      // Printable character(s) — also handles paste
      if (str && !key.ctrl && !key.meta) {
        const printable = str.replace(/[\r\n]+/g, ' ');
        buffer = buffer.slice(0, cursor) + printable + buffer.slice(cursor);
        cursor += printable.length;
        selectedIndex = 0;
        dismissed = false;
        render();
      }
    };

    process.stdin.on('keypress', onKeypress);
    render();
  });
}
