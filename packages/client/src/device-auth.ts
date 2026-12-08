export interface DeviceAuthorizeResponse {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

export interface DeviceLoginResult {
  apiKey: {
    id: string;
    name: string;
    keyPrefix: string;
    /** Full secret key — only ever returned here, a one-time reveal. */
    key: string;
    createdAt: string;
  };
  workspace: { id: string; slug: string; name: string };
  identity: { id: string; name: string | null; email: string };
}

type DeviceTokenErrorCode =
  'authorization_pending' | 'slow_down' | 'expired_token' | 'access_denied';

const DEVICE_TOKEN_ERROR_CODES: readonly DeviceTokenErrorCode[] = [
  'authorization_pending',
  'slow_down',
  'expired_token',
  'access_denied',
];

export class DeviceLoginError extends Error {
  constructor(public readonly code: DeviceTokenErrorCode | 'timed_out') {
    super(
      code === 'expired_token'
        ? 'The login code expired before it was approved.'
        : code === 'access_denied'
          ? 'Login was denied.'
          : code === 'timed_out'
            ? 'Timed out waiting for approval.'
            : `Device login failed (${code}).`,
    );
    this.name = 'DeviceLoginError';
  }
}

async function postJson(
  url: string,
  body: unknown,
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  // Only parse what claims to be JSON: a wrong-host URL answers with the SPA's
  // HTML (e.g. a 405), and callers want `POST ... -> <status>`, not a parse error.
  const isJson = (res.headers.get('content-type') ?? '').includes(
    'application/json',
  );
  const json: unknown = text && isJson ? JSON.parse(text) : undefined;
  return { status: res.status, json };
}

/**
 * `<what> -> <status>`, plus the server's own reason when the JSON body carries
 * one (`message` string or string array, as Nest validation sends; or `error`).
 * A non-JSON body leaves `json` undefined, so the status-only text stays.
 */
function failure(what: string, status: number, json: unknown): Error {
  let detail: string | undefined;
  if (typeof json === 'object' && json !== null) {
    const { message, error } = json as { message?: unknown; error?: unknown };
    if (typeof message === 'string') detail = message;
    else if (
      Array.isArray(message) &&
      message.every((m) => typeof m === 'string')
    ) {
      detail = message.join('; ');
    } else if (typeof error === 'string') detail = error;
  }
  return new Error(`${what} -> ${status}${detail ? `: ${detail}` : ''}`);
}

/** `baseUrl` is the client's usual `.../api` base — these two routes are the only public (unauthenticated) ones on it. */
export async function authorizeDevice(
  baseUrl: string,
  deviceName?: string,
  workspaceSlug?: string,
): Promise<DeviceAuthorizeResponse> {
  // Older servers ignore the extra `workspaceSlug` key, so no version gate.
  const { status, json } = await postJson(`${baseUrl}/auth/device/authorize`, {
    deviceName,
    workspaceSlug,
  });
  if (status < 200 || status >= 300 || json === undefined) {
    throw failure('POST /auth/device/authorize', status, json);
  }
  return json as DeviceAuthorizeResponse;
}

type DeviceTokenPoll =
  | { ok: true; result: DeviceLoginResult }
  | { ok: false; error: DeviceTokenErrorCode };

async function pollDeviceToken(
  baseUrl: string,
  deviceCode: string,
): Promise<DeviceTokenPoll> {
  const { status, json } = await postJson(`${baseUrl}/auth/device/token`, {
    deviceCode,
  });
  if (status >= 200 && status < 300 && json !== undefined) {
    return { ok: true, result: json as DeviceLoginResult };
  }
  const error = (json as { error?: string } | undefined)?.error;
  if (
    status === 400 &&
    typeof error === 'string' &&
    (DEVICE_TOKEN_ERROR_CODES as string[]).includes(error)
  ) {
    return { ok: false, error: error as DeviceTokenErrorCode };
  }
  throw failure('POST /auth/device/token', status, json);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs the full device-code login flow: authorizes, hands the code/URL to
 * `onCode` to show the user, then polls until approved, denied, or the code
 * expires. `interval` grows by 5s (the server's own poll-bucket width) on
 * every `slow_down`, per RFC 8628 §3.5.
 */
export async function loginWithDeviceCode(
  baseUrl: string,
  opts: {
    deviceName?: string;
    /** Hint for the approval page to preselect this workspace. */
    workspaceSlug?: string;
    onCode?: (info: DeviceAuthorizeResponse) => void;
  } = {},
): Promise<DeviceLoginResult> {
  const authorize = await authorizeDevice(
    baseUrl,
    opts.deviceName,
    opts.workspaceSlug,
  );
  opts.onCode?.(authorize);

  let interval = authorize.interval;
  const deadline = Date.now() + authorize.expiresIn * 1000;
  for (;;) {
    await sleep(interval * 1000);
    if (Date.now() > deadline) throw new DeviceLoginError('timed_out');
    const poll = await pollDeviceToken(baseUrl, authorize.deviceCode);
    if (poll.ok) return poll.result;
    if (poll.error === 'authorization_pending') continue;
    if (poll.error === 'slow_down') {
      interval += 5;
      continue;
    }
    throw new DeviceLoginError(poll.error);
  }
}
