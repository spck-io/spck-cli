/**
 * Spck Networking CLI - Proxy Mode Entry Point
 * Connects to proxy server for remote filesystem, git, and terminal access
 */

import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'module';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import jwt from 'jsonwebtoken';
import { loadConfig, ConfigNotFoundError } from './config/config.js';
import {
  loadCredentials,
  loadConnectionSettings,
  isServerTokenExpired,
  clearCredentials,
  clearConnectionSettings,
  getCredentialsPath,
  getConnectionSettingsPath,
  loadServerPreference,
  saveServerPreference,
} from './config/credentials.js';
import { fetchServerList, displayServerPings, getDefaultServerList, normalizeServerUrl, formatServerName, measureServerPing } from './config/server-selection.js';
import { authenticateWithFirebase, getValidFirebaseToken, refreshFirebaseToken, abortCurrentAuth } from './connection/firebase-auth.js';
import { confirm, runSetup } from './setup/wizard.js';
import { detectTools, displayFeatureSummary } from './utils/tool-detection.js';
import { ensureProjectDir, isDirectory } from './utils/project-dir.js';
import { isMainModule } from './utils/paths.js';
import { ProxyClient } from './proxy/ProxyClient.js';
import { RPCRouter } from './rpc/router.js';
import { ServerConfig, FirebaseCredentials, StoredCredentials } from './types.js';
import { t, detectLocale, setLocale } from './i18n/index.js';
import { Dashboard } from './dashboard/Dashboard.js';
import { LogBuffer } from './dashboard/LogBuffer.js';
import { WakeLock } from './dashboard/WakeLock.js';
import { AMBIGUOUS_WIDTH_CHARS } from './dashboard/screen.js';
import { isClassicWindowsConsole, measureConsoleWidths } from './utils/windows-console.js';
import { skipCurrentDirectoryInProgramSearch } from './utils/program-lookup.js';

// The CLI's own version. yargs' .version() with no argument reads the
// package.json nearest the working folder, so an installed CLI printed that
// project's version, or "unknown" outside a project.
const { version: CLI_VERSION } = createRequire(import.meta.url)('../package.json') as { version: string };

let proxyClient: ProxyClient | null = null;
let dashboard: Dashboard | null = null;
let shuttingDown = false;

/**
 * Start the proxy client
 */
export async function startProxyClient(
  configPath?: string,
  options?: {
    disableGit?: boolean;
    disableRipgrep?: boolean;
    disableLanguageServer?: boolean;
    serverOverride?: string;
    rootOverride?: string;
  }
): Promise<void> {
  // The dashboard needs an interactive terminal; piped / service runs keep
  // plain log output. Buffer routine startup output for the dashboard's log view.
  const useDashboard = !!process.stdout.isTTY && !!process.stdin.isTTY;
  // Before anything reads the keyboard: the classic Windows console's font
  // decides how wide it draws the dashboard's symbols and how to draw QR codes
  if (useDashboard && isClassicWindowsConsole()) await measureConsoleWidths(AMBIGUOUS_WIDTH_CHARS);
  const logBuffer = useDashboard ? new LogBuffer() : null;
  logBuffer?.install();
  let startupOutputVisible = !logBuffer;
  let dashboardStarted = false;
  const showStartupOutput = () => {
    startupOutputVisible = true;
    logBuffer?.setPassthrough(true);
  };
  const hideStartupOutput = () => {
    startupOutputVisible = false;
    logBuffer?.setPassthrough(false);
  };
  hideStartupOutput();

  // Some connection failures exit directly, before the startup catch runs.
  const onStartupExit = () => {
    if (logBuffer && !startupOutputVisible) {
      process.stderr.write(logBuffer.entries.slice(-20).map((entry) => entry.text).join('\n') + '\n');
    }
  };
  if (logBuffer) process.once('exit', onStartupExit);

  console.log('\n' + '='.repeat(60));
  console.log('     ' + t('app.title'));
  console.log('='.repeat(60) + '\n');

  try {
    // Step 0: Ensure project directory is set up (creates symlink)
    ensureProjectDir(process.cwd());

    // Step 1: Load or create configuration
    let config: ServerConfig;

    try {
      config = loadConfig(configPath);
      console.log('✅ ' + t('config.loaded') + '\n');
    } catch (error: any) {
      if (error instanceof ConfigNotFoundError) {
        // Run setup wizard for missing config
        showStartupOutput();
        console.log(t('config.notFound') + '\n');
        config = await runSetup(configPath);
        hideStartupOutput();
      } else if (error.code === 'CORRUPTED' || error instanceof SyntaxError) {
        // Config file is corrupted - trigger setup wizard
        showStartupOutput();
        console.warn('⚠️  ' + t('config.corrupted'));
        console.warn('   ' + t('config.corruptedRunSetup') + '\n');
        config = await runSetup(configPath);
        hideStartupOutput();
      } else {
        throw error;
      }
    }

    // --root applies to this run only: the config file on disk keeps its root
    if (options?.rootOverride) {
      config.root = path.resolve(options.rootOverride);
    }

    // Step 2: Authenticate with Firebase
    let storedCredentials: StoredCredentials | null = null;
    let credentials: FirebaseCredentials;

    try {
      storedCredentials = loadCredentials();
    } catch (error: any) {
      if (error.code === 'CORRUPTED') {
        // Credentials file is corrupted - trigger re-authentication
        storedCredentials = null; // Will trigger re-auth below
      } else {
        throw error;
      }
    }

    if (!storedCredentials) {
      // No stored credentials - full authentication required
      credentials = await authenticateWithFirebase(showStartupOutput);
    } else {
      // Have stored credentials - generate fresh ID token using refresh token
      credentials = await getValidFirebaseToken(storedCredentials, showStartupOutput);
    }
    hideStartupOutput();
    if (storedCredentials) {
      console.log('✅ ' + t('auth.credentialsLoaded'));
      console.log(`   ${t('auth.userId', { userId: credentials.userId })}\n`);
    }

    // Step 3: Validate root directory
    if (!isDirectory(config.root)) {
      console.error(`\n❌ ${t('errors.rootNotFound', { path: config.root })}\n`);
      console.error(t('errors.rootNotFoundHint'));
      console.error('  spck --setup\n');
      process.exit(1);
    }

    // Step 4: Detect tools
    const tools = await detectTools({
      disableGit: options?.disableGit,
      disableRipgrep: options?.disableRipgrep,
    });

    // Apply --no-language-server flag (overrides config)
    if (options?.disableLanguageServer) {
      config.languageServer = { ...(config.languageServer || { enabled: true }), enabled: false };
    }

    // Step 5: Initialize RPC Router
    RPCRouter.initialize(config.root, config, tools);

    // Step 6: Check connection settings
    let connectionSettings = null;
    let needsReconnect = false;

    try {
      connectionSettings = loadConnectionSettings();
    } catch (error: any) {
      if (error.code === 'CORRUPTED') {
        // Connection settings corrupted - will reconnect with Firebase credentials
        console.warn('⚠️  ' + t('connection.settingsCorrupted') + '\n');
        connectionSettings = null;
        needsReconnect = true;
      } else {
        throw error;
      }
    }

    if (!connectionSettings) {
      if (!needsReconnect) {
        console.log(t('connection.noExisting') + '\n');
      }
      needsReconnect = true;
    } else if (isServerTokenExpired(connectionSettings)) {
      console.log('⚠️  ' + t('connection.tokenExpired') + '\n');
      needsReconnect = true;
    } else {
      console.log('✅ ' + t('connection.existingFound'));
      console.log(`   ${t('connection.connectedAt', { date: new Date(connectionSettings.connectedAt).toLocaleString() })}\n`);
    }

    // Step 7: Display feature summary
    displayFeatureSummary(tools, config.terminal.enabled, config.security.userAuthenticationEnabled, config.browserProxy?.enabled ?? true, config.languageServer?.enabled ?? true, config.acp?.enabled ?? true);

    // Step 8: Pick the first relay to try (override > saved > ping-best)
    let initialServer: string | null = null;

    if (options?.serverOverride) {
      initialServer = options.serverOverride;
      saveServerPreference(initialServer);
      console.log(`✅ ${t('server.usingOverride', { url: formatServerName(initialServer) })}\n`);
    } else {
      const storedServer = loadServerPreference();
      const savedServer = storedServer ? normalizeServerUrl(storedServer) : null;
      if (savedServer) {
        initialServer = savedServer;
        console.log(`✅ ${t('server.usingSaved', { url: formatServerName(savedServer) })}\n`);
      }
    }

    // Step 9: Connect with ping-ordered fallback.
    // A /health ping succeeding doesn't guarantee the websocket proxy works,
    // so we treat any candidate as provisional until connect() actually returns.
    const tried = new Set<string>();
    let lastError: Error | null = null;
    let connected = false;

    const RATE_LIMIT_MAX_RETRIES = 3;
    const RATE_LIMIT_WAIT_CAP_SECONDS = 120;

    // Only a person at a terminal can answer the prompt. Unattended runs take
    // over, so a restarted service doesn't stay locked out by its old instance.
    let onDuplicate: 'ask' | 'takeover' = process.stdin.isTTY && process.stdout.isTTY ? 'ask' : 'takeover';

    const tryConnect = async (url: string, useExistingToken: boolean): Promise<boolean> => {
      tried.add(url);
      console.log(`🌐 ${t('server.attempting', { url: formatServerName(url) })}`);

      for (let attempt = 0; attempt <= RATE_LIMIT_MAX_RETRIES; attempt++) {
        proxyClient = new ProxyClient({
          config,
          configPath,
          firebaseToken: credentials.firebaseToken,
          userId: credentials.userId,
          tools,
          existingConnectionSettings: useExistingToken ? (connectionSettings || undefined) : undefined,
          proxyServerUrl: url,
          onDuplicate,
        });

        try {
          await proxyClient.connect();
          saveServerPreference(url);
          return true;
        } catch (error: any) {
          lastError = error;
          proxyClient.forceCleanup();
          proxyClient = null;

          if (error?.code === 'client_id_in_use') {
            showStartupOutput();
            console.warn(`\n⚠️  ${t('proxyError.clientIdInUse')}`);
            console.warn(t('proxyError.clientIdInUseHint'));
            if (!await confirm(t('proxyError.clientIdInUsePrompt'))) {
              console.log(`${t('proxyError.clientIdInUseDeclined')}\n`);
              process.exit(0);
            }
            hideStartupOutput();
            onDuplicate = 'takeover';
            attempt--; // Doesn't use up a rate-limit retry
            continue;
          }

          // 'rate_limited' is an upstream signal (subscription API throttled us);
          // a different relay will hit the same upstream, so retry the same URL
          // after the server-advised wait instead of falling through to fallbacks.
          if (error?.code === 'rate_limited' && attempt < RATE_LIMIT_MAX_RETRIES) {
            const waitSeconds = Math.min(
              typeof error.retryAfter === 'number' && error.retryAfter > 0 ? error.retryAfter : 60,
              RATE_LIMIT_WAIT_CAP_SECONDS
            );
            console.warn(`⏳ ${t('server.rateLimitedRetrying', { url: formatServerName(url), seconds: waitSeconds })}\n`);
            await new Promise(r => setTimeout(r, waitSeconds * 1000));
            continue;
          }

          if (error?.code === 'rate_limited') {
            console.warn(`⚠️  ${t('server.rateLimitedGivingUp', { url: formatServerName(url), attempts: RATE_LIMIT_MAX_RETRIES + 1 })}\n`);
          } else {
            console.warn(`⚠️  ${t('server.relayFailed', { url: formatServerName(url), message: error.message })}\n`);
          }
          return false;
        }
      }

      return false;
    };

    // First attempt: override or saved server, with stored serverToken
    if (initialServer) {
      if (await tryConnect(initialServer, true)) {
        connected = true;
      }
    }

    // Fallback: ping all servers and try the rest in ping order.
    // Stale serverToken won't be valid against a different relay, so drop it.
    if (!connected) {
      let fallbackUrls: string[] = [];
      try {
        console.log('🌐 ' + (initialServer ? t('server.selectingFallback') : t('server.selectingBest')));
        const servers = await fetchServerList();
        const pingResults = await displayServerPings(servers);
        fallbackUrls = servers
          .map(s => ({ url: s.url, ping: pingResults.get(s.url) ?? Infinity }))
          .filter(r => r.ping !== Infinity && !tried.has(r.url))
          .sort((a, b) => a.ping - b.ping)
          .map(r => r.url);
      } catch (error: any) {
        console.warn(`⚠️  ${t('server.failedSelect', { message: error.message })}`);
        fallbackUrls = getDefaultServerList()
          .map(s => s.url)
          .filter(u => !tried.has(u));
      }

      for (const url of fallbackUrls) {
        if (await tryConnect(url, false)) {
          connected = true;
          break;
        }
      }
    }

    if (!connected || !proxyClient) {
      throw lastError ?? new Error(t('server.allRelaysFailed'));
    }

    if (logBuffer) {
      dashboard = new Dashboard({
        proxy: proxyClient,
        config,
        configPath,
        tools,
        logs: logBuffer,
        wakeLock: new WakeLock(),
        relays: {
          list: fetchServerList,
          ping: (url) => measureServerPing(url),
          switchTo: switchRelay,
        },
        onQuit: () => shutdown('SIGINT'),
      });
      dashboard.start();
      dashboardStarted = true;
    }

  } catch (error: any) {
    showStartupOutput();
    // Handle specific error cases with helpful messages
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      // Permission error
      console.error('\n❌ ' + t('errors.permissionError') + '\n');
      console.error(`${t('errors.permissionPath', { path: error.path || 'unknown' })}`);
      console.error(`${t('errors.permissionOperation', { operation: error.operation || 'file operation' })}\n`);
      console.error(t('errors.permissionFix'));
      console.error('  ' + t('errors.permissionFixCmd1'));
      console.error('  ' + t('errors.permissionFixCmd2') + '\n');
      console.error(t('errors.permissionFixHint') + '\n');
      process.exit(1);
    } else if (error.code === 'ENOSPC') {
      // Disk full error
      console.error('\n❌ ' + t('errors.diskFull') + '\n');
      console.error(`${t('errors.permissionPath', { path: error.path || 'unknown' })}`);
      console.error(`${t('errors.permissionOperation', { operation: error.operation || 'file operation' })}\n`);
      console.error(t('errors.diskFullHint') + '\n');
      process.exit(1);
    } else if (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND' || error.code === 'ETIMEDOUT') {
      // Network/proxy connection error
      console.error('\n❌ ' + t('errors.cannotConnect') + '\n');
      console.error(`${t('errors.cannotConnectError', { message: error.message })}\n`);
      console.error(t('errors.cannotConnectCauses'));
      console.error('  ' + t('errors.cannotConnectCause1'));
      console.error('  ' + t('errors.cannotConnectCause2'));
      console.error('  ' + t('errors.cannotConnectCause3') + '\n');
      console.error(t('errors.cannotConnectHint') + '\n');
      process.exit(1);
    } else {
      // Generic error
      console.error('\n❌ ' + t('errors.failedToStart', { message: error.message }));

      if (error.stack) {
        console.error('\nStack trace:');
        console.error(error.stack);
      }

      process.exit(1);
    }
  } finally {
    process.off('exit', onStartupExit);
    if (!dashboardStarted) logBuffer?.uninstall();
  }
}

/**
 * Move the running CLI to another relay (from the dashboard). The ID token
 * from startup expires after an hour, so sign in with a fresh one; there's
 * nobody to answer a browser sign-in, so a refresh that needs one fails.
 */
async function switchRelay(url: string): Promise<ProxyClient> {
  const current = proxyClient;
  if (!current) throw new Error(t('server.allRelaysFailed'));
  const stored = loadCredentials();
  if (!stored) throw new Error(t('auth.noRefreshToken'));
  const credentials = await refreshFirebaseToken(stored, undefined, { interactive: false });
  const next = await current.switchTo(url, credentials);
  proxyClient = next;
  try {
    saveServerPreference(url);
  } catch (error: any) {
    // The switch worked; only the next start would use the old relay
    console.warn(`⚠️  ${t('dashboard.saveFailed', { message: error.message })}`);
  }
  return next;
}

/**
 * Logout - clear credentials and connection settings
 */
export async function logout(): Promise<void> {
  console.log('\n=== ' + t('logout.title') + ' ===\n');

  let clearedSomething = false;

  // Clear user credentials
  const credentialsPath = getCredentialsPath();
  if (fs.existsSync(credentialsPath)) {
    clearCredentials();
    console.log('✅ ' + t('logout.clearedCredentials'));
    console.log(`   ${t('logout.removed', { path: credentialsPath })}`);
    clearedSomething = true;
  }

  // Clear connection settings
  const settingsPath = getConnectionSettingsPath();
  if (fs.existsSync(settingsPath)) {
    clearConnectionSettings();
    console.log('✅ ' + t('logout.clearedSettings'));
    console.log(`   ${t('logout.removed', { path: settingsPath })}`);
    clearedSomething = true;
  }

  if (!clearedSomething) {
    console.log('ℹ️  ' + t('logout.noCredentials'));
    console.log('   ' + t('logout.notLoggedIn') + '\n');
  } else {
    console.log('\n✨ ' + t('logout.success') + '\n');
    console.log(t('logout.runAgain') + '\n');
  }

  process.exit(0);
}

/**
 * Show account information - email and subscription status
 */
export async function showAccountInfo(): Promise<void> {
  console.log('\n' + '='.repeat(60));
  console.log('     ' + t('account.title'));
  console.log('='.repeat(60) + '\n');

  try {
    // Load stored credentials
    let storedCredentials: StoredCredentials | null = null;
    try {
      storedCredentials = loadCredentials();
    } catch (error: any) {
      if (error.code === 'CORRUPTED') {
        console.error('❌ ' + t('account.credentialsCorrupted'));
        console.error('   ' + t('account.credentialsCorruptedHint1'));
        console.error('     ' + t('account.credentialsCorruptedHint2') + '\n');
        process.exit(1);
      }
      throw error;
    }

    if (!storedCredentials) {
      console.log('ℹ️  ' + t('account.notLoggedIn'));
      console.log('   ' + t('account.notLoggedInHint1'));
      console.log('     ' + t('account.notLoggedInHint2') + '\n');
      process.exit(0);
    }

    // Get fresh Firebase token
    console.log('🔄 ' + t('account.fetching') + '\n');
    const credentials = await getValidFirebaseToken(storedCredentials);

    // Decode JWT to extract user information
    const decoded: any = jwt.decode(credentials.firebaseToken);

    if (!decoded) {
      console.error('❌ ' + t('account.decodeFailed') + '\n');
      process.exit(1);
    }

    console.log('✅ ' + t('account.loggedIn') + '\n');
    console.log(`   ${t('account.userId', { userId: credentials.userId })}`);

    // Extract email from JWT claims if available
    if (decoded.email) {
      console.log(`   ${t('account.email', { email: decoded.email })}`);
      if (decoded.email_verified !== undefined) {
        console.log(`   ${t('account.verified', { status: decoded.email_verified ? t('account.yes') : t('account.no') })}`);
      }
    }

    // Show token expiry
    if (decoded.exp) {
      const expiryDate = new Date(decoded.exp * 1000);
      const now = new Date();
      const timeLeft = expiryDate.getTime() - now.getTime();
      const hoursLeft = Math.floor(timeLeft / (1000 * 60 * 60));
      const minutesLeft = Math.floor((timeLeft % (1000 * 60 * 60)) / (1000 * 60));

      console.log(`\n   ${t('account.tokenExpires', { date: expiryDate.toLocaleString() })}`);
      if (timeLeft > 0) {
        console.log(`   ${t('account.timeRemaining', { hours: hoursLeft, minutes: minutesLeft })}`);
      }
    }

    // Check for subscription information in JWT claims
    if (decoded.subscription || decoded.premium || decoded.plan) {
      console.log('\n📋 ' + t('account.subscription'));
      if (decoded.subscription) {
        console.log(`   ${t('account.status', { status: decoded.subscription })}`);
      }
      if (decoded.plan) {
        console.log(`   ${t('account.plan', { plan: decoded.plan })}`);
      }
      if (decoded.premium !== undefined) {
        console.log(`   ${t('account.premium', { status: decoded.premium ? t('account.yes') : t('account.no') })}`);
      }
    }

    console.log('\n' + '='.repeat(60) + '\n');

    process.exit(0);

  } catch (error: any) {
    console.error('\n❌ ' + t('account.fetchFailed') + '\n');
    console.error(`   ${t('account.fetchFailedError', { message: error.message })}\n`);

    if (error.code === 'EACCES' || error.code === 'EPERM') {
      console.error('   ' + t('account.permissionDenied'));
      console.error('   ' + t('account.permissionHint1') + '\n');
      console.error('     ' + t('account.permissionHint2') + '\n');
    } else if (error.code === 'ENOTFOUND' || error.code === 'ETIMEDOUT') {
      console.error('   ' + t('account.networkError'));
      console.error('   ' + t('account.networkHint') + '\n');
    }

    process.exit(1);
  }
}

/**
 * Graceful shutdown: leave the dashboard, disconnect, exit
 */
async function shutdown(signal: string): Promise<void> {
  // A second Ctrl+C while disconnecting means "stop waiting"
  if (shuttingDown) process.exit(130);
  shuttingDown = true;

  dashboard?.stop();
  console.log(`\n\n${t('setup.received', { signal })}`);

  // Abort any pending authentication (cancels in-flight fetch + closes callback server)
  abortCurrentAuth();

  if (proxyClient) {
    try {
      await proxyClient.disconnect();
    } catch (error: any) {
      console.error(t('errors.shutdownError', { message: error.message }));
    }
  }

  console.log(t('app.goodbye') + ' 👋\n');
  process.exit(0);
}

/**
 * Setup graceful shutdown
 */
function setupGracefulShutdown(): void {
  // Any other exit (relay terminated us, fatal error) happens while the
  // dashboard owns the screen — restore it and show what led to the exit.
  process.on('exit', () => dashboard?.stop({ printTail: true }));

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // Handle uncaught errors
  process.on('uncaughtException', (error) => {
    console.error('\n❌ ' + t('errors.uncaughtException', { message: error.message }));
    console.error(error.stack);
    process.exit(1);
  });

  process.on('unhandledRejection', (reason: any) => {
    console.error('\n❌ ' + t('errors.unhandledRejection', { message: reason?.message || reason }));
    if (reason?.stack) {
      console.error(reason.stack);
    }
    process.exit(1);
  });
}

/**
 * Main CLI entry point - parse arguments and run appropriate command
 */
export async function main(): Promise<void> {
  // Before anything starts a program: git, rg or curl in the project must not run
  skipCurrentDirectoryInProgramSearch();
  setupGracefulShutdown();
  detectLocale();

  const argv = yargs(hideBin(process.argv))
    .usage('Usage: $0 [options]')
    .example('$0', 'Start the proxy client with default settings')
    .example('$0 --setup', 'Run the interactive setup wizard')
    .example('$0 --account', 'Show current account email and subscription status')
    .example('$0 --logout', 'Logout and clear all credentials')
    .example('$0 -c /path/to/config.json', 'Use a custom configuration file')
    .example('$0 -r /path/to/project', 'Serve a different directory for this run')
    .option('config', {
      alias: 'c',
      type: 'string',
      description: 'Path to configuration file (default: .spck-editor/config/spck-cli.config.json)',
    })
    .option('setup', {
      type: 'boolean',
      description: 'Run interactive setup wizard',
      default: false,
    })
    .option('account', {
      type: 'boolean',
      description: 'Show account information (email and subscription status)',
      default: false,
    })
    .option('logout', {
      type: 'boolean',
      description: 'Logout and clear all credentials and connection settings',
      default: false,
    })
    .option('locale', {
      type: 'string',
      description: 'Set locale for CLI output (e.g., en, es, fr, ja, ko, pt, zh-Hans)',
    })
    .option('root', {
      alias: 'r',
      type: 'string',
      description: 'Root directory to serve for this run (overrides config)',
    })
    .option('server', {
      alias: 's',
      type: 'string',
      description: 'Proxy server URL override (e.g., cli-na-1.spck.io)',
    })
    // Hidden development flags (not documented)
    .option('__internal_disable_ripgrep', {
      type: 'boolean',
      hidden: true,
      default: false,
    })
    .option('__internal_disable_git', {
      type: 'boolean',
      hidden: true,
      default: false,
    })
    .option('language-server', {
      type: 'boolean',
      description: 'Enable the remote language server (TypeScript / Python). Use --no-language-server to disable.',
      default: true,
    })
    .help()
    .alias('help', 'h')
    .version(CLI_VERSION)
    .alias('version', 'v')
    .strict()
    .fail((msg, err, _yargs) => {
      if (err) throw err; // Preserve stack trace for actual errors
      console.error('\n❌ ' + t('errors.cliError', { message: msg }));
      console.error('\n' + t('errors.cliErrorHint') + '\n');
      process.exit(1);
    })
    .epilogue(
      'For more information, visit: https://github.com/spck-io/spck\n\n' +
      'Configuration:\n' +
      '  User credentials: ~/.spck-editor/.credentials.json\n' +
      '  Project data: ~/.spck-editor/projects/{project_id}/\n' +
      '  Project directory: .spck-editor/ (contains local files and config symlink)\n' +
      '  Config symlink: .spck-editor/config -> ~/.spck-editor/projects/{project_id}/\n\n' +
      'Authentication:\n' +
      '  The CLI uses Firebase authentication to securely connect to the proxy server.\n' +
      '  You will be prompted to authenticate on first run or when credentials expire.\n' +
      '  Use --logout to clear credentials and connection settings.'
    )
    .parseSync();

  // Apply --locale if provided
  if (argv.locale) {
    setLocale(argv.locale as string);
  }

  // Execute the appropriate command
  if (argv.account) {
    await showAccountInfo();
  } else if (argv.logout) {
    await logout();
  } else if (argv.setup) {
    await runSetup(argv.config as string | undefined);
    process.exit(0);
  } else {
    await startProxyClient(argv.config as string | undefined, {
      disableGit: argv.__internal_disable_git as boolean | undefined,
      disableRipgrep: argv.__internal_disable_ripgrep as boolean | undefined,
      disableLanguageServer: argv['language-server'] === false ? true : undefined,
      serverOverride: argv.server as string | undefined,
      rootOverride: argv.root as string | undefined,
    });
  }
}

// Auto-run if executed directly (e.g., via npm start or node dist/index.js)
if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch((error: any) => {
    console.error(t('errors.cliError', { message: error.message }));
    process.exit(1);
  });
}
