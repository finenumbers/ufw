import { spawn } from "node:child_process";

export type CommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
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
    };
  }

  return new Promise((resolve) => {
    const child = spawn(/*turbopackIgnore: true*/ command, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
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
      stdout += chunk.toString();
      if (stdout.length > 5_000_000) {
        stdout = stdout.slice(0, 5_000_000);
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 1_000_000) {
        stderr = stderr.slice(0, 1_000_000);
      }
    });

    child.on("close", (code) => {
      finish({
        stdout,
        stderr,
        exitCode: code ?? 1,
        timedOut,
        aborted,
      });
    });

    child.on("error", (error) => {
      finish({
        stdout,
        stderr: `${stderr}\n${error.message}`.trim(),
        exitCode: 1,
        timedOut,
        aborted,
      });
    });
  });
}
