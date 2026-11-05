/** Japanese misc strings. Shape is checked against English in ./index.ts. */
export const misc = {
  previewEmpty: {
    noFileOpen: "ファイルが開かれていません",
    filesAppearHere: "チャットから開いたファイルがここに表示されます。",
    chooseFile: "ファイルを選択…",
    needChat: "先にチャットを開いて、参照するマシンを指定してください。"
  },
  diffSummary: {
    unknownAria: "ファイルの状態が不明",
    unknown: "このワークツリーのファイル状態はまだ届いていません。ワークツリーが変わるとデーモンが報告します。それまでは、このタブでは変更の有無を判断できません。",
    clean: "変更はありません。ワークツリーはクリーンです。",
    entryAria: "{{status}} {{path}}"
  },
  diagnostics: {
    open: "診断情報をコピー",
    preface: "コピーする内容を確認・編集できます。一般的なトークンの形式やホームディレクトリ配下のパスはマスクされますが、完全ではありません。内容を読み、公開したくない情報は削除してください。CADREがこの情報を送信することはありません。",
    previewAria: "診断情報",
    copy: "コピー",
    refresh: "更新：新しい情報が届きました",
    close: "閉じる",
    copied: "コピーしました。不具合報告に貼り付けてください。",
    copyFailed: "コピーできませんでした。上のテキストを選択して手動でコピーしてください。",
    engineNotRunning: "停止中",
    engineUnavailable: "このプラットフォームにはローカルエンジンがありません",
    logUnavailable: "取得できません。`cadre daemon logs --lines 50`を実行して出力を貼り付けてください",
    logLoading: "読み込み中…",
    logFailed: "読み取れませんでした（{{reason}}）。`cadre daemon logs --lines 50`を実行して出力を貼り付けてください",
    engineFromBoundary: "ここでは取得できません。「設定 → このアプリについて」を確認するか、`cadre --version`を実行してください"
  },
  errorBoundary: {
    defaultLabel: "アプリ",
    failedAria: "{{label}}の表示に失敗",
    failed: "{{label}}の一部を表示できませんでした。",
    tryAgain: "再試行",
    reload: "再読み込み"
  },
  dialog: {
    close: "閉じる"
  }
};
