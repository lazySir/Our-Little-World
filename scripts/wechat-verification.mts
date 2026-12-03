import { appendFile, cp, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export interface VerificationOptions {
  automationPort: number;
  idePort: number;
  timeoutMs: number;
  readinessTimeoutMs: number;
  libVersion?: string;
}

export interface VerificationSdkVersions {
  requested?: string;
  /** The IDE's selected version; this does not establish that the App is ready. */
  selected?: string;
  /** Only set after the App responds to systemInfo(). */
  runtime?: string;
}

function parseLibVersion(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value) ||
    !value.split('.').every((part) => Number.isSafeInteger(Number(part)))
  )
    throw new Error('WECHAT_LIB_VERSION must be an explicit numeric version such as 3.2.5');
  return value;
}

export function assertRequestedSdkVersion(
  requested: string | undefined,
  actual: unknown,
  source: 'tool' | 'runtime' = 'tool',
): asserts actual is string {
  if (typeof actual !== 'string' || !actual.trim())
    throw new Error(
      `WeChat ${source} SDK version unavailable; cannot verify the requested version`,
    );
  if (requested && requested !== actual)
    throw new Error(
      `WeChat SDK mismatch: requested ${requested}, ${source === 'tool' ? 'tool selected' : 'runtime reported'} ${actual}; ` +
        'results cannot count as verification of the requested version',
    );
}

export const miniProgramCoreRoutes = {
  auth: 'pages/auth/index',
  home: 'pages/home/index',
  wishes: 'pages/wishes/index',
  ledger: 'pages/ledger/index',
  calendar: 'pages/calendar/index',
} as const;

export const miniProgramSmokeRoutes = [
  { path: 'pages/more/index', title: '我们的日常' },
  { path: 'pages/menu/index', title: '今天吃什么' },
  { path: 'pages/anniversaries/index', title: '纪念日' },
  { path: 'pages/baby/index', title: '宝宝成长' },
  { path: 'pages/pregnancy/index', title: '孕期手记', content: '页面巡检确认记录已加载' },
  { path: 'pages/work/index', title: '工作手记' },
  { path: 'pages/letters/index', title: '时光信箱' },
  { path: 'pages/memories/index', title: '回忆相册' },
  { path: 'pages/settings/index', title: '我们的设置' },
] as const;

export function assertMiniProgramRouteCoverage(
  registeredRoutes: readonly string[],
  exercisedRoutes: readonly string[],
): void {
  const registered = new Set(registeredRoutes);
  const exercised = new Set(exercisedRoutes);
  const missing = registeredRoutes.filter((route) => !exercised.has(route));
  const unknown = exercisedRoutes.filter((route) => !registered.has(route));
  const duplicateCount = exercisedRoutes.length - exercised.size;
  if (missing.length || unknown.length || duplicateCount)
    throw new Error(
      `WeChat route coverage mismatch; missing: ${missing.join(', ') || 'none'}; ` +
        `unknown: ${unknown.join(', ') || 'none'}; duplicates: ${duplicateCount}`,
    );
}

export function verificationResult(
  state: {
    hasPrimaryError: boolean;
    primaryError?: unknown;
    stage: string;
    cleanupErrors: readonly string[];
  },
  redact: (value: unknown) => string,
) {
  return {
    ok: !state.hasPrimaryError && state.cleanupErrors.length === 0,
    failedAt: state.hasPrimaryError ? state.stage : undefined,
    error: state.hasPrimaryError ? redact(state.primaryError) : undefined,
    cleanupErrors: [...state.cleanupErrors],
  };
}

export function verificationOptions(environment: NodeJS.ProcessEnv): VerificationOptions {
  const integer = (name: string, fallback: number, minimum: number, maximum: number) => {
    const raw = environment[name] || String(fallback);
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
      throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
    }
    return value;
  };
  const automationPort = integer('WECHAT_AUTO_PORT', 9431, 1, 65535);
  const idePort = integer('WECHAT_IDE_PORT', 9432, 1, 65535);
  if (automationPort === idePort)
    throw new Error('WECHAT_AUTO_PORT and WECHAT_IDE_PORT must use different ports');
  const timeoutMs = integer('WECHAT_TIMEOUT_MS', 240000, 1000, 1800000);
  const readinessTimeoutMs = Math.min(
    integer('WECHAT_READY_TIMEOUT_MS', 30000, 1000, 180000),
    timeoutMs,
  );
  return {
    automationPort,
    idePort,
    timeoutMs,
    readinessTimeoutMs,
    libVersion: parseLibVersion(environment.WECHAT_LIB_VERSION),
  };
}

/** Bind instead of connecting: an existing automation service is never queried or reused. */
export async function assertAutomationPortFree(port: number): Promise<void> {
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', (error: NodeJS.ErrnoException) =>
      reject(
        new Error(
          error.code === 'EADDRINUSE'
            ? `WeChat automation port ${port} is already in use; select another WECHAT_AUTO_PORT`
            : error.message,
        ),
      ),
    );
    probe.listen({ port, host: '127.0.0.1', exclusive: true }, () =>
      probe.close((error) => (error ? reject(error) : resolve())),
    );
  });
}

export async function createVerificationProject(
  source: string,
  destination: string,
  runId: string,
  libVersion?: string,
) {
  if (!/^[a-zA-Z0-9-]+$/.test(runId)) throw new Error('Invalid verification run identifier');
  const requestedVersion = parseLibVersion(libVersion);
  await cp(source, destination, {
    recursive: true,
    errorOnExist: true,
    force: false,
    filter: (file) => path.basename(file) !== 'project.private.config.json',
  });
  const configFile = path.join(destination, 'project.config.json');
  const config = JSON.parse(await readFile(configFile, 'utf8')) as {
    appid: string;
    projectname: string;
    setting?: Record<string, unknown>;
    [key: string]: unknown;
  };
  config.appid = 'touristappid';
  config.projectname = `little-world-verify-${runId}`;
  config.setting = { ...config.setting, urlCheck: false };
  if (requestedVersion) config.libVersion = requestedVersion;
  await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`);
  const marker = `little-world-wechat:${runId}`;
  // Tourist simulators cannot reliably read code-package files with wx.fs.
  // Append only to our disposable copy; the app itself exposes the identity to evaluate().
  await appendFile(
    path.join(destination, 'app.js'),
    `\n;getApp().__worldVerificationMarker = ${JSON.stringify(marker)};\n`,
  );
  return { marker };
}

export async function assertProjectIdentity(
  readMarker: () => Promise<unknown>,
  expected: string,
): Promise<void> {
  let actual: unknown;
  try {
    actual = await readMarker();
  } catch (cause) {
    throw new Error('Cannot verify WeChat project identity; refusing to change its state', {
      cause,
    });
  }
  if (actual !== expected)
    throw new Error('WeChat project identity mismatch; refusing to change its state');
}

export interface MeasuredTouchPoint {
  identifier: number;
  pageX: number;
  pageY: number;
  clientX: number;
  clientY: number;
}

export interface MeasuredTouchEvent {
  touches: MeasuredTouchPoint[];
  changedTouches: MeasuredTouchPoint[];
}

export interface MeasuredTouchElement {
  offset(): Promise<{ top: number | string; left: number | string }>;
  size(): Promise<{ width: number | string; height: number | string }>;
  touchstart(options: MeasuredTouchEvent): Promise<void>;
  touchend(options: MeasuredTouchEvent): Promise<void>;
}

export interface MeasuredTouchViewport {
  height: number;
  scrollTop(): Promise<number | string>;
  scrollTo(top: number): Promise<unknown>;
}

/** Older automator tap() implementations use local offsets for deeply nested elements. */
export async function tapMeasuredElement(
  element: MeasuredTouchElement,
  viewport: MeasuredTouchViewport,
  options: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 2500;
  const intervalMs = options.intervalMs ?? 50;
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    !Number.isFinite(intervalMs) ||
    intervalMs < 0
  )
    throw new Error('Invalid WeChat measured tap timeout');
  if (!Number.isFinite(viewport.height) || viewport.height <= 0)
    throw new Error('Invalid WeChat measured tap layout: viewport height');
  const deadline = Date.now() + timeoutMs;
  const bounded = <T,>(operation: () => Promise<T>) => {
    options.signal?.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Timed out: WeChat measured tap');
    return runBounded(operation, {
      label: 'WeChat measured tap',
      timeoutMs: remaining,
      signal: options.signal,
    });
  };
  const numeric = (value: number | string): number =>
    typeof value === 'string' && !value.trim() ? Number.NaN : Number(value);
  const readLayout = async () => {
    const [offset, size, scroll] = await Promise.all([
      element.offset(),
      element.size(),
      viewport.scrollTop(),
    ]);
    const layout = {
      top: numeric(offset.top),
      left: numeric(offset.left),
      width: numeric(size.width),
      height: numeric(size.height),
      scroll: numeric(scroll),
    };
    if (
      !Object.values(layout).every(Number.isFinite) ||
      layout.width <= 0 ||
      layout.height <= 0 ||
      layout.scroll < 0 ||
      layout.left + layout.width / 2 <= 0
    )
      throw new Error('Invalid WeChat measured tap layout: element bounds or scroll position');
    return layout;
  };
  let previous: Awaited<ReturnType<typeof readLayout>> | undefined;
  let scrollRequested = false;
  while (Date.now() < deadline) {
    const layout = await bounded(readLayout);
    const pageX = layout.left + layout.width / 2;
    const pageY = layout.top + layout.height / 2;
    const clientY = pageY - layout.scroll;
    const visible = clientY > 0 && clientY < viewport.height;
    const stable =
      previous !== undefined &&
      (Object.keys(layout) as (keyof typeof layout)[]).every(
        (key) => layout[key] === previous?.[key],
      );
    if (visible && stable) {
      const point = { identifier: 0, pageX, pageY, clientX: pageX, clientY };
      await bounded(() => element.touchstart({ touches: [point], changedTouches: [point] }));
      await bounded(() => element.touchend({ touches: [], changedTouches: [point] }));
      return;
    }
    if (!visible && !scrollRequested) {
      await bounded(() => viewport.scrollTo(Math.max(0, pageY - viewport.height / 2)));
      scrollRequested = true;
      previous = undefined;
    } else {
      previous = layout;
    }
    const remaining = deadline - Date.now();
    if (remaining > 0)
      await delay(Math.min(intervalMs, remaining), undefined, { signal: options.signal });
  }
  throw new Error('Timed out: WeChat measured tap; target did not become visible and stable');
}

/** The CLI may report success before its automation listener is accepting connections. */
export async function connectAfterLaunch<T>(
  connect: () => Promise<T>,
  options: {
    timeoutMs: number;
    intervalMs?: number;
    signal?: AbortSignal;
    lateResult?: (value: T) => void | Promise<void>;
  },
): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    options.signal?.throwIfAborted();
    try {
      return await runBounded(connect, {
        label: 'WeChat automation connection',
        timeoutMs: Math.max(1, deadline - Date.now()),
        signal: options.signal,
        lateResult: options.lateResult,
      });
    } catch (error) {
      options.signal?.throwIfAborted();
      if (
        !(error instanceof Error) ||
        !/^(Failed connecting to |Connection closed, check)/.test(error.message)
      )
        throw error;
      lastError = error;
    }
    const remaining = deadline - Date.now();
    if (remaining > 0)
      await delay(Math.min(options.intervalMs ?? 350, remaining), undefined, {
        signal: options.signal,
      });
  }
  throw new Error('Timed out: WeChat automation connection after launch', { cause: lastError });
}

/** An open automation socket does not guarantee that App commands can execute yet. */
export async function waitForAppReady<T>(
  readOnlyProbe: () => Promise<T | undefined | null | false>,
  options: {
    timeoutMs: number;
    attemptTimeoutMs?: number;
    intervalMs?: number;
    signal?: AbortSignal;
  },
): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    options.signal?.throwIfAborted();
    try {
      // A swallowed read can finish late safely; never use this for mutating commands.
      const result = await runBounded(readOnlyProbe, {
        label: 'WeChat App readiness read',
        timeoutMs: Math.max(1, Math.min(options.attemptTimeoutMs ?? 1000, deadline - Date.now())),
        signal: options.signal,
      });
      if (result) return result;
    } catch (error) {
      options.signal?.throwIfAborted();
      lastError = error;
    }
    const remaining = deadline - Date.now();
    if (remaining > 0)
      await delay(Math.min(options.intervalMs ?? 150, remaining), undefined, {
        signal: options.signal,
      });
  }
  throw new Error('Timed out: WeChat App readiness', { cause: lastError });
}

/** SDK calls do not support AbortSignal; race them while disposing of a late connection. */
export function runBounded<T>(
  operation: () => Promise<T>,
  options: {
    label: string;
    timeoutMs: number;
    signal?: AbortSignal;
    lateResult?: (value: T) => void | Promise<void>;
  },
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (success: boolean, value: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (success) resolve(value as T);
      else reject(value);
    };
    const abort = () =>
      finish(false, options.signal?.reason || new Error('WeChat verification interrupted'));
    if (options.signal?.aborted) {
      abort();
      return;
    }
    options.signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(
      () => finish(false, new Error(`Timed out: ${options.label}`)),
      options.timeoutMs,
    );
    Promise.resolve()
      .then(() => {
        options.signal?.throwIfAborted();
        return operation();
      })
      .then(
        (value) => {
          if (settled)
            void Promise.resolve()
              .then(() => options.lateResult?.(value))
              .catch(() => {});
          else finish(true, value);
        },
        (error) => finish(false, error),
      );
  });
}
