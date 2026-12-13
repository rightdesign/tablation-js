import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** `execFile` has no async `input` option (only `execFileSync` does) — write to stdin by hand. */
function execFileWithInput(
  file: string,
  args: string[],
  input: string,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, (err, stdout, stderr) => {
      if (err) {
        reject(Object.assign(err as Error, { stderr }));
      } else {
        resolve({ stdout, stderr });
      }
    });
    // A command that exits without reading its input (a missing keyring, a
    // refused write) closes the pipe, and the write then fails with EPIPE.
    // With no listener that is an uncaught 'error' event that kills the whole
    // process; the command's own exit code, reported above, is the real result.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

const KEYCHAIN_SERVICE = 'com.tablation.cli';

/** Message shared by every platform's headless/unavailable-backend fallback. */
const FALLBACK_HINT = 'Set TABLATION_API_KEY instead of running `login`.';

export interface StoredSession {
  apiKey: string;
  workspaceId: string;
  identityId: string;
  createdAt: string;
}

export interface SessionStore {
  get(host: string, workspaceSlug: string): Promise<StoredSession | undefined>;
  set(
    host: string,
    workspaceSlug: string,
    session: StoredSession,
  ): Promise<void>;
  clear(host: string, workspaceSlug: string): Promise<void>;
}

/** `<host>/<workspaceSlug>`, not a fixed domain, so a local dev instance and beta coexist as separate entries. */
function account(host: string, workspaceSlug: string): string {
  return `${host}/${workspaceSlug}`;
}

/** security exits 44 (SecKeychainSearchCopyNext) when the item isn't there. */
function isNotFoundError(err: unknown): boolean {
  return (
    typeof err === 'object' && err !== null && 'code' in err && err.code === 44
  );
}

/**
 * `security find-generic-password -w` prints a stored value as text only when
 * every byte is printable ASCII; with any multibyte UTF-8 sequence it prints
 * the whole value as one hex string instead. Decode that form so items written
 * by earlier releases (raw UTF-8) still read back without being re-stored.
 */
export function decodeSecurityOutput(stdout: string): string {
  const text = stdout.trim();
  if (text.length > 0 && text.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(text)) {
    return Buffer.from(text, 'hex').toString('utf8');
  }
  return text;
}

/**
 * JSON with every code point above 0x7F escaped as `\uXXXX`, so the keychain
 * value is pure ASCII (readable as text by `security -w`); `JSON.parse` reads
 * the escapes back as the original characters.
 */
export function stringifyAscii(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u0080-\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** `security -i` reads each command into a 4096-byte buffer; stay clear of it. */
const SECURITY_MAX_LINE_BYTES = 4000;

/**
 * One command line for `security -i`, which reads it from stdin so that a
 * secret argument is neither in the process list nor in the error Node builds
 * from the command line. Every argument is double-quoted and escaped.
 *
 * Two inputs are refused rather than sent: a line break would start a second
 * command, and an over-long line is not rejected by `security` but cut off,
 * storing a truncated value and running the remainder as another command.
 */
function securityCommandLine(args: string[]): string {
  if (args.some((arg) => /[\r\n\0]/.test(arg))) {
    throw new Error('A keychain value cannot contain a line break or NUL.');
  }
  const line = `${args.map((arg) => `"${arg.replace(/["\\]/g, '\\$&')}"`).join(' ')}\n`;
  if (Buffer.byteLength(line) > SECURITY_MAX_LINE_BYTES) {
    throw new Error(
      `The session is too long for the macOS keychain. ${FALLBACK_HINT}`,
    );
  }
  return line;
}

class DarwinKeychainSessionStore implements SessionStore {
  async get(
    host: string,
    workspaceSlug: string,
  ): Promise<StoredSession | undefined> {
    try {
      const { stdout } = await execFileAsync('security', [
        'find-generic-password',
        '-s',
        KEYCHAIN_SERVICE,
        '-a',
        account(host, workspaceSlug),
        '-w',
      ]);
      return JSON.parse(decodeSecurityOutput(stdout)) as StoredSession;
    } catch (err) {
      if (isNotFoundError(err)) return undefined;
      throw err;
    }
  }

  async set(
    host: string,
    workspaceSlug: string,
    session: StoredSession,
  ): Promise<void> {
    // -U makes a re-login idempotent (update in place) instead of erroring
    // on a duplicate account.
    await execFileWithInput(
      'security',
      ['-i'],
      securityCommandLine([
        'add-generic-password',
        '-U',
        '-s',
        KEYCHAIN_SERVICE,
        '-a',
        account(host, workspaceSlug),
        '-w',
        stringifyAscii(session),
      ]),
    );
  }

  async clear(host: string, workspaceSlug: string): Promise<void> {
    try {
      await execFileAsync('security', [
        'delete-generic-password',
        '-s',
        KEYCHAIN_SERVICE,
        '-a',
        account(host, workspaceSlug),
      ]);
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  }
}

/**
 * `secret-tool store`/`lookup`/`clear` (libsecret) exit non-zero both when
 * the item genuinely isn't there and when there's no Secret Service to ask
 * at all (no D-Bus session, no keyring daemon — normal on a headless
 * server). Only the second case should surface as an error; the first is
 * this store's ordinary "not logged in" result.
 */
function isHeadlessSecretServiceError(stderr: string): boolean {
  return /(cannot autolaunch|d-?bus|secret service|keyring)/i.test(stderr);
}

class LinuxSecretToolSessionStore implements SessionStore {
  async get(
    host: string,
    workspaceSlug: string,
  ): Promise<StoredSession | undefined> {
    try {
      const { stdout } = await execFileAsync('secret-tool', [
        'lookup',
        'service',
        KEYCHAIN_SERVICE,
        'account',
        account(host, workspaceSlug),
      ]);
      const value = stdout.trim();
      return value ? (JSON.parse(value) as StoredSession) : undefined;
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr ?? '';
      if (isHeadlessSecretServiceError(stderr)) {
        throw new Error(
          `No Secret Service is available (libsecret). ${FALLBACK_HINT}`,
        );
      }
      return undefined;
    }
  }

  async set(
    host: string,
    workspaceSlug: string,
    session: StoredSession,
  ): Promise<void> {
    try {
      await execFileWithInput(
        'secret-tool',
        [
          'store',
          '--label',
          `Tablation CLI (${account(host, workspaceSlug)})`,
          'service',
          KEYCHAIN_SERVICE,
          'account',
          account(host, workspaceSlug),
        ],
        JSON.stringify(session),
      );
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr ?? '';
      if (isHeadlessSecretServiceError(stderr)) {
        throw new Error(
          `No Secret Service is available (libsecret). ${FALLBACK_HINT}`,
        );
      }
      throw err;
    }
  }

  async clear(host: string, workspaceSlug: string): Promise<void> {
    try {
      await execFileAsync('secret-tool', [
        'clear',
        'service',
        KEYCHAIN_SERVICE,
        'account',
        account(host, workspaceSlug),
      ]);
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr ?? '';
      if (isHeadlessSecretServiceError(stderr)) {
        throw new Error(
          `No Secret Service is available (libsecret). ${FALLBACK_HINT}`,
        );
      }
      // secret-tool clear exits non-zero when there's nothing to clear too.
    }
  }
}

/**
 * Windows Credential Manager, through `powershell.exe` (present on every
 * Windows install) calling `CredRead`/`CredWrite`/`CredDelete` by inline
 * P/Invoke, so nothing links a native module, matching the macOS/Linux
 * backends.
 *
 * The request, including the session on a write, goes to the script as JSON on
 * stdin. It is never a command-line argument: that would put the API key in the
 * process list and in the error Node builds from the command line. (`cmdkey`
 * only takes a password as an argument.) Arguments after `-Command <script>`
 * would not reach the script anyway; PowerShell appends them to its text.
 *
 * A session is stored as numbered generic credentials `...#0`, `...#1`, and so
 * on, because one credential blob holds at most 2560 bytes and because earlier
 * releases wrote 100-character chunks, which still read back this way.
 */
const WINDOWS_CHUNK_SIZE = 1000;
const WINDOWS_MAX_CHUNKS = 64;

/**
 * `read` answers `NOTFOUND` or `OK:<base64 of the joined blobs>`. `replace`
 * writes the given chunks, then deletes any higher-numbered leftovers (all of
 * them when there are no chunks), and answers `OK:`. Failures answer
 * `ERROR:<reason>`; the reason is a Win32 code or a fixed word, never an
 * exception message, which could quote the request.
 */
const CRED_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class TablationCred {
  [DllImport("advapi32.dll", EntryPoint="CredReadW", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr credentialPtr);
  [DllImport("advapi32.dll", EntryPoint="CredWriteW", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredWrite(ref CREDENTIAL credential, int flags);
  [DllImport("advapi32.dll", EntryPoint="CredDeleteW", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredDelete(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr cred);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags;
    public int Type;
    public IntPtr TargetName;
    public IntPtr Comment;
    public long LastWritten;
    public int CredentialBlobSize;
    public IntPtr CredentialBlob;
    public int Persist;
    public int AttributeCount;
    public IntPtr Attributes;
    public IntPtr TargetAlias;
    public IntPtr UserName;
  }
}
"@
$marshal = [System.Runtime.InteropServices.Marshal]
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$generic = 1
$localMachine = 2
$notFound = 1168
$blobs = New-Object System.IO.MemoryStream
$found = $false
$chunks = @($request.chunks)
for ($i = 0; $i -lt $request.maxChunks; $i++) {
  $target = $request.prefix + $i
  if ($request.action -eq 'read') {
    $ptr = [IntPtr]::Zero
    if (-not [TablationCred]::CredRead($target, $generic, 0, [ref]$ptr)) {
      $code = $marshal::GetLastWin32Error()
      if ($code -eq $notFound) { break }
      Write-Output "ERROR:$code"; exit 0
    }
    $cred = $marshal::PtrToStructure($ptr, [type][TablationCred+CREDENTIAL])
    $bytes = New-Object byte[] $cred.CredentialBlobSize
    $marshal::Copy($cred.CredentialBlob, $bytes, 0, $cred.CredentialBlobSize)
    [TablationCred]::CredFree($ptr)
    $blobs.Write($bytes, 0, $bytes.Length)
    $found = $true
  } elseif ($i -lt $chunks.Count) {
    $cred = New-Object TablationCred+CREDENTIAL
    $cred.Type = $generic
    $cred.Persist = $localMachine
    $cred.TargetName = $marshal::StringToHGlobalUni($target)
    $cred.UserName = $marshal::StringToHGlobalUni($request.user)
    $cred.CredentialBlob = $marshal::StringToHGlobalUni($chunks[$i])
    $cred.CredentialBlobSize = 2 * $chunks[$i].Length
    if (-not [TablationCred]::CredWrite([ref]$cred, 0)) {
      Write-Output "ERROR:$($marshal::GetLastWin32Error())"; exit 0
    }
  } elseif (-not [TablationCred]::CredDelete($target, $generic, 0)) {
    $code = $marshal::GetLastWin32Error()
    if ($code -eq $notFound) { break }
    Write-Output "ERROR:$code"; exit 0
  }
}
if ($request.action -eq 'read' -and -not $found) { Write-Output "NOTFOUND"; exit 0 }
Write-Output ("OK:" + [System.Convert]::ToBase64String($blobs.ToArray()))
} catch {
  Write-Output "ERROR:script"
}
`;

/** Runs one request; `undefined` means "nothing stored". */
async function windowsCredential(
  host: string,
  workspaceSlug: string,
  request: { action: 'read' } | { action: 'replace'; chunks: string[] },
): Promise<Buffer | undefined> {
  const user = account(host, workspaceSlug);
  let stdout: string;
  try {
    ({ stdout } = await execFileWithInput(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', CRED_PS_SCRIPT],
      // ASCII, because Windows PowerShell reads stdin in the console code page.
      stringifyAscii({
        ...request,
        user,
        prefix: `${KEYCHAIN_SERVICE}:${user}#`,
        maxChunks: WINDOWS_MAX_CHUNKS,
      }),
    ));
  } catch (err) {
    throw new Error(
      `Windows Credential Manager is unavailable. ${FALLBACK_HINT}`,
      {
        cause: err,
      },
    );
  }
  const line = stdout.trim();
  if (line === 'NOTFOUND') return undefined;
  if (line.startsWith('ERROR:')) {
    throw new Error(
      `Windows Credential Manager returned an error (${line.slice(6)}). ${FALLBACK_HINT}`,
    );
  }
  if (!line.startsWith('OK:')) {
    throw new Error(`Unexpected Credential Manager response. ${FALLBACK_HINT}`);
  }
  return Buffer.from(line.slice(3), 'base64');
}

class WindowsCredentialManagerSessionStore implements SessionStore {
  async get(
    host: string,
    workspaceSlug: string,
  ): Promise<StoredSession | undefined> {
    const bytes = await windowsCredential(host, workspaceSlug, {
      action: 'read',
    });
    if (!bytes) return undefined;
    // Blobs are UTF-16LE. `cmdkey`, which earlier releases wrote with, has been
    // observed to pad a chunk with a NUL; JSON never contains a raw one.
    return JSON.parse(
      bytes.toString('utf16le').replace(/\0/g, ''),
    ) as StoredSession;
  }

  async set(
    host: string,
    workspaceSlug: string,
    session: StoredSession,
  ): Promise<void> {
    // ASCII, so a chunk boundary can never split a surrogate pair.
    const payload = stringifyAscii(session);
    const chunks: string[] = [];
    for (let i = 0; i < payload.length; i += WINDOWS_CHUNK_SIZE) {
      chunks.push(payload.slice(i, i + WINDOWS_CHUNK_SIZE));
    }
    await windowsCredential(host, workspaceSlug, { action: 'replace', chunks });
  }

  async clear(host: string, workspaceSlug: string): Promise<void> {
    await windowsCredential(host, workspaceSlug, {
      action: 'replace',
      chunks: [],
    });
  }
}

/**
 * Fail with a clear message naming the `TABLATION_API_KEY` fallback rather
 * than let a missing platform binary (or an unsupported OS) surface as a
 * raw shell error.
 */
export function getSessionStore(): SessionStore {
  if (process.platform === 'darwin') return new DarwinKeychainSessionStore();
  if (process.platform === 'linux') return new LinuxSecretToolSessionStore();
  if (process.platform === 'win32')
    return new WindowsCredentialManagerSessionStore();
  throw new Error(
    `No session store is implemented for this platform (${process.platform}) yet. ${FALLBACK_HINT}`,
  );
}

/** Host, not a fixed domain — a local dev instance and beta get separate keychain entries. */
export function hostFromUrl(baseUrl: string): string {
  return new URL(baseUrl).host;
}
