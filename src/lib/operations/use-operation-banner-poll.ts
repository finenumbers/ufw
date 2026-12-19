import { useCallback, useEffect, useRef } from "react";

import { isOperationDismissed, notifyOperationEnded, OPERATION_STARTED_EVENT } from "@/lib/operations/events";
import {
  isTerminalBannerStatus,
  OPERATION_START_GRACE_POLL_MS,
  shouldContinueBannerPoll,
  shouldContinueGracePoll,
  shouldNotifyGracePeriodExpired,
  shouldNotifyOperationEnded,
} from "@/lib/operations/operation-banner-poll";
import { activeOperationPollDelayMs } from "@/lib/operations/poll-interval";
import {
  parseOperationMetadata,
  type ActiveOperation,
} from "@/types/operation";

type UseOperationBannerPollOptions = {
  serverId?: string;
  onOperation: (operation: ActiveOperation | null) => void;
};

export function useOperationBannerPoll({ serverId, onOperation }: UseOperationBannerPollOptions) {
  const onOperationRef = useRef(onOperation);
  const previousStatusRef = useRef<string | undefined>(undefined);
  const lastOperationIdRef = useRef<string | null>(null);
  const lastNotifiedEndedIdRef = useRef<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const unauthorizedRef = useRef(false);

  useEffect(() => {
    onOperationRef.current = onOperation;
  }, [onOperation]);

  const load = useCallback(async () => {
    if (!serverId || unauthorizedRef.current) {
      previousStatusRef.current = undefined;
      onOperationRef.current(null);
      return null;
    }

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const response = await fetch(`/api/operations/active?serverId=${encodeURIComponent(serverId)}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (response.status === 401) {
        unauthorizedRef.current = true;
        return null;
      }
      if (!response.ok) {
        const previousStatus = previousStatusRef.current;
        previousStatusRef.current = undefined;
        onOperationRef.current(null);
        if (shouldNotifyOperationEnded(previousStatus, null, lastNotifiedEndedIdRef.current)) {
          notifyOperationEnded(serverId);
        }
        return null;
      }

      const data = (await response.json()) as ActiveOperation | null;
      if (!data || isOperationDismissed(data.id)) {
        const previousStatus = previousStatusRef.current;
        previousStatusRef.current = undefined;
        onOperationRef.current(null);
        if (shouldNotifyOperationEnded(previousStatus, null, lastNotifiedEndedIdRef.current)) {
          notifyOperationEnded(serverId);
        }
        return null;
      }

      const parsed: ActiveOperation = {
        ...data,
        metadata: parseOperationMetadata(data.metadata),
      };

      const previousStatus = previousStatusRef.current;
      previousStatusRef.current = parsed.status;
      lastOperationIdRef.current = parsed.id;
      onOperationRef.current(parsed);

      if (shouldNotifyOperationEnded(previousStatus, parsed, lastNotifiedEndedIdRef.current)) {
        lastNotifiedEndedIdRef.current = parsed.id;
        notifyOperationEnded(serverId, parsed.type);
      }

      return parsed;
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return null;
      }
      return null;
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    }
  }, [serverId]);

  useEffect(() => {
    if (!serverId) {
      return;
    }

    unauthorizedRef.current = false;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pollAttempt = 0;
    let graceStartedAt: number | null = null;
    let sawActiveDuringGrace = false;
    let preStartOperationId: string | null = null;

    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const scheduleActivePoll = (delayMs: number) => {
      clearTimer();
      timer = setTimeout(async () => {
        if (!active || unauthorizedRef.current) {
          return;
        }
        const current = await load();
        if (!active || unauthorizedRef.current) {
          return;
        }
        if (!shouldContinueBannerPoll(current)) {
          clearTimer();
          return;
        }
        pollAttempt += 1;
        scheduleActivePoll(activeOperationPollDelayMs(pollAttempt));
      }, delayMs);
    };

    const runGracePoll = async () => {
      if (!active || graceStartedAt === null || unauthorizedRef.current) {
        return;
      }

      const current = await load();
      if (!active || unauthorizedRef.current) {
        return;
      }

      if (shouldContinueBannerPoll(current)) {
        sawActiveDuringGrace = true;
        graceStartedAt = null;
        preStartOperationId = null;
        pollAttempt = 0;
        scheduleActivePoll(activeOperationPollDelayMs(0));
        return;
      }

      if (
        current &&
        isTerminalBannerStatus(current.status) &&
        current.id !== preStartOperationId
      ) {
        graceStartedAt = null;
        preStartOperationId = null;
        return;
      }

      if (shouldContinueGracePoll(graceStartedAt, current, Date.now(), preStartOperationId)) {
        clearTimer();
        timer = setTimeout(() => {
          void runGracePoll();
        }, OPERATION_START_GRACE_POLL_MS);
        return;
      }

      const graceStart = graceStartedAt;
      graceStartedAt = null;
      preStartOperationId = null;
      if (shouldNotifyGracePeriodExpired(graceStart, current, sawActiveDuringGrace)) {
        notifyOperationEnded(serverId);
      }
    };

    const startGracePolling = () => {
      graceStartedAt = Date.now();
      sawActiveDuringGrace = false;
      preStartOperationId = lastOperationIdRef.current;
      pollAttempt = 0;
      clearTimer();
      void runGracePoll();
    };

    void load().then((current) => {
      if (!active || unauthorizedRef.current) {
        return;
      }
      if (!shouldContinueBannerPoll(current)) {
        return;
      }
      scheduleActivePoll(activeOperationPollDelayMs(0));
    });

    const onStarted = (event: Event) => {
      const detail = (event as CustomEvent<{ serverId?: string }>).detail;
      if (detail?.serverId && detail.serverId !== serverId) {
        return;
      }
      startGracePolling();
    };

    window.addEventListener(OPERATION_STARTED_EVENT, onStarted);

    return () => {
      active = false;
      clearTimer();
      abortControllerRef.current?.abort();
      window.removeEventListener(OPERATION_STARTED_EVENT, onStarted);
    };
  }, [serverId, load]);
}
