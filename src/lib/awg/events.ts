import type { AwgPublicStatus } from "@/server/services/awg.service";

export const AWG_STATUS_EVENT = "ufw:awg-status";
export const AWG_CHANGED_EVENT = "ufw:awg-changed";

export function dispatchAwgStatus(status: AwgPublicStatus): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<AwgPublicStatus>(AWG_STATUS_EVENT, { detail: status }));
}

export function notifyAwgChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(AWG_CHANGED_EVENT));
}
