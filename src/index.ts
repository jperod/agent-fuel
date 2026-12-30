#!/usr/bin/env node

import { debugEnabled, debugLogFile } from './debug.js';
import { ClaudeQuotaAdapter } from './adapters/claude.js';
import { CodexQuotaAdapter } from './adapters/codex.js';
import { AgyQuotaAdapter } from './adapters/agy.js';
import { GrokQuotaAdapter } from './adapters/grok.js';
import { CursorQuotaAdapter } from './adapters/cursor.js';
import { QuotaAdapter, UsageSnapshot } from './adapters/index.js';
import { printHeader, printFooter, formatRow, getDisplayName, SHADE_CHAR, visibleLength, padLabel } from './render.js';
import { loadConfig, handleConfigCommand, AccountConfig } from './config.js';
import { checkUpdateBackground, promptAndUpgrade, runUpdateCheckNow } from './update.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const BOLD  = '\x1b[1m';
const DIM   = '\x1b[2m';
const R     = '\x1b[0m';
const GRAY  = '\x1b[90m';
const CYAN  = '\x1b[36m';
const isTTY = Boolean(process.stdout.isTTY);

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
let spinnerTick = 0;

const config = loadConfig();

// Build dynamic slot order & weight mapping
function buildSlotInfo(accounts: AccountConfig[]) {
  const typePriority: Record<string, number> = { claude: 1, codex: 2, cursor: 3, agy: 4, grok: 5 };
  const sortedAccounts = [...accounts].sort((a, b) => {
    const pA = typePriority[a.type] ?? 99;
    const pB = typePriority[b.type] ?? 99;
    return pA - pB;
  });

  const slotOrder: string[] = [];
  const slotWeights = new Map<string, number>();
  const slotDisplayNames = new Map<string, string>();

  for (const acc of sortedAccounts) {
    if (acc.type === 'agy') {
      const geminiId = `${acc.id}-gemini`;
      const otherId = `${acc.id}-other`;

      const prefix = acc.displayName.replace(/\s+(Gemini|Flash & Pro|Argon|Other|Claude & GPT)$/i, '');
      const indent = ' '.repeat(prefix.length);

      const geminiName = `${prefix} ╭ Gemini`;
      const otherName  = `${indent} ╰ Other`;

      // Add Other when AGY reports it so single-pool accounts finish loading.
      slotOrder.push(geminiId);
      const envPrefix = `AGENT_FUEL_WEIGHT_${acc.id.toUpperCase().replace(/-/g, '_')}`;
      const envGeminiWeight = process.env[`${envPrefix}_GEMINI`] ?? process.env[`${envPrefix}_FLASH`] ?? process.env.AGENT_FUEL_WEIGHT_AGY_GEMINI ?? process.env.AGENT_FUEL_WEIGHT_AGY_FLASH;
      const envOtherWeight = process.env[`${envPrefix}_OTHER`] ?? process.env.AGENT_FUEL_WEIGHT_AGY_OTHER;

      // Pool capacity ratio: Gemini pool is ~5x the size of the Claude & GPT ("Other") pool
      const subRatio = 5 + 1;
      const defaultGeminiWeight = acc.subWeights?.gemini ?? acc.subWeights?.flash ?? (acc.weight * 5) / subRatio;
      const defaultOtherWeight  = acc.subWeights?.other  ?? (acc.weight * 1) / subRatio;

      const parseWeight = (raw: string | undefined, fallback: number) => {
        if (raw !== undefined) {
          const num = Number(raw);
          if (Number.isFinite(num) && num >= 0) return num;
        }
        return fallback;
      };

      slotWeights.set(geminiId, parseWeight(envGeminiWeight, defaultGeminiWeight));
      slotWeights.set(otherId, parseWeight(envOtherWeight, defaultOtherWeight));
      slotDisplayNames.set(geminiId, geminiName);
      slotDisplayNames.set(otherId, otherName);
    } else {
      slotOrder.push(acc.id);
      slotWeights.set(acc.id, acc.weight);
      slotDisplayNames.set(acc.id, acc.displayName);
    }
  }

  let maxLabelWidth = 13;
  for (const name of slotDisplayNames.values()) {
    const len = visibleLength(name);
    if (len > maxLabelWidth) maxLabelWidth = len;
  }

  return { slotOrder, slotWeights, slotDisplayNames, maxLabelWidth };
}

let { slotOrder: SLOT_ORDER, slotWeights, slotDisplayNames, maxLabelWidth } = buildSlotInfo(config.accounts);

function spinnerLine(toolId: string): string {
  const frame = SPINNER[spinnerTick % SPINNER.length];
  const name = slotDisplayNames.get(toolId) || getDisplayName(toolId);
  const padded = padLabel(`${BOLD}${name}${R}`, maxLabelWidth);
  return `${padded} ${GRAY}${frame} loading...${R}\x1b[K`;
}

function calculateTotalLine(snapshots: Map<string, UsageSnapshot | null>): string {
  let totalWeight = 0;
  let totalRemainingWeight = 0;
  let hasActive = false;
  let isAnyLoading = false;
  
  for (const toolId of SLOT_ORDER) {
    const snap = snapshots.get(toolId);
    if (snap === undefined || snap === null) {
      isAnyLoading = true;
      continue;
    }
    if (snap.remainingPercent !== null) {
      const w = slotWeights.get(toolId) ?? 0;
      totalWeight += w;
      totalRemainingWeight += (snap.remainingPercent / 100) * w;
      hasActive = true;
    }
  }
  
  if (!hasActive) {
    if (isAnyLoading) {
      const frame = SPINNER[spinnerTick % SPINNER.length];
      return `${BOLD}${CYAN}Total${R}${' '.repeat(Math.max(1, maxLabelWidth - 5))} [${GRAY}${SHADE_CHAR.repeat(30)}${R}] ${GRAY}${frame} loading...${R}\x1b[K`;
    }
    
    const totalSnap: UsageSnapshot = {
      tool: 'total',
      displayName: 'Total',
      remainingPercent: null,
      usedPercent: null,
      source: 'unknown',
      isLoading: true
    };
    return formatRow(totalSnap, maxLabelWidth);
  }
  
  const pct = totalWeight > 0 
    ? Math.max(0, Math.min(100, Math.round((totalRemainingWeight / totalWeight) * 100)))
    : null;
    
  const totalSnap: UsageSnapshot = {
    tool: 'total',
    displayName: 'Total',
    remainingPercent: pct,
    usedPercent: pct !== null ? 100 - pct : null,
    source: 'local-state',
    isLoading: isAnyLoading
  };
  
  let formatted = formatRow(totalSnap, maxLabelWidth);
  
  if (isAnyLoading) {
    const frame = SPINNER[spinnerTick % SPINNER.length];
    formatted += ` ${GRAY}${frame} loading...${R}`;
  } else {
    formatted += `  ${GRAY}(tune weights: agent-fuel config)${R}`;
  }
  
  return formatted;
}

// In TTY mode: restore cursor to saved position and repaint all slots.
// In pipe mode: emit each newly-resolved line exactly once (tracked via emitted set).
function redraw(
  slots: Map<string, string | null>,
  emitted: Set<string | 'total'>,
  snapshots: Map<string, UsageSnapshot | null>
): void {
  if (!isTTY) {
    for (const toolId of SLOT_ORDER) {
      const line = slots.get(toolId);
      if (line != null && !emitted.has(toolId)) {
        process.stdout.write(line + '\n');
        emitted.add(toolId);
      }
    }
    
    if (config.showTotal && emitted.size === SLOT_ORDER.length && !emitted.has('total')) {
      const totalLine = calculateTotalLine(snapshots);
      process.stdout.write('\n' + totalLine + '\n');
      emitted.add('total');
    }
    return;
  }
  
  process.stdout.write('\x1b8'); // DEC restore-cursor — teleports back to saved position
  
  if (config.showTotal) {
    process.stdout.write('\x1b[2K\r');
    const totalLine = calculateTotalLine(snapshots);
    process.stdout.write(totalLine + '\n');
    process.stdout.write('\x1b[2K\r\n'); // spacer line
  }
  
  for (const toolId of SLOT_ORDER) {
    process.stdout.write('\x1b[2K\r');
    const line = slots.get(toolId);
    process.stdout.write((line != null ? line + '\x1b[K' : spinnerLine(toolId)) + '\n');
  }
}

function loadPackageVersion(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, '../package.json'), 'utf8'));
    return pkg.version;
  } catch {
    return '0.9.4';
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  const currentVersion = loadPackageVersion();
  if (args.includes('--check-update-now')) {
    await runUpdateCheckNow(currentVersion);
    return;
  }

  if (handleConfigCommand(args)) {
    return;
  }

  const updateVersion = checkUpdateBackground(currentVersion);

  const adapters: QuotaAdapter[] = config.accounts.map(acc => {
    switch (acc.type) {
      case 'claude': return new ClaudeQuotaAdapter(acc);
      case 'codex':  return new CodexQuotaAdapter(acc);
      case 'agy':    return new AgyQuotaAdapter(acc);
      case 'grok':   return new GrokQuotaAdapter(acc);
      case 'cursor': return new CursorQuotaAdapter(acc);
      default:       return new ClaudeQuotaAdapter(acc);
    }
  });

  if (debugEnabled) process.stderr.write(`\x1b[2m[debug] logging to ${debugLogFile}\x1b[0m\n`);
  printHeader();

  // Save cursor before the placeholder rows so redraw() can teleport back and overwrite them
  const slots     = new Map<string, string | null>(SLOT_ORDER.map(t => [t, null]));
  const snapshots = new Map<string, UsageSnapshot | null>(SLOT_ORDER.map(t => [t, null]));
  const emitted   = new Set<string | 'total'>(); // pipe-mode: tracks which lines have been printed
  
  if (isTTY) {
    process.stdout.write('\x1b7'); // DEC save-cursor
    
    if (config.showTotal) {
      process.stdout.write(calculateTotalLine(snapshots) + '\n\n');
    }
  }
  
  for (const toolId of SLOT_ORDER) {
    process.stdout.write(spinnerLine(toolId) + '\n');
  }

  // Animate spinner at 80ms while any slot is still loading
  const spinnerTimer = isTTY
    ? setInterval(() => { spinnerTick++; redraw(slots, emitted, snapshots); }, 80)
    : null;

  // Each adapter fills its slot(s) and triggers a redraw; order is always fixed
  function fill(snaps: UsageSnapshot[]): void {
    for (const snap of snaps) {
      if (!SLOT_ORDER.includes(snap.tool)) {
        // Keep dynamic sub-slots (e.g. extra AGY model groups) grouped with their parent account;
        // pick the longest matching ID so e.g. "agy-work-*" doesn't match account "agy".
        const matchingAccount = [...config.accounts]
          .filter(a => snap.tool.startsWith(`${a.id}-`))
          .sort((a, b) => b.id.length - a.id.length)[0];
        if (matchingAccount) {
          const suffix = snap.tool.slice(matchingAccount.id.length + 1);
          const envSub = process.env[`AGENT_FUEL_WEIGHT_${matchingAccount.id.toUpperCase().replace(/-/g, '_')}_${suffix.toUpperCase().replace(/-/g, '_')}`];
          const configuredSub = matchingAccount.subWeights?.[suffix];
          const parsedEnv = envSub !== undefined ? Number(envSub) : NaN;
          const weight = Number.isFinite(parsedEnv) && parsedEnv >= 0
            ? parsedEnv
            : typeof configuredSub === 'number' && Number.isFinite(configuredSub) && configuredSub >= 0
              ? configuredSub
              : 5;
          if (!slotWeights.has(snap.tool)) slotWeights.set(snap.tool, weight);

          const otherIdx = SLOT_ORDER.indexOf(`${matchingAccount.id}-other`);
          if (suffix === 'argon' && otherIdx !== -1) {
            SLOT_ORDER.splice(otherIdx, 0, snap.tool);
          } else {
            let lastIdx = -1;
            for (let idx = SLOT_ORDER.length - 1; idx >= 0; idx--) {
              if (SLOT_ORDER[idx].startsWith(`${matchingAccount.id}-`)) {
                lastIdx = idx;
                break;
              }
            }
            if (lastIdx !== -1) {
              SLOT_ORDER.splice(lastIdx + 1, 0, snap.tool);
            } else {
              SLOT_ORDER.push(snap.tool);
            }
          }
        } else {
          SLOT_ORDER.push(snap.tool);
          slotWeights.set(snap.tool, 5);
        }
      }
      const name = snap.displayName || getDisplayName(snap);
      slotDisplayNames.set(snap.tool, name);
      const len = visibleLength(name);
      if (len > maxLabelWidth) {
        maxLabelWidth = len;
        for (const [id, s] of snapshots) {
          if (s) slots.set(id, formatRow(s, maxLabelWidth));
        }
      }
      snapshots.set(snap.tool, snap);
      slots.set(snap.tool, formatRow(snap, maxLabelWidth));
    }
    redraw(slots, emitted, snapshots);
  }

  await Promise.allSettled(adapters.map(adapter => adapter.fetchSnapshots().then(fill).catch(() => {})));

  if (spinnerTimer) clearInterval(spinnerTimer);
  redraw(slots, emitted, snapshots); // final clean repaint with all data
  printFooter();

  if (updateVersion) {
    await promptAndUpgrade(updateVersion);
  }
}

main().catch((error) => {
  console.error('\x1b[31mFatal error orchestrating Agent Fuel CLI:\x1b[0m', error);
  process.exit(1);
});

