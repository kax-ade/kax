import { Scroll, Text, View, localeSettings } from "nsh";
import { resolveLocale } from "../../../../packages/client/src/i18n/locale";
import { workspace as en } from "../../../../packages/client/src/i18n/catalogs/en/workspace";
import { workspace as ja } from "../../../../packages/client/src/i18n/catalogs/ja/workspace";
import { workspace as zh } from "../../../../packages/client/src/i18n/catalogs/zh-CN/workspace";
import type { KaxStore } from "../../store";
import { PAGE_TITLE } from "../../ui/tokens";
import { SessionRow } from "../ChatList";

const labels={en,ja,"zh-CN":zh};

export function ArchivedPage(props: { store: KaxStore }) {
  const store=props.store;
  const t=()=>labels[resolveLocale(store.settings().locale,localeSettings().languages)];
  const rows=store.archivedSessions;
  return (
    <Scroll class="flex-1 bg-background" contentClass="p-6 items-center">
      <View class="w-full max-w-3xl gap-3">
        <View class="gap-1">
          <View class="flex-row items-baseline gap-2">
            <Text class={PAGE_TITLE}>{t().nav.archived}</Text>
            <Text class="text-muted-foreground text-sm shrink truncate">{store.archiveMachine()?.name??""}</Text>
          </View>
          {rows().length?<Text class="text-muted-foreground text-xs">{t().archivedPage.hint}</Text>:null}
        </View>
        {rows().length?<View accessibilityLabel={t().archivedPage.listAria}>
          {rows().map(session=><SessionRow store={store} session={session} archived/>)}
        </View>:<Text class="text-muted-foreground text-sm">{t().archivedPage.empty}</Text>}
      </View>
    </Scroll>
  );
}
