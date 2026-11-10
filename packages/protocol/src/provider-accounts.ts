import { z } from "./zod.js";
import { MachineId, RequestId, Vendor } from "./primitives.js";
import { ProviderQuota } from "./context-controls.js";

const AccountId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const Address = { machineId: MachineId, requestId: RequestId };

/** Private display metadata, returned only to the machine owner on the requesting connection. */
export const ProviderAccount = z.object({
  id: AccountId,
  vendor: Vendor,
  name: z.string().min(1).max(64),
  retired: z.boolean(),
  sealed: z.boolean(),
  loginPending: z.boolean(),
  lastQuota: ProviderQuota.optional(),
});
export type ProviderAccountMsg = z.infer<typeof ProviderAccount>;

export const ProviderAccountSelection = z.object({
  vendor: Vendor,
  /** Absent means the vendor's ambient CLI login. */
  accountId: AccountId.optional(),
});

export const MachineProviderAccountsReadCmd = z.object({
  type: z.literal("machine.providerAccounts.read"), ...Address,
});
export const MachineProviderAccountsCreateCmd = z.object({
  type: z.literal("machine.providerAccounts.create"), ...Address,
  vendor: Vendor, name: z.string().min(1).max(64),
});
export const MachineProviderAccountsSelectCmd = z.object({
  type: z.literal("machine.providerAccounts.select"), ...Address,
  vendor: Vendor, accountId: AccountId.optional(),
});
export const MachineProviderAccountsRetireCmd = z.object({
  type: z.literal("machine.providerAccounts.retire"), ...Address,
  vendor: Vendor, accountId: AccountId,
});
export const MachineProviderAccountsQuotaCmd = z.object({
  type: z.literal("machine.providerAccounts.quota"), ...Address,
  vendor: Vendor, accountId: AccountId,
});

/** Required correlation prevents this private snapshot being used as an ambient broadcast. */
export const MachineProviderAccountsResult = z.object({
  type: z.literal("machine.providerAccounts.result"), ...Address,
  revision: z.string().max(64),
  accounts: z.array(ProviderAccount).max(64),
  selected: z.array(ProviderAccountSelection).max(2),
});
export type MachineProviderAccountsResultMsg = z.infer<typeof MachineProviderAccountsResult>;
