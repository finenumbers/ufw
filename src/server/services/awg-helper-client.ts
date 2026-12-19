import net from "node:net";
import { StringDecoder } from "node:string_decoder";

const SOCKET_PATH = process.env.AWG_HELPER_SOCKET ?? "/run/awg/helper.sock";
const MAX_RESPONSE_BYTES = 1_000_000;

export class AwgHelperError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AwgHelperError";
  }
}

export type AwgHelperStatus = {
  up: boolean;
  latestHandshake: number | null;
  rx: number;
  tx: number;
  error: string | null;
};

export type AwgHelperApply = {
  address: string;
  mtu: number;
  endpointHost: string;
  endpointPort: number;
  setconf: string;
};

export function awgHelperRequest<T>(
  payload: Record<string, unknown>,
  timeoutMs = 20_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(SOCKET_PATH);
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let receivedBytes = 0;
    let settled = false;

    const finishResolve = (value: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.end();
      resolve(value);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };

    const timer = setTimeout(() => {
      fail(new AwgHelperError("AmneziaWG helper timed out"));
    }, timeoutMs);

    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") {
        fail(new AwgHelperError("AmneziaWG is available in the app container"));
        return;
      }
      if (error.code === "EACCES") {
        fail(new AwgHelperError("AmneziaWG helper permission denied"));
        return;
      }
      fail(error);
    });

    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_RESPONSE_BYTES) {
        fail(new AwgHelperError("AmneziaWG helper response exceeded size limit"));
        return;
      }
      buffer += decoder.write(chunk);
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        return;
      }
      try {
        const message = JSON.parse(buffer.slice(0, newline)) as {
          ok: boolean;
          result?: T;
          error?: string;
        };
        if (!message.ok) {
          fail(new AwgHelperError(message.error || "AmneziaWG helper failed"));
          return;
        }
        finishResolve(message.result as T);
      } catch (error) {
        fail(error instanceof Error ? error : new AwgHelperError("AmneziaWG helper failed"));
      }
    });

    const handlePrematureClose = () => {
      if (settled) return;
      const tail = (buffer + decoder.end()).trim();
      if (tail) {
        try {
          const message = JSON.parse(tail) as {
            ok: boolean;
            result?: T;
            error?: string;
          };
          if (!message.ok) {
            fail(new AwgHelperError(message.error || "AmneziaWG helper failed"));
            return;
          }
          finishResolve(message.result as T);
          return;
        } catch {
          // fall through to premature close error
        }
      }
      fail(new AwgHelperError("AmneziaWG helper closed the connection unexpectedly"));
    };

    socket.on("end", handlePrematureClose);
    socket.on("close", handlePrematureClose);

    socket.write(`${JSON.stringify(payload)}\n`);
  });
}
