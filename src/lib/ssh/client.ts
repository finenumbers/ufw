import { StringDecoder } from "node:string_decoder";

import { Client, type ConnectConfig } from "ssh2";

import { createChildLogger } from "@/lib/logger";
import { resolveSshConnectHost } from "@/lib/ssh/resolve-host";
import { createHostKeyVerifier } from "@/lib/ssh/host-key";

const log = createChildLogger("ssh-client");

const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const MAX_STREAM_BYTES = 1_048_576;
const SSH_KEEPALIVE_INTERVAL_MS = 15_000;
const SSH_KEEPALIVE_COUNT_MAX = 3;

export type SshConnectionConfig = {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  readyTimeout?: number;
  expectedHostKeyFingerprint?: string | null;
  execTimeoutMs?: number;
  /** Caller already chose the IPv4, including an address that direct SSH would reject. */
  pinnedHost?: boolean;
};

export type SshConnectResult = {
  hostKeyFingerprint: string | null;
};

export type ExecResult = {
  stdout: string;
  stderr: string;
  code: number;
  truncated?: boolean;
};

class BoundedStreamCollector {
  private readonly decoder = new StringDecoder("utf8");
  private text = "";
  private bytes = 0;
  private _truncated = false;

  constructor(private readonly label: "stdout" | "stderr") {}

  append(chunk: Buffer): void {
    if (this._truncated) {
      return;
    }

    const remaining = MAX_STREAM_BYTES - this.bytes;
    if (chunk.length <= remaining) {
      this.bytes += chunk.length;
      this.text += this.decoder.write(chunk);
      return;
    }

    if (remaining > 0) {
      this.bytes += remaining;
      this.text += this.decoder.write(chunk.subarray(0, remaining));
    }
    this._truncated = true;
    log.warn({ label: this.label, maxBytes: MAX_STREAM_BYTES }, "SSH stream output truncated");
  }

  finish(): { text: string; truncated: boolean } {
    this.text += this.decoder.end();
    return { text: this.text, truncated: this._truncated };
  }
}

function sanitizeCommandForLog(command: string): string {
  if (/sudo -S(?:\s+-p\s+'')?\s+bash -c/.test(command)) {
    return "sudo -S bash -c '[redacted]'";
  }

  return command.replace(
    /echo '[^']*' \| sudo -S(?:\s+-p\s+'')?\s+bash -c '/,
    "echo '[redacted]' | sudo -S bash -c '",
  );
}

export class SshClient {
  private client: Client;

  constructor() {
    this.client = new Client();
  }

  async connect(config: SshConnectionConfig): Promise<SshConnectResult> {
    const hostKey = createHostKeyVerifier(config.expectedHostKeyFingerprint);

    const connectConfig: ConnectConfig = {
      host: config.host,
      port: config.port,
      username: config.username,
      readyTimeout: config.readyTimeout ?? 15000,
      keepaliveInterval: SSH_KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX,
      hostHash: "sha256",
      hostVerifier: hostKey.verifier,
    };

    if (config.password) {
      connectConfig.password = config.password;
    }

    if (config.privateKey) {
      connectConfig.privateKey = config.privateKey;
      if (config.passphrase) {
        connectConfig.passphrase = config.passphrase;
      }
    }

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.client.off("ready", onReady);
        this.client.off("error", onError);
      };
      const onReady = () => {
        cleanup();
        log.debug({ host: config.host }, "SSH connection ready");
        resolve({ hostKeyFingerprint: hostKey.getCaptured() });
      };
      const onError = (err: Error) => {
        cleanup();
        log.error({ err, host: config.host }, "SSH connection error");
        reject(err);
      };

      this.client.once("ready", onReady).once("error", onError).connect(connectConfig);
    });
  }

  private runExec(
    command: string,
    execTimeoutMs: number,
    stdin?: string,
  ): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        clearTimeout(timeout);
        this.client.off("close", onClientClose);
        this.client.off("error", onClientError);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const succeed = (result: ExecResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const onClientError = (err: Error) => {
        fail(err);
      };

      const onClientClose = () => {
        fail(new Error("SSH connection closed unexpectedly during command execution"));
      };

      const timeout = setTimeout(() => {
        if (settled) return;
        this.client.destroy();
        fail(new Error(`SSH command timed out after ${execTimeoutMs}ms`));
      }, execTimeoutMs);

      this.client.on("error", onClientError);
      this.client.on("close", onClientClose);

      this.client.exec(command, (err, stream) => {
        if (settled) {
          stream?.close?.();
          return;
        }

        if (err) {
          fail(err);
          return;
        }

        const stdoutCollector = new BoundedStreamCollector("stdout");
        const stderrCollector = new BoundedStreamCollector("stderr");

        stream.on("error", (streamError: Error) => {
          fail(streamError);
        });

        stream
          .on("close", (code: number) => {
            const out = stdoutCollector.finish();
            const errOut = stderrCollector.finish();
            succeed({
              stdout: out.text,
              stderr: errOut.text,
              code: code ?? 0,
              truncated: out.truncated || errOut.truncated,
            });
          })
          .on("data", (data: Buffer) => {
            stdoutCollector.append(data);
          });

        stream.stderr.on("data", (data: Buffer) => {
          stderrCollector.append(data);
        });

        if (stdin !== undefined) {
          stream.end(stdin);
        }
      });
    });
  }

  async exec(command: string, execTimeoutMs = DEFAULT_EXEC_TIMEOUT_MS): Promise<ExecResult> {
    log.debug({ command: sanitizeCommandForLog(command) }, "SSH exec");
    return this.runExec(command, execTimeoutMs);
  }

  async execWithStdin(
    command: string,
    stdin: string,
    execTimeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
  ): Promise<ExecResult> {
    log.debug({ command: sanitizeCommandForLog(command) }, "SSH exec with stdin");
    return this.runExec(command, execTimeoutMs, stdin);
  }

  end(): void {
    this.client.end();
  }
}

export async function withSshConnection<T>(
  config: SshConnectionConfig,
  fn: (client: SshClient) => Promise<T>,
): Promise<{ result: T; hostKeyFingerprint: string | null }> {
  const connectHost = config.pinnedHost ? config.host : await resolveSshConnectHost(config.host);
  const client = new SshClient();
  try {
    const connectResult = await client.connect({ ...config, host: connectHost });
    const result = await fn(client);
    return {
      result,
      hostKeyFingerprint: connectResult.hostKeyFingerprint,
    };
  } finally {
    client.end();
  }
}
