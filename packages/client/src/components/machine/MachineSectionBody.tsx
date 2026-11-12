import type { Vendor } from "@cadre/protocol";
import { usePlatform } from "../../platform/context.js";
import { NodeRuntimeSettings } from "../settings/NodeRuntimeSettings.js";
import { EngineSettings } from "../settings/EngineSettings.js";
import { ComputerUseSection } from "./ComputerUseSection.js";
import { GeneralSection } from "./GeneralSection.js";
import { LocalFoldersSection } from "./LocalFoldersSection.js";
import { PermissionsSection } from "./PermissionsSection.js";
import { PromptEnhancementSection } from "./PromptEnhancementSection.js";
import { ProvidersSection } from "./ProvidersSection.js";
import type { MachineSettingsSection } from "./sections.js";
import { ViewSection } from "./ViewSection.js";
import { SandboxSection } from "./SandboxSection.js";
import { QuickSetupButton } from "../settings/QuickSetupButton.js";

/**
 * One machine settings section's content, for whichever rail is standing on it.
 *
 * The content half of `MachineSettingsPage`, kept apart from its rail (design 2026-09-07 §D1) so the
 * section rules below live in one place. App settings used to draw these for the local box too; that
 * is the Machine settings dialog's alone now (owner, 2026-10-20).
 *
 * - **General is always cheap to mount.** Both its halves read state this window already holds --
 *   the roster, the project list -- and the default-name field's one read is a sub-kilobyte answer
 *   from the machine.
 * - **Providers and Permissions mount only while current.** Each fires a read on mount (the machine's
 *   providers file, the relay's access list), and rendering them unconditionally would send that to
 *   every machine whose settings anybody ever opened.
 * - **Providers is one element for all three agents.** Only `vendor` changes as the rail moves inside
 *   the group, so React reconciles rather than remounts and the read happens once for the whole
 *   group. The host keys on the machine alone for the same reason.
 * - **Node.js is `standalone`**: it is the whole page here, so it must say something when there is no
 *   runtime to configure rather than open onto a header and nothing else.
 */
export function MachineSectionBody({
  machineId,
  machineName,
  section,
  vendor,
  routeNonce,
  fetchImpl,
}: {
  machineId: string;
  machineName: string;
  section: MachineSettingsSection;
  /** An optional legacy deep link into one provider; the normal Providers route shows the list. */
  vendor?: Vendor;
  /** Reopen requests reset the nested provider destination to the list. */
  routeNonce?: number;
  /** A test seam, forwarded to the one section that talks to the relay over REST. */
  fetchImpl?: typeof fetch;
}) {
  const platform = usePlatform();
  return (
    <>
      {section === "daemon" ? <>
        <EngineSettings />
        {platform.hasLocalDaemon ? <div className="mt-6 border-t pt-4"><QuickSetupButton /></div> : null}
      </> : null}
      {section === "general" ? (
        <div className="flex flex-col gap-6">
          <GeneralSection machineId={machineId} machineName={machineName} />
          {/*
            The folders, under the name: two components on one page rather than one component,
            because the rename logic and the registration pipeline are each long enough to want
            their own file, and the page is the thing that decided they belong on one screen.
          */}
          <LocalFoldersSection machineId={machineId} machineName={machineName} />
        </div>
      ) : null}
      {section === "view" ? <ViewSection machineId={machineId} machineName={machineName} /> : null}
      {section === "providers" ? (
        <ProvidersSection machineId={machineId} machineName={machineName} routeNonce={routeNonce} {...(vendor ? { vendor } : {})} />
      ) : null}
      {section === "promptEnhancement" ? (
        <PromptEnhancementSection machineId={machineId} machineName={machineName} />
      ) : null}
      {section === "computerUse" ? <ComputerUseSection machineId={machineId} machineName={machineName} /> : null}
      {section === "node" ? <NodeRuntimeSettings machineId={machineId} standalone /> : null}
      {section === "sandbox" ? <SandboxSection /> : null}
      {section === "permissions" ? (
        <PermissionsSection machineId={machineId} machineName={machineName} fetchImpl={fetchImpl} />
      ) : null}
    </>
  );
}
