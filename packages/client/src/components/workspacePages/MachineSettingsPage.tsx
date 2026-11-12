import { useState } from "react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { MachineSectionBody } from "../machine/MachineSectionBody.js";
import { MACHINE_SECTIONS, type MachineSettingsSection } from "../machine/sections.js";
import type { MachineSettingsRoute } from "./route.js";
import { NAV_ROW, navRowState } from "../ui/nav.js";
import { SettingsSectionPicker } from "../settings/SettingsSectionPicker.js";
import { useRemoteFeatures } from "../use-remote-features.js";
import { useLocalMachineId } from "../../store/localMachine.js";

/** Per-machine settings, with Providers as one destination containing its own provider list. */
export function MachineSettingsPage({
  route,
  fetchImpl,
}: {
  route: MachineSettingsRoute;
  fetchImpl?: typeof fetch;
}) {
  const t = useT();
  const remote = useRemoteFeatures();
  const localMachineId = useLocalMachineId();
  const { machineId, machineName } = route;
  const [section, setSection] = useState<MachineSettingsSection>(route.section);
  const [providerVendor, setProviderVendor] = useState(route.section === "providers" ? route.vendor : undefined);
  const [seen, setSeen] = useState(route.nonce);
  if (seen !== route.nonce) {
    setSeen(route.nonce);
    setSection(route.section);
    setProviderVendor(route.section === "providers" ? route.vendor : undefined);
  }

  const sections = MACHINE_SECTIONS.filter((section) =>
    (remote || section.owner !== "relay") && (!section.localOnly || machineId === localMachineId || machineId === "local" || localMachineId === "local"),
  );
  const current = sections.find((s) => s.id === section) ?? sections[0];
  const providers = current.id === "providers";
  const choices = sections.map((s) => ({
    value: s.id,
    label: t(s.labelKey),
    onSelect: () => setSection(s.id),
  }));

  return (
    <div className="settings-frame flex h-full w-full min-w-0">
      <nav
        aria-label={t("machine.settings.navAria")}
        className="settings-rail scrollbar-monaco w-44 shrink-0 overflow-y-auto bg-accent p-2"
      >
        {sections.map((s) => (
          <button
            key={s.id}
            type="button"
            aria-current={s.id === current.id ? "page" : undefined}
            className={cn(NAV_ROW, "px-2", navRowState(s.id === current.id))}
            onClick={() => {
              setSection(s.id);
              if (s.id !== "providers") setProviderVendor(undefined);
            }}
          >
            {t(s.labelKey)}
          </button>
        ))}
      </nav>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 px-4 py-2">
          <span className="settings-breadcrumb min-w-0 truncate text-sm font-medium">
            {t(current.labelKey)}
          </span>
          <SettingsSectionPicker
            value={current.id}
            label={t("machine.settings.navAria")}
            choices={choices}
          />
        </div>
        <div className="settings-content scrollbar-monaco min-h-0 flex-1 overflow-y-auto p-4">
          <MachineSectionBody
            machineId={machineId}
            machineName={machineName}
            section={current.id}
            vendor={providers ? providerVendor : undefined}
            routeNonce={route.nonce}
            fetchImpl={fetchImpl}
          />
        </div>
      </div>
    </div>
  );
}
