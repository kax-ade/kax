/** Japanese search strings. Shape is checked against English in ./index.ts. */
export const search = {
  panel: {
    title: "すべてのチャットを検索",
    regionAria: "全体検索",
    placeholder: "すべての会話を検索",
    inputAria: "検索条件",
    submit: "検索",
    cancel: "停止",
    clear: "クリア",
    clearAria: "検索条件をクリア",
    searching: "検索中…",
    resultCount: "{{count}}件の結果",
    resultCountOne: "1件の結果",
    noMachines: "接続中のマシンがないため検索できません。",
    needQuery: "検索する語句、またはfrom:meなどのフィルターを入力してください。",
    unresolved: "{{problem}} このフィルターを無視すると検索対象が全体に広がるため、検索しませんでした。",
    errorAria: "検索エラー"
  },
  options: {
    heading: "検索オプション",
    listAria: "検索オプション",
    machine: "指定したマシンのみ",
    in: "指定した会話のみ",
    from: "発言者 — me、agent、tool、system",
    before: "指定した日以前",
    after: "指定した日以降",
    during: "指定した日",
    has: "メッセージの内容 — code、file、link、tool、error",
    kind: "元のイベント種別"
  },
  tokens: {
    heading: "フィルター",
    machine: "machine:name — 指定したマシンのみ",
    session: "in:name — 指定した会話のみ",
    from: "from:me、from:agent、from:tool、from:system — 発言者",
    date: "after:7d、before:2026-08-20、during:yesterday — 日時",
    has: "has:code、has:file、has:link、has:tool、has:error — メッセージの内容",
    kind: "kind:user_message — 元のイベント種別",
    phrase: "\"exact phrase\" — 語順も含めて一致させる語句",
    removeAria: "フィルター{{token}}を削除",
    suggestionsAria: "フィルター候補",
    unknownMachine: "{{value}}に一致するマシンがありません。",
    unknownSession: "{{value}}に一致する会話がありません。",
    badDate: "{{value}}は日付ではありません。2026-08-20、today、yesterday、7dなどを入力してください。",
    badAuthor: "{{value}}は発言者ではありません。me、agent、tool、systemを指定してください。",
    badHas: "{{value}}は内容の種類ではありません。code、file、link、tool、errorを指定してください。",
    badKind: "{{value}}はイベント種別ではありません。"
  },
  sort: {
    label: "並べ替え",
    labelAria: "検索結果の並べ替え",
    relevant: "関連度順",
    newest: "新しい順",
    oldest: "古い順"
  },
  facets: {
    heading: "絞り込み",
    machines: "マシン",
    sessions: "会話",
    authors: "発言者",
    scopeNote: "件数は以下の検索結果を対象としています。",
    applyAria: "{{label}}に絞り込む"
  },
  coverage: {
    complete: "{{total}}台中{{answered}}台のマシンから応答がありました。",
    partialAria: "検索範囲",
    failed: "{{machines}}から応答がありません。",
    truncated: "{{machines}}で検索が途中終了したため、未検索の履歴が残っている可能性があります。",
    scanned: "{{count}}件の会話を読み取りました。",
    retry: "再検索"
  },
  results: {
    listAria: "検索結果",
    open: "開く",
    openAria: "{{session}}を開く",
    openHitAria: "{{session}}を開く、一致{{n}}：{{excerpt}}",
    authorUser: "あなた",
    authorAgent: "エージェント",
    authorTool: "ツール",
    authorSystem: "システム",
    hitCount: "{{count}}件一致",
    hitCountOne: "1件一致",
    opensSession: "会話を開きます。",
    unnamedSession: "無題の会話"
  },
  empty: {
    idle: "接続できるすべてのマシンの会話を検索します。",
    idleHint: "メッセージ内のどの位置の語句にも一致します。フィルターで絞り込めます。",
    noResults: "{{query}}に一致する結果がありません。",
    noResultsHint: "語句を減らすか、フィルターを外してください。",
    stopped: "検索を停止しました。",
    stoppedHint: "{{query}}の検索は完了していないため、結果の有無は判断できません。",
    recentHeading: "最近の検索",
    recentClear: "クリア",
    recentClearAria: "最近の検索をクリア",
    recentApplyAria: "{{query}}を再検索"
  }
};
