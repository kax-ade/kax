import { useCallback, useEffect, useRef, useState } from "react";
import type { MachineProviderAccountsResultMsg, Vendor } from "@cadre/protocol";
import { useController } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { SECTION_LABEL } from "../ui/typography.js";
import { ProviderAccountRequestError } from "../../store/providerAccountErrors.js";

/** Private coding-provider custody, deliberately separate from shared provider settings. */
export function ProviderAccounts({ machineId, machineName, vendor }: {
  machineId: string; machineName: string; vendor: Vendor;
}) {
  const controller = useController();
  const t = useT();
  const generation = useRef(0);
  const [view, setView] = useState<{ key: string; source: typeof controller; snapshot?: MachineProviderAccountsResultMsg; error?: unknown }>();
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [now, setNow] = useState(Date.now);
  const invalidate = useCallback(() => { generation.current++; }, []);
  const key = `${machineId}:${vendor}`;
  const current = view?.key === key && view.source === controller ? view : undefined;
  const run = useCallback(async (operation: () => Promise<MachineProviderAccountsResultMsg>) => {
    const issued = ++generation.current;
    setBusy(true);
    setView((old) => ({ key, source: controller, snapshot: old?.key === key && old.source === controller ? old.snapshot : undefined }));
    try {
      const snapshot = await operation();
      if (issued === generation.current && snapshot.machineId === machineId) setView({ key, source: controller, snapshot });
    } catch (error) {
      const forbidden = error instanceof ProviderAccountRequestError && error.code === "forbidden";
      if (issued === generation.current) setView((old) => ({ key, source: controller, snapshot: !forbidden && old?.key === key && old.source === controller ? old.snapshot : undefined, error }));
    } finally {
      if (issued === generation.current) setBusy(false);
    }
  }, [key, machineId, controller]);
  useEffect(() => {
    setName("");
    if (controller.readMachineProviderAccounts) void run(() => controller.readMachineProviderAccounts!(machineId));
    return invalidate;
  }, [controller, machineId, vendor, run, invalidate]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  if (!controller.readMachineProviderAccounts) return null;
  const snapshot = current?.snapshot;
  const selected = snapshot?.selected.find((selection) => selection.vendor === vendor)?.accountId;
  const accounts = snapshot?.accounts.filter((account) => account.vendor === vendor) ?? [];
  const prefix = "machine.providers.accounts.";
  const errorText = current?.error instanceof ProviderAccountRequestError
    ? t(current.error.code === "forbidden" ? `${prefix}ownerOnly` : current.error.code === "timeout" ? `${prefix}errorTimeout` : `${prefix}errorDisconnected`)
    : current?.error === undefined ? undefined : String(current.error instanceof Error ? current.error.message : current.error);
  return <section aria-label={t(`${prefix}title`)} className="flex min-w-0 flex-col gap-3 rounded-md border border-border p-3 [&_button]:h-auto [&_button]:min-h-7 [&_button]:max-w-full [&_button]:whitespace-normal [&_button]:py-1">
    <h3 className={SECTION_LABEL}>{t(`${prefix}title`)}</h3>
    <p className="text-xs text-muted-foreground">{t(`${prefix}hint`)}</p>
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(() => controller.readMachineProviderAccounts!(machineId))}>{t(`${prefix}refresh`)}</Button>
      {snapshot && <Button variant="outline" size="sm" disabled={busy || selected === undefined} onClick={() => void run(() => controller.selectMachineProviderAccount!(machineId, vendor))}>{t(`${prefix}ambient`)}</Button>}
      {snapshot && selected === undefined && <span className="text-xs text-muted-foreground">{t(`${prefix}ambientSelected`)}</span>}
    </div>
    {errorText && <p role="alert" className="text-xs text-destructive">{errorText}</p>}
    {!snapshot && <p className="text-xs text-muted-foreground">{t(`${prefix}ownerOnly`)}</p>}
    {accounts.map((account) => {
      const quota = account.lastQuota;
      const stale = quota !== undefined && now - Date.parse(quota.measuredAt) > 300_000;
      return <article key={account.id} className="flex flex-col gap-2 rounded-md border border-border p-3">
        <div className="flex flex-wrap items-center gap-2 text-xs"><strong>{account.name}</strong>
          {selected === account.id && <span>{t(`${prefix}selected`)}</span>}
          {account.retired && <span>{t(`${prefix}retired`)}</span>}
          {account.loginPending && <span>{t(`${prefix}interrupted`)}</span>}
          {account.sealed && <span>{t(`${prefix}sealed`)}</span>}
        </div>
        {!account.sealed && !account.retired && !account.loginPending && <><p className="text-xs text-muted-foreground">{t(`${prefix}login`, { machine: machineName })}</p><code className="break-all text-xs">cadre provider-accounts login {vendor} {account.id}</code></>}
        <div className="text-xs text-muted-foreground">
          {quota ? <><p>{t(`${prefix}measured`, { time: new Date(quota.measuredAt).toLocaleString() })}{stale ? ` · ${t(`${prefix}stale`)}` : ""}</p>
            {!quota.available && <p>{t(`${prefix}unavailable`)}</p>}
            {quota.windows.map((window) => <p key={window.id}>{window.label ?? window.id}: {window.usedPercent === undefined ? t(`${prefix}unknown`) : t(`${prefix}used`, { percent: window.usedPercent })}{window.resetsAt && ` · ${t(`${prefix}resets`, { time: new Date(window.resetsAt).toLocaleString() })}`}</p>)}
          </> : <p>{t(`${prefix}unmeasured`)}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={busy || account.retired || account.loginPending || selected === account.id} onClick={() => void run(() => controller.selectMachineProviderAccount!(machineId, vendor, account.id))}>{t(`${prefix}select`)}</Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(() => controller.refreshMachineProviderAccountQuota!(machineId, vendor, account.id))}>{t(`${prefix}quota`)}</Button>
          <Button variant="ghost" size="sm" disabled={busy || account.retired} onClick={() => void run(() => controller.retireMachineProviderAccount!(machineId, vendor, account.id))}>{t(`${prefix}retire`)}</Button>
        </div>
      </article>;
    })}
    {snapshot && <form className="flex flex-wrap gap-2" onSubmit={(event) => { event.preventDefault(); const value = name.trim(); if (value && !busy) void run(() => controller.createMachineProviderAccount!(machineId, vendor, value)); }}>
      <Input aria-label={t(`${prefix}name`)} placeholder={t(`${prefix}name`)} maxLength={64} value={name} disabled={busy} onChange={(event) => setName(event.target.value)} />
      <Button type="submit" variant="outline" size="sm" disabled={busy || !name.trim()}>{t(`${prefix}create`)}</Button>
    </form>}
    <p className="text-xs text-muted-foreground">{t(`${prefix}retireHint`)}</p>
  </section>;
}
