/** Japanese notifications strings. Shape is checked against English in ./index.ts. */
export const notifications = {
  doneTitle: "完了：{{session}}",
  doneBody: "エージェントが作業を終え、あなたの操作を待っています。",
  errorTitle: "停止：{{session}}",
  errorBody: "エージェントが完了前に停止しました。セッションを開いて理由を確認してください。",
  approvalTitle: "承認が必要：{{session}}",
  approvalBody: "エージェントが{{tool}}を使おうとしています。",
  aTool: "ツール",
  aTask: "タスク",
  questionTitle: "質問：{{session}}",
  questionBody: "エージェントから質問があります。",
  mentionTitle: "{{session}}で{{name}}があなたにメンションしました",
  mentionBody: "セッションを開いて確認してください。",
  someone: "誰か",
  untitled: "セッション",
  stalledTitle: "進捗なし：{{session}}",
  stalledBody: "{{minutes}}分間進捗がありません。セッションを開くと、中断して続行できます。",
  taskDoneTitle: "バックグラウンドタスク完了：{{session}}",
  taskFailedTitle: "バックグラウンドタスク失敗：{{session}}",
  taskStuckTitle: "バックグラウンドタスク停滞：{{session}}",
  taskStuckBody: "{{task}}から{{minutes}}分間応答がありません。",
  taskUnresponsiveBody: "{{task}}が応答しなくなりました。"
};
