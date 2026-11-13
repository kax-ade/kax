/** Japanese misc strings. Shape is checked against English in ./index.ts. */
export const misc = {
  replyCommand: {
    queuedResult: "コマンド結果",
    limit: "コマンド履歴がいっぱいです。デーモンを再起動し、アプリを再読み込みすると消去できます。",
    notSent: "リクエストは送信されませんでした。再接続してコマンドを確認してください。",
    noAck: "デーモンからこのコマンドへの応答がありません。再実行する前に状態を確認してください。",
    result: "コマンド結果をエージェントに送信しました",
    run: "実行",
    again: "再実行",
    stop: "停止",
    terminal: "ターミナルを開く",
    check: "状態を確認",
    pending: "デーモンの応答待ち…",
    running: "実行中",
    stopped: "停止済み",
    exited: "終了（{{code}}）",
    output: "コマンド出力",
    runHint: "ホストの既定のシェルを使い、セッションのフォルダーでこのコマンドを実行",
    terminalFailed: "ターミナルを開けませんでした。コマンド出力は引き続き返信の下に表示されます。",
  },
  codeBlock: {
    languageCode: "コード",
    copy: "コピー",
    copyAria: "コードをコピー",
    copying: "コピー中…",
    copied: "コピーしました",
    failed: "コピーできませんでした。コードを選択して手動でコピーしてください。",
  },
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
