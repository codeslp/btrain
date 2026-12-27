import { createHash } from 'node:crypto';
import {
  access,
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  watch,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

const cwd = process.cwd();
const historyPath = process.env.HANDOFF_HISTORY_PATH
  ? path.resolve(process.env.HANDOFF_HISTORY_PATH)
  : '';
const statePath = path.resolve(
  cwd,
  process.env.HANDOFF_HISTORY_STATE_PATH ?? '.claude/collab/.handoff-history-state.json',
);
const watchConfigPath = process.env.HANDOFF_WATCH_CONFIG_PATH
  ? path.resolve(process.env.HANDOFF_WATCH_CONFIG_PATH)
  : '';
const runOnce = process.argv.includes('--once');

// Long enough to swallow the multi-event burst of one file write, short enough
// that a reviewer sees the snapshot right after the handoff lands.
const DEBOUNCE_MS = 150;

if (!historyPath) {
  console.error('HANDOFF_HISTORY_PATH is required.');
  process.exit(1);
}

function hashContent(content) {
  return createHash('sha256').update(content).digest('hex');
}

// Resolved handoffs repeat the same labels further down the file, so only the
// `## Current` section is read. A file without that heading is read whole.
function currentSection(content) {
  const [, afterHeading] = content.split(/^## Current[ \t]*$/m, 2);
  return afterHeading === undefined ? content : afterHeading.split(/^## /m, 1)[0];
}

// Only a line-initial label counts, and only the first one. An indented or
// prefixed label (`Repair Owner:`) belongs to another field. The value ends
// with its line: an empty label is empty, it does not take the next line.
function extractField(content, label) {
  const pattern = new RegExp(`^${label}:[ \\t]*(.*)$`, 'm');
  return content.match(pattern)?.[1]?.trim() ?? '';
}

// The first label that yields a value wins, so the current field names
// (`Active Agent`, `Peer Reviewer`) are read before the names older handoff
// files used (`Owner`, `Reviewer`).
function extractFirstField(content, ...labels) {
  for (const label of labels) {
    const value = extractField(content, label);
    if (value) {
      return value;
    }
  }

  return '';
}

function parseHandoff(content) {
  return {
    task: extractField(content, 'Task'),
    owner: extractFirstField(content, 'Active Agent', 'Owner'),
    reviewer: extractFirstField(content, 'Peer Reviewer', 'Reviewer'),
    status: extractField(content, 'Status').toLowerCase(),
    nextAction: extractField(content, 'Next Action').toLowerCase(),
    base: extractField(content, 'Base'),
  };
}

function isReadyForReview(handoff) {
  return handoff.status === 'needs-review' && handoff.reviewer && handoff.reviewer !== handoff.owner;
}

function normalizeList(raw) {
  return raw
    .split(path.delimiter)
    .map((value) => value.trim())
    .filter(Boolean);
}

async function readWatchConfig() {
  if (!watchConfigPath) {
    return [];
  }

  try {
    const raw = await readFile(watchConfigPath, 'utf8');
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return [];
    }

    throw error;
  }
}

// Every lane file btrain writes into a collab folder: HANDOFF.md for a
// single-lane repo, HANDOFF_<lane>.md for each lane of a multi-lane repo, and
// HANDOFF_OVERFLOW_<lane>.md for the overflow lane a claim creates when no lane
// of the pool is free. Lane ids are letters or digits, so the whole pool is
// matched without listing the lanes. Archived overflow lanes move out to
// .btrain/history/ and are no longer lanes, so nothing here has to match them.
const HANDOFF_FILENAME_PATTERN = /^HANDOFF(?:_OVERFLOW)?(?:_[A-Za-z0-9]+)?\.md$/;

// A configured path that is missing reads as ENOENT; a path with a plain file
// where a folder was expected (`/repo/notes.txt/.claude/collab`, or an explicit
// lane path mistaken for a repo) reads as ENOTDIR. Both mean "nothing to watch
// here", not a reason to stop.
function isMissingTarget(error) {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR'),
  );
}

// A configured entry is either one explicit lane file or a repo folder whose
// `.claude/collab` holds every lane of that repo. Both resolve to a watched
// folder; `filename` is empty for a repo, meaning "every lane file in there".
function resolveConfiguredEntry(entry) {
  const absolutePath = path.resolve(entry);

  if (HANDOFF_FILENAME_PATTERN.test(path.basename(absolutePath))) {
    const collabDir = path.dirname(absolutePath);
    const repoRoot = path.resolve(collabDir, '..', '..');
    return {
      collabDir,
      filename: path.basename(absolutePath),
      repoRoot,
      repoName: path.basename(repoRoot),
    };
  }

  return {
    collabDir: path.join(absolutePath, '.claude', 'collab'),
    filename: '',
    repoRoot: absolutePath,
    repoName: path.basename(absolutePath),
  };
}

function targetFor(source, filename) {
  return {
    handoffPath: path.join(source.collabDir, filename),
    repoRoot: source.repoRoot,
    repoName: source.repoName,
  };
}

// The history file can sit beside the lanes under a name that looks like one
// (HANDOFF_HISTORY.md). It is output: recording it would grow it without end.
function sourceAccepts(source, filename) {
  if (path.join(source.collabDir, filename) === historyPath) {
    return false;
  }

  return source.filename
    ? filename === source.filename
    : HANDOFF_FILENAME_PATTERN.test(filename);
}

async function listSourceTargets(source) {
  if (source.filename) {
    const handoffPath = path.join(source.collabDir, source.filename);

    if (!sourceAccepts(source, source.filename)) {
      console.warn(`Skipping the history file itself: ${handoffPath}`);
      return [];
    }

    try {
      await access(handoffPath);
    } catch (error) {
      if (isMissingTarget(error)) {
        console.warn(`Skipping missing handoff file: ${handoffPath}`);
        return [];
      }

      throw error;
    }

    return [targetFor(source, source.filename)];
  }

  let names;

  try {
    names = await readdir(source.collabDir);
  } catch (error) {
    if (isMissingTarget(error)) {
      console.warn(`Skipping missing handoff folder: ${source.collabDir}`);
      return [];
    }

    throw error;
  }

  const laneFiles = names.filter((name) => sourceAccepts(source, name)).sort();

  if (laneFiles.length === 0) {
    console.warn(`Skipping handoff folder without lane files: ${source.collabDir}`);
  }

  return laneFiles.map((name) => targetFor(source, name));
}

async function collectWatchSources() {
  const configured = [];

  if (process.env.HANDOFF_PATH) {
    configured.push(process.env.HANDOFF_PATH);
  }

  if (process.env.HANDOFF_WATCH_PATHS) {
    configured.push(...normalizeList(process.env.HANDOFF_WATCH_PATHS));
  }

  configured.push(...(await readWatchConfig()));

  const uniqueEntries = [...new Set(configured.map((entry) => path.resolve(entry)))];
  return uniqueEntries.map((entry) => resolveConfiguredEntry(entry));
}

async function collectWatchTargets(sources) {
  const targets = [];
  const seenHandoffPaths = new Set();

  for (const source of sources) {
    for (const target of await listSourceTargets(source)) {
      if (seenHandoffPaths.has(target.handoffPath)) {
        continue;
      }

      targets.push(target);
      seenHandoffPaths.add(target.handoffPath);
    }
  }

  return targets;
}

// A half-written or hand-edited state file must not stop the watcher: an
// unreadable state only costs a duplicate history entry, while refusing to run
// would lose every later handoff. The next capture writes the file back out.
async function readState() {
  let raw;

  try {
    raw = await readFile(statePath, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return {};
    }

    throw error;
  }

  let parsed;

  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    console.warn(
      `Ignoring unreadable handoff history state at ${statePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {};
  }

  if (typeof parsed === 'object' && parsed) {
    return parsed;
  }

  return {};
}

// Written through a sibling temp file and a rename so a reader (another copy of
// this watcher, or the next run) never sees a half-written state. The temp file
// shares the folder, which keeps the rename inside one filesystem and atomic.
async function writeState(nextState) {
  await mkdir(path.dirname(statePath), { recursive: true });

  const tempPath = `${statePath}.${process.pid}.tmp`;
  try {
    // `flush` syncs the file, so a power loss cannot leave an empty state behind
    // the rename.
    await writeFile(tempPath, JSON.stringify(nextState, null, 2) + '\n', { encoding: 'utf8', flush: true });
    await rename(tempPath, statePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function ensureHistoryFile() {
  await mkdir(path.dirname(historyPath), { recursive: true });

  try {
    await stat(historyPath);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      await writeFile(historyPath, '', 'utf8');
      return;
    }

    throw error;
  }
}

// Longer than every run of backticks in the text, so no line of the text can
// close the block it is shown in.
function fenceFor(text) {
  let length = 3;
  for (const [run] of text.matchAll(/`+/g)) {
    length = Math.max(length, run.length + 1);
  }

  return '`'.repeat(length);
}

function formatEntry({ content, handoff, target, timestamp, trigger }) {
  const text = content.trimEnd();
  const fence = fenceFor(text);

  return [
    `## ${timestamp}`,
    `- Trigger: ${trigger}`,
    `- Repo: ${target.repoName || 'unknown'}`,
    `- Repo Root: ${target.repoRoot}`,
    `- Handoff: ${target.handoffPath}`,
    `- Task: ${handoff.task || 'Unknown task'}`,
    `- Owner: ${handoff.owner || 'Unknown owner'}`,
    `- Reviewer: ${handoff.reviewer || 'Unknown reviewer'}`,
    `- Status: ${handoff.status || 'unknown'}`,
    `- Next Action: ${handoff.nextAction || 'unknown'}`,
    `- Base: ${handoff.base || 'unknown'}`,
    '',
    `${fence}md`,
    text,
    fence,
    '',
  ].join('\n');
}

// Captures run one at a time: they share the history file and the state file,
// and a second writer would drop an entry. A failed capture is reported and
// dropped, never rethrown, so one unreadable lane cannot end the watch loop or
// block the lanes queued behind it.
let serialize = Promise.resolve();

function enqueueCapture(target, trigger) {
  serialize = serialize.then(() => captureIfReady(target, trigger)).catch((error) => {
    console.error(
      `Failed to capture handoff snapshot for ${target.handoffPath}: ${error instanceof Error ? error.stack || error.message : String(error)}`,
    );
  });

  return serialize;
}

async function captureIfReady(target, trigger) {
  let content;

  try {
    content = await readFile(target.handoffPath, 'utf8');
  } catch (error) {
    // A lane file can be renamed or removed between the watch event and this
    // read; the next event on that folder covers whatever replaces it.
    if (isMissingTarget(error)) {
      return;
    }

    throw error;
  }

  const handoff = parseHandoff(currentSection(content));

  if (!isReadyForReview(handoff)) {
    return;
  }

  const contentHash = hashContent(content);
  const state = await readState();
  const entries = typeof state.entries === 'object' && state.entries ? state.entries : {};

  const stateKey = `${historyPath}::${target.handoffPath}`;
  const previous = entries[stateKey];

  if (previous?.lastLoggedHash === contentHash) {
    return;
  }

  await ensureHistoryFile();

  const timestamp = new Date().toISOString();
  const entry = formatEntry({ content, handoff, target, timestamp, trigger });
  await appendFile(historyPath, entry, 'utf8');

  entries[stateKey] = {
    lastLoggedAt: timestamp,
    lastLoggedHash: contentHash,
    repoName: target.repoName,
    repoRoot: target.repoRoot,
    handoffPath: target.handoffPath,
  };

  await writeState({
    historyPath,
    watchConfigPath,
    entries,
  });

  console.log(`Appended review-ready handoff snapshot for ${target.repoName} at ${timestamp}.`);
}

// One watcher per folder rather than per lane file, so a lane file created
// after startup is captured too. Sources that share a folder share its watcher.
async function watchableSources(sources) {
  const byFolder = new Map();

  for (const source of sources) {
    try {
      await access(source.collabDir);
    } catch (error) {
      if (isMissingTarget(error)) {
        continue;
      }

      throw error;
    }

    const existing = byFolder.get(source.collabDir);
    if (existing) {
      existing.push(source);
      continue;
    }

    byFolder.set(source.collabDir, [source]);
  }

  return byFolder;
}

async function main() {
  const sources = await collectWatchSources();
  const targets = await collectWatchTargets(sources);

  if (targets.length === 0) {
    console.error('No handoff files found to watch.');
    process.exit(1);
  }

  if (runOnce) {
    await Promise.all(targets.map((target) => enqueueCapture(target, 'startup')));
    return;
  }

  const controller = new AbortController();
  const folders = await watchableSources(sources);
  const watchers = [...folders].map(([collabDir, folderSources]) => ({
    folderSources,
    watcher: watch(collabDir, { signal: controller.signal }),
  }));

  // A supervisor (launchd, `npm run collab:watch-handoff-history`, a test)
  // stops the watcher with a signal, which is an ordinary end of service and
  // must read as success. The watchers close first, then every lane is checked
  // once more: a handoff written just before the signal may still be waiting out
  // its debounce, or its folder event may not have arrived. Lanes already
  // recorded add nothing. The process ends when the last capture is written.
  // Each source is read by itself, so one unreadable folder cannot cost the
  // others their last handoff.
  let stopping = false;
  const recordLanes = async (source, trigger) => {
    try {
      const lanes = await collectWatchTargets([source]);
      await Promise.all(lanes.map((lane) => enqueueCapture(lane, trigger)));
    } catch (error) {
      console.error(error);
    }
  };
  const close = (exitCode) => {
    if (stopping) {
      return;
    }

    stopping = true;
    controller.abort();
    void Promise.all(sources.map((source) => recordLanes(source, 'shutdown')))
      .then(() => serialize)
      .then(() => process.exit(exitCode));
  };

  process.on('SIGINT', () => close(0));
  process.on('SIGTERM', () => close(0));

  // `watch` starts at the first read of its iterator, which this call makes. The
  // startup capture comes after it: a handoff written in between would otherwise
  // reach neither one.
  const watching = Promise.all(
    watchers.map(async ({ folderSources, watcher }) => {
      // One timer per lane file, not per folder: a burst of events on lane A
      // must not postpone or cancel the capture of lane B in the same folder.
      const debounceTimers = new Map();

      try {
        for await (const event of watcher) {
          const filename = event.filename?.toString() ?? '';
          // A repo entry accepts every lane file in its folder, including one
          // created after startup; an explicit lane path accepts only itself.
          const source = folderSources.find((candidate) => sourceAccepts(candidate, filename));

          if (!source) {
            continue;
          }

          const pending = debounceTimers.get(filename);
          if (pending) {
            clearTimeout(pending);
          }

          // An editor or `btrain handoff update` writes a lane file in several
          // steps; waiting out the burst reads the finished file once.
          debounceTimers.set(
            filename,
            setTimeout(() => {
              debounceTimers.delete(filename);

              if (stopping) {
                return;
              }

              void enqueueCapture(targetFor(source, filename), event.eventType || 'change');
            }, DEBOUNCE_MS),
          );
        }
      } catch (error) {
        if (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError') {
          return;
        }

        // A folder that can no longer be watched ends the service, so that its
        // supervisor starts it again. What is waiting is still recorded.
        console.error(error);
        close(1);
      } finally {
        for (const timer of debounceTimers.values()) {
          clearTimeout(timer);
        }
      }
    }),
  );

  await Promise.all(sources.map((source) => recordLanes(source, 'startup')));
  console.log(
    `Watching ${folders.size} handoff folder(s) for ${targets.length} handoff file(s): ${targets.map((target) => target.handoffPath).join(', ')}`,
  );

  await watching;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
