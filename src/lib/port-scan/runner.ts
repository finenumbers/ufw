import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

const MAX_STDOUT_BYTES = 5_000_000;
const MAX_STDERR_BYTES = 1_000_000;

export type CommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
};

export async function runCommand(
  command: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CommandResult> {
  if (signal?.aborted) {
    return {
      stdout: "",
      stderr: typeof signal.reason === "string" ? signal.reason : "Command aborted",
      exitCode: 1,
      timedOut: false,
      aborted: true,
      truncated: false,
    };
  }

  return new Promise((resolve) => {
    const child = spawn(/*turbopackIgnore: true*/ command, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let truncated = false;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onAbort = () => {
      aborted = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // already dead
      }
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // already dead
      }
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_STDOUT_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_STDOUT_BYTES - stdoutBytes;
      if (chunk.length > remaining) {
        stdout += outDecoder.write(chunk.subarray(0, remaining));
        stdoutBytes = MAX_STDOUT_BYTES;
        truncated = true;
        return;
      }
      stdout += outDecoder.write(chunk);
      stdoutBytes += chunk.length;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      if (chunk.length > remaining) {
        stderr += errDecoder.write(chunk.subarray(0, remaining));
        stderrBytes = MAX_STDERR_BYTES;
        truncated = true;
        return;
      }
      stderr += errDecoder.write(chunk);
      stderrBytes += chunk.length;
    });

    child.on("close", (code) => {
      stdout += outDecoder.end();
      stderr += errDecoder.end();
      finish({
        stdout,
        stderr,
        exitCode: code ?? 1,
        timedOut,
        aborted,
        truncated,
      });
    });

    child.on("error", (error) => {
      stdout += outDecoder.end();
      stderr += errDecoder.end();
      finish({
        stdout,
        stderr: `${stderr}\n${error.message}`.trim(),
        exitCode: 1,
        timedOut,
        aborted,
        truncated,
      });
    });
  });
}
