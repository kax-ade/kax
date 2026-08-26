"""Apply each mutation in turn to a source file, run a vitest filter, report killed/survived."""

import io
import shutil
import subprocess
import sys

PATH = "packages/client/src/components/machine/ProvidersSection.tsx"

MUTATIONS = [
    # 0: the discovered ids are never stored -- the button reports and does nothing.
    (
        """        send({
          profiles: profiles.map((other) =>
            other.id === profile.id ? { ...other, models: [...found.modelIds] } : other,
          ),
        });""",
        "",
    ),
    # 1: the write goes out on the *failure* path too -- "do not half-populate", broken.
    (
        """        setReport({
          profileId: profile.id,
          failed: true,""",
        """        send({ profiles: profiles.map((o) => (o.id === profile.id ? { ...o, models: [] } : o)) });
        setReport({
          profileId: profile.id,
          failed: true,""",
    ),
    # 2: the discovered list is merged into the typed one rather than replacing it.
    (
        "other.id === profile.id ? { ...other, models: [...found.modelIds] } : other,",
        "other.id === profile.id ? { ...other, models: [...other.models, ...found.modelIds] } : other,",
    ),
    # 3: the truncation notice is dropped, so a short list looks complete.
    (
        "            found.reported > found.modelIds.length",
        "            false",
    ),
    # 4: the endpoint is asked on mount rather than on a press.
    (
        "  const addProfile = () => {",
        """  useEffect(() => {
    const first = profiles[0];
    if (first !== undefined) askEndpoint(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const addProfile = () => {""",
    ),
    # 5: a profile with no base URL is asked anyway.
    (
        "disabled={readOnly || asking !== undefined || profile.baseUrl === undefined}",
        "disabled={readOnly || asking !== undefined}",
    ),
    # 6: the disclaimer paragraph is dropped.
    (
        '{t("machine.providers.auth.discoverLead", { machine: machineName })}',
        "{null}",
    ),
    # 7: a read-only viewer may press it.
    (
        "    if (readOnly) return;\n    onNotice(undefined);\n    setReport(undefined);",
        "    onNotice(undefined);\n    setReport(undefined);",
    ),
    # 8: the whole page latches busy while an endpoint is asked.
    (
        "disabled={busy || readOnly}\n                  aria-label={t(\"machine.providers.auth.removeAria\"",
        "disabled={busy || readOnly || asking !== undefined}\n                  aria-label={t(\"machine.providers.auth.removeAria\"",
    ),
]


def run():
    out = subprocess.run(
        ["pnpm", "--filter", "@cadre/client", "exec", "vitest", "run",
         "src/components/machine/providerDiscovery.test.tsx"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=True,
    )
    return (out.stdout or "") + (out.stderr or "")


def strip_ansi(text: str) -> str:
    import re

    return re.sub(r"\x1b\[[0-9;]*m", "", text)


def main() -> int:
    shutil.copyfile(PATH, PATH + ".orig")
    original = io.open(PATH, encoding="utf-8").read()
    try:
        for i, (old, new) in enumerate(MUTATIONS):
            if original.count(old) != 1:
                print(f"M{i}: PATTERN MISS ({original.count(old)} occurrences)", flush=True)
                continue
            io.open(PATH, "w", encoding="utf-8", newline="\n").write(original.replace(old, new))
            text = strip_ansi(run())
            if "Test Files  1 passed" in text:
                print(f"M{i}: *** SURVIVED ***", flush=True)
            else:
                failed = sorted(
                    {
                        line.split(" > ")[-1].strip()
                        for line in text.splitlines()
                        if "providerDiscovery.test.tsx" in line and " > " in line
                    }
                )
                print(f"M{i}: killed by {failed if failed else '(build/collect error)'}", flush=True)
    finally:
        shutil.copyfile(PATH + ".orig", PATH)
        print("restored")
    return 0


sys.exit(main())
