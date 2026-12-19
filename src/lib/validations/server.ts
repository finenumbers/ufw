import { z } from "zod";

import { validateAwgHost } from "@/lib/awg/policy";
import {
  DEFAULT_SSH_TARGET_POLICY,
  validateSshHost,
  type SshTargetPolicy,
} from "@/lib/validations/ssh-host";

export function createServerSchema(policy: SshTargetPolicy = DEFAULT_SSH_TARGET_POLICY) {
  return z
    .object({
      name: z.string().trim().min(1, "Name is required"),
      host: z.string().trim().min(1, "Host is required"),
      port: z.coerce.number().int().min(1).max(65535),
      identityId: z.string().min(1, "Identity is required"),
      useAwg: z.boolean(),
    })
    .superRefine((data, ctx) => {
      const hostError = data.useAwg ? validateAwgHost(data.host) : validateSshHost(data.host, policy);
      if (hostError) {
        ctx.addIssue({
          code: "custom",
          message: hostError,
          path: ["host"],
        });
      }
    });
}

export const serverSchema = createServerSchema();

export type ServerFormInput = z.input<typeof serverSchema>;
export type ServerInput = z.infer<typeof serverSchema>;
