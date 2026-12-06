/**
 * Firebase authentication via relay with an optional local callback
 * Opens browser for OAuth flow, captures tokens via relay or localhost POST
 *
 * Security features:
 * - Token sent via POST body (not in URL) to prevent leaking via browser history/referrer
 * - State parameter for CSRF protection
 * - Localhost-only callback server
 */

import * as http from 'http';
import * as crypto from 'crypto';
import jwt from 'jsonwebtoken';
import open from 'open';
import { FirebaseCredentials, StoredCredentials } from '../types.js';
import { saveCredentials } from '../config/credentials.js';
import { logAuth } from '../utils/logger.js';
import { printQr } from '../utils/qr.js';
import { t } from '../i18n/index.js';
import { fetchServerList, selectBestServer, isValidDomain } from '../config/server-selection.js';
import { createAuthKeyPair, verificationCode } from './auth-seal.js';

const AUTH_TIMEOUT = 10 * 60 * 1000; // 10 minutes
const FIREBASE_AUTH_BASE_URL = 'https://spck.io/auth';

// Module-level references to allow aborting auth from outside (e.g., SIGINT handler)
let _authAbortController: AbortController | null = null;
let _authCallbackServer: http.Server | null = null;

/**
 * Abort any in-progress authentication (e.g., on SIGINT).
 * Cancels the pending fetch and closes the local callback server.
 */
export function abortCurrentAuth(): void {
  _authAbortController?.abort();
  _authCallbackServer?.close();
  _authAbortController = null;
  _authCallbackServer = null;
}

/**
 * Find an available port for the local callback server
 */
async function getAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = http.createServer();

    server.listen(0, () => {
      const address = server.address();
      const port = typeof address === 'string' ? 0 : address?.port || 0;

      server.close(() => {
        resolve(port);
      });
    });

    server.on('error', reject);
  });
}

interface TokenResult {
  token: string;
  refreshToken: string;
}

// Body of a 200 from the token poll endpoint; the tokens are absent until the browser posts them
interface TokenPollResponse {
  idToken?: string;
  refreshToken?: string;
}

/**
 * Long-poll proxy server for token (manual flow).
 * The server holds the connection open until the browser posts the token (up to 30s),
 * then returns 202 on timeout so we reconnect immediately — minimal round-trips.
 */
async function pollServerForToken(
  serverUrl: string,
  code: string,
  openRefreshToken: (value: string) => string,
  signal: AbortSignal,
): Promise<TokenResult | null> {
  while (!signal.aborted) {
    try {
      const response = await fetch(`https://${serverUrl}/api/auth/token/poll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
        signal
      });

      if (response.status === 202) {
        // Server hold timed out — reconnect immediately (no sleep needed)
        continue;
      }

      if (!response.ok) {
        // Brief pause on unexpected errors before retrying
        await new Promise(resolve => setTimeout(resolve, 3000));
        continue;
      }

      const result = await response.json() as TokenPollResponse;
      if (result.idToken && result.refreshToken) {
        // A token that fails to open is ignored, so a bad submission can't end sign-in.
        return { token: result.idToken, refreshToken: openRefreshToken(result.refreshToken) };
      }

      // Unexpected successful response without tokens — brief pause
      await new Promise(resolve => setTimeout(resolve, 1000));
    } catch (error: any) {
      if (error.name === 'AbortError') return null;
      // Network error — wait before retrying
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }

  return null;
}

/**
 * Parse POST body from request
 */
function parsePostBody(req: http.IncomingMessage): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk.toString(); });
    req.on('end', () => {
      try {
        // Try JSON first
        if (req.headers['content-type']?.includes('application/json')) {
          resolve(JSON.parse(body));
        } else {
          // Parse URL-encoded form data
          const params = new URLSearchParams(body);
          const result: Record<string, string> = {};
          params.forEach((value, key) => { result[key] = value; });
          resolve(result);
        }
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

/**
 * Authenticate with Firebase using relay or a secure local callback server
 * Tokens are sent via POST to prevent exposure in URLs
 * onInteractiveAuth lets quiet startup reveal the sign-in instructions.
 */
export async function authenticateWithFirebase(onInteractiveAuth?: () => void): Promise<FirebaseCredentials> {
  onInteractiveAuth?.();
  console.log('\n=== ' + t('auth.title') + ' ===\n');

  // 1. Select best proxy server
  const servers = await fetchServerList();
  const { server: selectedServer } = await selectBestServer(servers);
  const proxyServerUrl = selectedServer.url;

  if (!isValidDomain(proxyServerUrl)) {
    throw new Error(`Untrusted proxy server domain: ${proxyServerUrl}`);
  }

  // 2. Start local HTTP server
  const port = await getAvailablePort();
  console.log(t('auth.startingCallback', { port: String(port) }));

  const callbackServer = http.createServer();

  await new Promise<void>(resolve => {
    callbackServer.listen(port, () => resolve());
  });

  const redirectUrl = `http://localhost:${port}/callback`;

  // 3. Generate independent secrets for the relay and the localhost callback
  const code = crypto.randomBytes(32).toString('hex');
  const state = crypto.randomBytes(32).toString('hex');
  const keyPair = createAuthKeyPair(code);

  // 4. Include relay parameters in both links so the browser can authenticate
  // even when localhost is blocked or upgraded to HTTPS. QR/manual links
  // remain relay-only so they also work from another device.
  // Secrets go in the URL fragment, which browsers never send to the server.
  const manualParams = new URLSearchParams({ code, server: proxyServerUrl, pk: keyPair.publicKey });
  const manualUrl = `${FIREBASE_AUTH_BASE_URL}#${manualParams}`;

  // Chrome can try localhost first and fall back; Safari and other browsers
  // use the relay directly, as selected by the auth page.
  const browserParams = new URLSearchParams(manualParams);
  browserParams.set('auto', '1');
  browserParams.set('redirect', redirectUrl);
  browserParams.set('state', state);
  const browserUrl = `${FIREBASE_AUTH_BASE_URL}#${browserParams}`;

  // 5. Open browser (primary method)
  console.log(t('auth.openingBrowser') + '\n');

  try {
    await open(browserUrl);
  } catch (error: any) {
    console.warn('⚠️  ' + t('auth.couldNotOpenBrowser', { message: error.message }) + '\n');
  }

  // 6. Display fallback method
  console.log(t('auth.manualAuthHint') + '\n');

  // Display QR code
  printQr(manualUrl);

  console.log('\n' + t('auth.visitUrl', { url: manualUrl }) + '\n');
  console.log(t('auth.verificationCode', { code: verificationCode(keyPair.publicKey) }) + '\n');
  console.log(t('auth.waiting') + '\n');

  // 7. Wait for authentication from either source (browser or manual)
  const abortController = new AbortController();
  _authAbortController = abortController;
  _authCallbackServer = callbackServer;

  const result = await new Promise<FirebaseCredentials>((resolve, reject) => {
    const timeout = setTimeout(() => {
      abortController.abort();
      callbackServer.close();
      reject(new Error('Authentication timeout after 10 minutes'));
    }, AUTH_TIMEOUT);

    // Start polling server API (manual flow)
    const serverPolling = pollServerForToken(proxyServerUrl, code, keyPair.openRefreshToken, abortController.signal).then(token => {
      if (token) {
        abortController.abort();
        callbackServer.close();
        return token;
      }
      return null;
    });

    // Handle localhost callback (browser flow)
    callbackServer.on('request', async (req, res) => {
      // Add CORS headers for POST requests from browser
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

      // Handle preflight
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      // Only handle callback path
      if (!req.url || !req.url.startsWith('/callback')) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      // Parse request parameters
      let receivedState: string | null = null;
      let token: string | null = null;
      let refreshToken: string | null = null;
      let error: string | null = null;

      try {
        if (req.method === 'POST') {
          const body = await parsePostBody(req);
          receivedState = body.state || null;
          token = body.token || null;
          refreshToken = body.refreshToken || null;
          error = body.error || null;
        } else {
          const url = new URL(req.url, `http://localhost:${port}`);
          receivedState = url.searchParams.get('state');
          token = url.searchParams.get('token');
          refreshToken = url.searchParams.get('refreshToken');
          error = url.searchParams.get('error');
        }
      } catch (parseError: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Failed to parse request' }));
        reject(new Error(`Failed to parse request: ${parseError.message}`));
        return;
      }

      // Verify state (CSRF protection)
      if (receivedState !== state) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Invalid state parameter' }));
        reject(new Error('Invalid state parameter'));
        return;
      }

      // Check for error
      if (error) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error }));
        reject(new Error(error));
        return;
      }

      // Check for token
      if (!token) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'No token received' }));
        reject(new Error('No token received'));
        return;
      }

      // Check for refresh token BEFORE decoding
      if (!refreshToken) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'No refresh token received' }));
        reject(new Error('No refresh token received'));
        return;
      }

      // Decode and validate token
      let decoded: any;
      try {
        decoded = jwt.decode(token);

        if (!decoded || typeof decoded === 'string') {
          throw new Error('Invalid token format');
        }

        if (!decoded.sub && !decoded.uid) {
          throw new Error('Token missing user ID');
        }

        if (!decoded.exp) {
          throw new Error('Token missing expiry');
        }
      } catch (decodeError: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: `Invalid token: ${decodeError.message}` }));
        reject(new Error(`Invalid token: ${decodeError.message}`));
        return;
      }

      // All validations passed - send success response
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));

      // Clean up and resolve
      clearTimeout(timeout);
      abortController.abort(); // Stop server polling

      const credentials: FirebaseCredentials = {
        firebaseToken: token,
        firebaseTokenExpiry: decoded.exp * 1000,
        refreshToken,
        userId: decoded.sub || decoded.uid
      };

      resolve(credentials);
    });

    callbackServer.on('error', (error) => {
      clearTimeout(timeout);
      abortController.abort();
      reject(error);
    });

    // Handle server polling result (manual flow)
    serverPolling.then(result => {
      if (!result) return; // Aborted or timed out

      try {
        const { token, refreshToken } = result;

        // Decode token to get userId and expiry
        const decoded: any = jwt.decode(token);

        if (!decoded || typeof decoded === 'string') {
          throw new Error('Invalid token format');
        }

        if (!decoded.sub && !decoded.uid) {
          throw new Error('Token missing user ID');
        }

        if (!decoded.exp) {
          throw new Error('Token missing expiry');
        }

        clearTimeout(timeout);

        const credentials: FirebaseCredentials = {
          firebaseToken: token,
          firebaseTokenExpiry: decoded.exp * 1000,
          refreshToken,
          userId: decoded.sub || decoded.uid
        };

        resolve(credentials);
      } catch (error: any) {
        reject(new Error(`Invalid token from server: ${error.message}`));
      }
    }).catch(error => {
      clearTimeout(timeout);
      abortController.abort();
      callbackServer.close();
      reject(error);
    });
  });

  // 8. Close server and clear module-level references
  callbackServer.close();
  _authAbortController = null;
  _authCallbackServer = null;

  // 9. Save credentials
  saveCredentials(result);

  logAuth('firebase_auth_success', {
    userId: result.userId,
    method: 'firebase'
  });

  console.log('✅ ' + t('auth.success'));
  console.log('   ' + t('auth.userId', { userId: result.userId }) + '\n');

  return result;
}

// Firebase API key for token refresh
const FIREBASE_API_KEY = 'AIzaSyCFgtHhWiM-EdFBdiDw9ISHfcGOqbV3OCU';

// Token refresh response. Fields are optional because each one is checked or defaulted below.
interface FirebaseRefreshResponse {
  id_token?: string;
  refresh_token?: string;
  expires_in?: string; // seconds, as a string
  token_type?: string;
  user_id?: string;
}

// Error body from the token refresh endpoint, e.g. { error: { message: 'TOKEN_EXPIRED' } }
interface FirebaseErrorResponse {
  error?: { message?: string };
}

/**
 * Refresh Firebase ID token using refresh token
 *
 * Firebase Token Refresh Protocol:
 * - Endpoint: https://securetoken.googleapis.com/v1/token?key={API_KEY}
 * - Method: POST with application/x-www-form-urlencoded
 * - Body: grant_type=refresh_token&refresh_token={REFRESH_TOKEN}
 * - Response: { id_token, refresh_token, expires_in, token_type, user_id }
 * - ID tokens expire after 1 hour (3600 seconds)
 * - Refresh tokens are long-lived but can be revoked
 *
 * @see https://firebase.google.com/docs/reference/rest/auth#section-refresh-token
 */
export async function refreshFirebaseToken(
  storedCredentials: StoredCredentials,
  onInteractiveAuth?: () => void,
  // false where nobody is watching for a sign-in prompt (the dashboard): fail instead
  { interactive = true }: { interactive?: boolean } = {}
): Promise<FirebaseCredentials> {
  if (!storedCredentials.refreshToken) {
    console.log('⚠️  ' + t('auth.noRefreshToken'));
    if (!interactive) throw new Error(t('auth.noRefreshToken'));
    return authenticateWithFirebase(onInteractiveAuth);
  }

  try {
    const response = await fetch(
      `https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(storedCredentials.refreshToken)}`
      }
    );

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({})) as FirebaseErrorResponse;
      const errorMessage = errorData.error?.message || `HTTP ${response.status}`;

      // Handle specific Firebase errors
      if (errorMessage === 'TOKEN_EXPIRED' || errorMessage === 'INVALID_REFRESH_TOKEN') {
        logAuth('token_refresh_failed', {
          userId: storedCredentials.userId,
          reason: errorMessage
        }, 'warn');
        console.log('⚠️  ' + t('auth.refreshTokenExpired'));
        if (!interactive) throw new Error(t('auth.refreshTokenExpired'));
        return authenticateWithFirebase(onInteractiveAuth);
      }

      throw new Error(`Token refresh failed: ${errorMessage}`);
    }

    const data = await response.json() as FirebaseRefreshResponse;

    // Firebase returns: id_token, refresh_token, expires_in, token_type, user_id
    const newToken = data.id_token;
    const newRefreshToken = data.refresh_token;
    const parsedExpiresIn = parseInt(data.expires_in ?? '', 10);
    const expiresIn = isNaN(parsedExpiresIn) ? 3600 : parsedExpiresIn; // Default 1 hour
    const userId = data.user_id;

    if (!newToken) {
      throw new Error('No ID token in refresh response');
    }

    // Build full credentials with fresh ID token
    const fullCredentials: FirebaseCredentials = {
      firebaseToken: newToken,
      firebaseTokenExpiry: Date.now() + (expiresIn * 1000),
      refreshToken: newRefreshToken || storedCredentials.refreshToken,
      userId: userId || storedCredentials.userId
    };

    // Save only refreshToken + userId to disk (not the ephemeral ID token)
    saveCredentials({
      refreshToken: fullCredentials.refreshToken,
      userId: fullCredentials.userId,
      proxyServerUrl: storedCredentials.proxyServerUrl
    });

    return fullCredentials;
  } catch (error: any) {
    logAuth('token_refresh_error', {
      userId: storedCredentials.userId,
      error: error.message
    }, 'error');
    console.error(t('auth.tokenRefreshError', { message: error.message }));
    if (!interactive) throw error;
    console.log('⚠️  ' + t('auth.tokenRefreshFailed'));
    return authenticateWithFirebase(onInteractiveAuth);
  }
}

/**
 * Get a valid Firebase ID token by refreshing from stored credentials
 * Always generates a fresh ID token using the refresh token
 */
export async function getValidFirebaseToken(storedCredentials: StoredCredentials, onInteractiveAuth?: () => void): Promise<FirebaseCredentials> {
  console.log('🔄 ' + t('auth.generatingToken'));
  return refreshFirebaseToken(storedCredentials, onInteractiveAuth);
}
