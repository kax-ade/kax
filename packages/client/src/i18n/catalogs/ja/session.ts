/**
 * session strings. Key scheme: `session.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * Two conventions this area leans on repeatedly:
 *
 * - **An `aria-label` is its own key even when it reads like the visible text.** `viewers` names
 *   the presence region and `Viewing: {{names}}` is what that region says; `verified` labels a row
 *   and `relay-verified` is its value. Folding them together would make one editorial decision
 *   govern two surfaces that tests select on separately.
 * - **A whole sentence is one key.** The compact relative times (`{{count}}m ago`) interpolate the
 *   number rather than concatenating it onto a fragment, and the two `tooLarge` variants repeat
 *   their shared tail instead of splitting "is at least" / "reports itself as" out as a clause --
 *   a bare verb phrase cannot be translated on its own.
 */
export const session = {
  rewind: {
    reconcile: "この入力が届いたかどうか、作成されたチャットで確認してください。再送を準備すると、同じ入力が重複する場合があります。",
    markDelivered: "入力を配信済みにする",
    prepareResend: "再送を準備",
    title: "このプロンプトから巻き戻す",
    messageAction: "巻き戻してこのプロンプトを復元",
    warning: "元の会話を停止して一時中断し、監査記録として保持します。このプロンプトと後続の入力を未送信の下書きに復元します。続きのチャットは、送信を押すまで作成されません。",
    filesUnavailable: "ファイルの復元には対応していません。巻き戻してもプロジェクトのファイルは変更されません。",
    unavailable: "現在のマシンではこのプロンプトを巻き戻せません。",
    filesOptional: "以下でパスを選択しない限り、プロジェクトのファイルは変更されません。検証済みのチェックポイントがあるファイルだけを復元できます。他の書き込み処理を停止してください。回答中の編集は区別できません。",
    restoreFiles: "選択したプロジェクトファイルを復元（任意）",
    noFiles: "このチェックポイントには復元可能なファイル変更がありません。",
    removeFile: "追加されたファイルを削除",
    restoreFile: "以前の内容を復元",
    filesProtected: "除外された {{count}} 件のパスは保持されます。隠しパス、指示・鍵ファイル、無視対象のファイル、ネストしたリポジトリは復元されません。",
    filesRestored: "選択した {{count}} 件のファイルを復元しました。他のプロジェクトファイルは保持されています。",
    filesKept: "プロジェクトファイルは保持されています。ファイルの復元は選択されていません。",
    filesUncertain: "ファイル復元の結果はまだ確認できていません。選択したファイルはすでに変更されている可能性があります。",
    saveFailed: "復元用の参照を保存できませんでした。ストレージの空き容量を確保して再試行してください。",
    sourceSuspended: "元の会話は一時中断されています。この操作を再試行するか、明示的に再開してください。",
    recoveredCount: "添付ファイル {{media}} 件 · 後続の入力 {{followUps}} 件 · 待機中の入力 {{retained}} 件は元の所有者のまま保持",
    mediaOnly: "メディアのみの入力",
    preparing: "復元を準備中…",
    confirm: "停止して下書きを復元",
    inProgress: "この巻き戻し要求はすでに処理中です。",
    silent: "マシンから応答がありません。同じ巻き戻しを再試行して結果を確認してください。元の会話がすでに一時中断されている可能性があります。",
    draftTitle: "巻き戻しで復元した下書き",
    loading: "保持された会話を読み込み中…",
    unsent: "自動送信は行いません。復元した入力は一つずつ送信してください。",
    attribution: "元の作成者: {{name}} · 添付ファイル {{media}} 件",
    followUps: "復元した後続の入力（{{count}} 件）",
    retained: "他のユーザーやプラグインの待機中の入力 {{count}} 件は、一時中断した元の会話に残ります。",
    retry: "復元を再試行",
    discard: "復元した下書きを破棄",
    finish: "完了して復元データを解放",
    completed: "復元したすべての入力が受け付けられました。完了すると保存済みの復元データを解放します。",
    suspended: "この会話は巻き戻し後に一時中断されています。ここで続けるには明示的に再開してください。",
    resumeNote: "再開すると元の会話のロックを解除します。復元した下書きと続きのチャットは引き続き利用できます。",
  },
  cleanupThreat: {
    titleToday: "Claude は今日このトランスクリプトを削除する可能性があります — コピーを保存しますか？",
    title_one: "Claude は {{days}} 日後にこのトランスクリプトを削除します — コピーを保存しますか？",
    title_other: "Claude は {{days}} 日後にこのトランスクリプトを削除します — コピーを保存しますか？",
    body: "CADRE のローカルトランスクリプト保管庫にコピーを保存すると、Claude の自動削除後もこの会話を再開できます。",
    keepCopy: "コピーを保存",
    keeping: "コピーを保存中…",
    dismiss: "閉じる",
  },
  bulkDone: {
    menuItem: "古いチャットを一括で完了にする…",
    title: "古いチャットを完了にする",
    description: "終了済み・未命名・未表示のチャットの経過日数を選択してください。変更前に一覧を確認できます。",
    thresholdLabel: "経過日数",
    days7: "7 日以上前",
    days30: "30 日以上前",
    choosePrompt: "7 日または 30 日を選択して対象チャットをプレビューします。",
    noneMatching: "{{days}} 日以上前の終了済み・未命名・未表示のチャットはありません。",
    previewCount_one: "{{days}} 日以上前の {{count}} 件のチャットを完了にします：",
    previewCount_other: "{{days}} 日以上前の {{count}} 件のチャットを完了にします：",
    previewListAria: "完了にするチャット一覧",
    confirm_one: "{{count}} 件を完了にする",
    confirm_other: "{{count}} 件を完了にする",
    undoBanner_one: "{{count}} 件のチャットを完了にしました。",
    undoBanner_other: "{{count}} 件のチャットを完了にしました。",
    undo: "元に戻す",
    cancel: "キャンセル",
    dismiss: "閉じる",
  },
  modelRebind: {
    title: "モデルを切り替えてエージェントを再起動しますか？",
    description: "{{vendor}} でモデルを変更すると、エージェントプロセスを再起動し、{{model}} でこの会話を再開します。",
    confirm: "再起動して切り替え",
    cancel: "キャンセル",
  },
  contextControls: {
    title: "コンテキストとプロバイダーの使用上限",
    explanation: "圧縮はエージェントのコンテキストを要約します。会話ログは保持されます。",
    compact: "今すぐ圧縮",
    compacting: "圧縮を要求中…",
    compactUnavailable: "実行中のエージェントは手動の圧縮に対応していません。",
    wait: "現在のターンが終了してから圧縮してください。",
    requested: "圧縮を要求しました。結果はエージェントの会話ログに表示されます。",
    quota: "プロバイダーの使用上限",
    refresh: "使用上限を更新",
    refreshing: "更新中…",
    fiveHour: "5時間の使用上限",
    weekly: "週の使用上限",
    minutes: "{{count}}分の使用上限",
    window: "使用上限の集計期間",
    unknown: "使用量不明",
    used: "{{percent}}%使用済み",
    resetUnknown: "リセット時刻不明",
    resets: "{{at}}にリセット",
    stale: "前回の情報は古くなっています。更新して現在の使用上限を確認してください。",
    notRead: "使用上限は未取得です。更新すると、このセッションのプロバイダーに問い合わせます。",
    quotaUnavailable: "このプロバイダーまたはサインイン方式は、プランの使用上限を報告しません。",
    measured: "{{at}}に取得",
    retry: "再試行",
    timeout: "コンテキスト操作がタイムアウトしました。エージェントは結果を確認していません。",
    notSent: "このマシンに接続していないため、コンテキスト操作は送信されませんでした。",
    invalidResponse: "コンテキスト操作の応答が別のセッションを指定しています。",
    refused: "コンテキスト操作が拒否されました。",
    connectedApps: "接続済みアプリ",
  },
  /** #1383: suggested once the conversation fills much of the model's context window. */
  /** The context meter on the composer's model line (`ContextMeter.tsx`): exact counts on hover. */
  contextMeter: {
    label: "コンテキスト: {{size}} トークン中 {{used}}（{{percent}}%）",
  },
  longConversation: {
    title: "この会話はモデルのコンテキストの {{percent}}% を使用しています",
    body: "長い会話では、返信する言語など、初期の指示が守られにくくなります。新しいチャットを始めると、回答の焦点を保てます。",
    newChat: "新しいチャット",
    dismiss: "閉じる",
  },
  providerFork: {
    title: "プロバイダーを切り替える",
    warning: "{{vendor}} に切り替えると、このチャットが分岐します。最初のメッセージを送信したときに新しいセッションが作成され、それまでは履歴が同期されます。送信すると元のチャットは停止し、「プロバイダーの切り替え」を理由に中断されます。",
    confirm: "プロバイダーを切り替える",
    cancel: "キャンセル",
    preparing: "履歴を準備中…",
    contextChanged: "ワークスペースが変更されました。元のチャットを開いて、もう一度お試しください。",
    draftTitle: "{{vendor}} への分岐の下書き",
    virtual: "未送信の分岐です。送信するまで元のチャットと履歴が同期されます。このタブを閉じると破棄されます。",
    suspended: "プロバイダーの切り替えにより中断中です。クリックしてこのチャットを再開します。",
    suspendedLabel: "中断中",
    resume: "チャットを再開",
    resumeNote: "元のチャットのロックを解除します。次のメッセージを送信すると、プロバイダーが再起動します。切り替え先のチャットは独自の履歴を保持し、影響を受けません。",
    created: "分岐を作成しました。配信が確認されるまで、メッセージはここに保持されます。",
    truncated: "切り替え先のコンテキストに収めるため、履歴の一部が短縮または省略されました。",
    missing: "この分岐の下書きは利用できなくなりました。",
    message: "新しいプロバイダーへのメッセージ",
    send: "送信",
    uncertain: "配信が中断されました。メッセージがすでに届いている可能性があるため、再試行する前に作成されたチャットを確認してください。",
    inspect: "作成されたチャットを開く",
    upgradeRequired: "プロバイダーを切り替えるには、このマシンのデーモンを更新してください。",
  },
  sessionPanel: {
    /**
     * The one conversation that really cannot be continued, phrased as what to do instead.
     *
     * "Cannot be resumed" alone sends a reader hunting for the button they have missed. The
     * alternative is a *new* session in the same folder, which is a different thing from a resume
     * and has to be named as one - a sentence that implied continuity would be the lie this whole
     * change exists to avoid.
     *
     * Says nothing about who started it. CADRE's ACP driver never calls `session/load` for any
     * conversation, so the limitation holds whichever way this one began, and a sentence that named
     * an origin would be wrong for half its readers.
     */
    composerNoAdoption:
      "CADRE は停止した {{vendor}} の会話を再開できません。{{vendor}} は Agent Client Protocol 経由で動作し、CADRE の ACP ドライバーは新しい会話の開始のみをサポートしています。このフォルダーで新しい {{vendor}} セッションを開始してください。最初のターンから CADRE が管理します。",
    /**
     * No summary for this id yet - a socket still connecting, or a session that has dropped out of
     * the listing. Deliberately not "ended": nothing has been said about this conversation, and
     * declaring it over because nothing arrived would mistake an unknown state for an ended one.
     */
    composerNotLoaded:
      "デーモンからこのセッションの情報がまだ届いていないため、送信できません。セッションが報告されると入力できるようになります。",
    composerObserver:
      "このセッションでは閲覧者です。送信が必要な場合は、オーナーに共同作業者への変更を依頼してください。",
    /**
     * The relay is unreachable and this conversation is on a machine only the relay can reach.
     *
     * Says what is being shown as well as what cannot be done, because the two together are what
     * stop a reader treating a stale transcript as the live one — a read-only pane with no date on
     * it looks exactly like a conversation that has gone quiet.
     */
    composerRelayOffline:
      "リレーネットワークが切断されているため、この会話は読み取り専用です。リレーが最後に応答した時点の内容を表示しています。",
    observerNoTakeover:
      "このマシンでのロールは閲覧者のため、セッションを引き継げません。オーナーに共同作業者への変更を依頼できます。",
    takeKeyboardTitle: "{{name}} から入力権を取得しますか？",
    takeKeyboardBody:
      "{{name}} が入力中です。今取得すると、相手のメッセージ入力を中断します。処理の停止や再起動は行われませんが、相手の次のキー入力は拒否されます。",
    sending: "送信中…",
    takeKeyboardConfirm: "取得する",
    takeKeyboardCancel: "そのままにする",
    /**
     * An occupied conversation, explained **once**, over the composer, in the order a person asks:
     * what is going on (the one line), then - only after they click - what taking over does and
     * what it will not do (the dialog).
     *
     * These used to be terse ("Something outside CADRE is running this session (pid 4821)") and
     * were drawn twice -- on the view bar and again above the composer -- so the reader met the same
     * clipped sentence in two places and read it as two problems. The block that replaced them said
     * the pid in its sentence and again in its caveat, which was the same fact twice in one place.
     * Now the line says what is happening and the dialog says what will be done about it.
     *
     * `occupiedByPid` is the observer's sentence: it has the full "read-only here" consequence
     * because for that reader there is no click to explain it.
     *
     * Two keys for the pid sentence in the dialog rather than one with an optional clause: " in
     * <cwd>" is a prepositional phrase, and where it goes relative to the pid is the language's
     * business.
     */
    /**
     * **Who** is running it, for every sentence below to splice in: the executable the OS names
     * beside its pid when the daemon could read one — `claude.exe, process 152036` — and the bare
     * pid when it could not. A number alone told a person nothing they could act on; the name says
     * which window to look for. Two keys so the joining comma is the language's.
     */
    occupantNamed: "{{name}}、プロセス {{pid}}",
    occupantPid: "プロセス {{pid}}",
    occupiedByPid:
      "現在、CADRE 外の別のプログラム（{{who}}）がこの会話を実行しているため、ここでは読み取り専用です。",
    /**
     * The one line over the disabled composer, for a reader who may take over. No cwd: it is what
     * made the old sentence wrap, and it moved into the dialog beside the caveat it qualifies.
     * "Click to take over" is the affordance - the whole region is the control, and there is no
     * button to carry a verb.
     */
    occupiedLine:
      "このセッションは別のプログラムで実行中です。",
    occupiedContinue: "続けるには、そのプログラムでこのセッションを閉じてください。",
    occupiedRetry: "再試行",
    occupiedFork: "チャットを分岐",
    occupiedLineUnnamed:
      "このセッションは別のプログラムで実行中のようです。",
    /**
     * The composer's own reason while occupied. Never drawn - the overlay is what the reader sees -
     * but `composerReason` has to answer something true for the state, and "not loaded" was not it.
     */
    composerOccupied:
      "CADRE 外の別のプログラムがこの会話を実行しているため、ここでは読み取り専用です。",
    takeOverDialogTitle: "この会話を引き継ぎますか？",
    /**
     * `<who>` is emphasised: the name, version and pid are what a reader checks before confirming,
     * and the confirm button is the bare verb, so this sentence is where they have to stand out.
     */
    takeOverDialogProcess: "<who>{{who}}</who> が実行しています。",
    takeOverDialogProcessInCwd: "<who>{{who}}</who> が {{cwd}} で実行しています。",
    takeOverCancel: "キャンセル",
    /**
     * "Cannot be asked" is there for Windows, where the daemon refuses outright rather than asking
     * (`DefaultProcessProbe::request_stop` returns false: the only stop the platform offers kills
     * a process mid-write). The sentence has to be true on both platforms, and "asks it to exit"
     * alone is not.
     */
    takeOverPidCaveat:
      "引き継ぐと、そのプログラムに書き込みを終えて終了するよう要求し、CADRE で会話を続けます。終了を要求できない場合や終了しない場合は、実行したままにし、強制停止するか確認します。",
    /**
     * The overlay once a graceful stop failed in a way a forced stop can end - on Windows, every
     * time, because there is no request a console process answers there.
     */
    forceStopLine: "{{who}} が終了要求に応じませんでした。クリックして強制停止します。",
    forceStopDialogTitle: "このプロセスを強制停止しますか？",
    /**
     * The warning the user asked for, said before the kill rather than after: what a forced stop
     * does that a graceful one does not, and what it can cost.
     */
    forceStopCaveat:
      "強制停止すると、{{who}} は処理の完了を待たずに直ちに終了します。返信、ツール呼び出し、ファイル書き込みなどの進行中の処理が打ち切られ、会話の最後の記録が失われる可能性があります。その後、CADRE がここで会話を続けます。",
    forceStopCta: "強制停止",
    forceStopping: "プロセスを強制停止中…",
    /**
     * Found but not identified. "Cannot tell which one" is the honest limit and it stays, but it
     * is no longer the whole sentence: the reader is told what it means for them (read-only) and,
     * in the caveat, what they can do about it (close it there, then take over here).
     *
     * "Appears to be", not "is": what CADRE has is the vendor's own writer lock with no process
     * behind it that CADRE could name - and a lock left behind by a crash looks exactly the same.
     */
    occupiedUnnamed:
      "CADRE 外の別のプログラムがこの会話を実行しているようですが、特定できないため、ここでは読み取り専用です。",
    takeOverCta: "引き継ぐ",
    takeOverUnnamedCaveat:
      "CADRE は対象のプロセスを特定できないため、何も停止しません。先にそのプログラムでこの会話を閉じてから、ここで引き継いでください。",
    holderIsYou: "あなたが入力権を持っています",
    holderIsOther: "{{name}} が入力権を持っています",
    /** The unnamed vendor, in the sentence about what this machine cannot do with it. */
    vendorFallback: "このエージェント",
    /** The unnamed vendor, in the sentence about what it is doing right now. */
    agentFallback: "エージェント",
    cliMissing: "このマシンでは {{vendor}} を実行できないため、接続できるターミナルがありません。",
    cliMissingDetail:
      "このマシンに利用可能な {{vendor}} CLI が見つかりません。インストールするか、CADRE に実行ファイルの場所を設定してください。",
    noPtyAdapter:
      "このマシンでは {{vendor}} を実行できますが、ターミナルでは実行できません。デーモンが {{vendor}} のターミナルアダプターを通知していません。通常は node-pty の読み込み失敗が原因です。別のマシンでは利用できる場合があります。",
    terminalObserverOnly: "ターミナルで実行できるのは共同作業者のみです。",
    terminalUnknownMode:
      "このデーモンはセッションの実行方式を通知していないため、ターミナルに移せません。",
    unavailableAria: "セッションを利用できません",
    unavailableTitle: "このセッションは利用できなくなりました。",
    unavailableBody:
      "デーモンの一覧に表示されなくなりました。ディスク上で検出されたセッションは更新期限を過ぎると一覧から外れ、終了したセッションも永続的には保持されません。このタブを閉じてください。",
    terminalUnavailableAria: "ターミナルを利用できません",
    /**
     * The badge beside the session title, and the three strings it needs that no other surface has.
     *
     * `{{mode}}` is the interface's own name (`spawn.spawnModeChoice.optionChat` /
     * `optionTerminal`), placed rather than re-spelled: the radio group in the spawn dialog names
     * the same two things, and a second wording for "Chat" is a second thing to translate and a
     * second thing to get wrong.
     *
     * The label **contains** the visible text on purpose. The badge shows the bare mode name, and
     * an accessible name that replaced it rather than extending it would leave a speech-input user
     * unable to say what they can see (WCAG 2.5.3).
     */
    modeBadgeAria: "インターフェースモード: {{mode}}",
    /**
     * The disclosure's own name, so a reader who lands inside it by keyboard is told what they are
     * inside of rather than hearing a paragraph with no subject.
     */
    modeBadgePanelAria: "{{mode}} インターフェースについて",
    /**
     * The heading over the *reason*, drawn only when there is one.
     *
     * Without it the gate paragraph reads as a fourth sentence of the description - "here is what
     * chat is" running straight into "here is why you did not get a terminal" - which is how the
     * banner this replaced came to read as an apology for the product rather than an answer to a
     * question.
     */
    modeWhyHeading: "この方式を使う理由",
    takingOver: "引き継ぎ中…",
    terminalModeAria: "ターミナルモード",
    terminalModeNote:
      "{{vendor}} はここでターミナル上で動作しています。切り替え時にエージェントのプロセスを再起動し、同じ会話をネイティブに再開したため、会話内容は失われていません。会話ログはメッセージやツール呼び出しのブロックが完了したときにのみ更新されるため、この画面の方が先に進んでいる場合があります。",
    diffUnavailableAria: "差分を利用できません",
    diffUnavailableTitle: "このセッションの差分はありません。",
    diffUnavailableBody:
      "差分の表示には、ワークツリーと、ファイル状態を報告するバージョン管理システムが必要です。代わりに会話ログを開いてください。",
    granularityAria: "会話ログの更新単位",
    activityAria: "ターミナルの動作状況",
    activityBusy: "作業中",
    activityIdle: "待機中",
    granularityNote:
      "ターミナルで実行中です。会話ログはブロック全体が完了したときにのみ更新されるため、ターミナルの方が先に進んでいる場合があります。",
    openTerminal: "ターミナルを開く",
    viewersAria: "閲覧者",
    /*
      What a screen reader is told when somebody joins or leaves, and the reason the avatars are a
      status region at all. The faces themselves are `aria-hidden` and each is wrapped in a trigger
      labelled "about <name>" -- fine to reach, useless to be *notified* with, since a change would
      announce a button rather than a sentence. So the names are also carried in text.
    */
    viewersAnnounce: "閲覧中: {{names}}",
    /*
      The overflow trigger, which is a control rather than a decorative "+2".

      Past three faces the header has no room, and for one release the remainder was an inert span --
      which quietly removed the only way to reach those people's cards, and with it the only role
      control in the app. A session owner with five viewers could not change the fifth one's role at
      all. So the count opens a list of the rest.
    */
    viewersMoreAria_one: "他 1 人の閲覧者",
    viewersMoreAria_other: "他 {{count}} 人の閲覧者",
    verifiedAria: "確認済み",
    verifiedTitle: "リレーによる確認済み",
    roleSelectAria: "{{name}} のロール",
    keyboardAria: "入力権",
    keyboardFree: "入力権は空いています",
    keyboardTakenFromYou: "{{name}} があなたから入力権を取得しました。",
    someone: "誰か",
    release: "手放す",
    observerNoKeyboard: "閲覧者です。入力権を持てるのは共同作業者のみです。",
    takeKeyboardFrom: "{{name}} から入力権を取得",
    asking: "要求中…",
    takeKeyboard: "入力権を取得",
    decisionSessionEnded: "セッションが終了したため、この判断は適用されません。",
    decisionOccupied: "CADRE 外でこのセッションが実行されています。確認への応答はそちらで行われます。",
    decisionObserver: "閲覧者ロールです。承認は共同作業者またはオーナーが行います。",
    stoppingProcess: "プロセスを停止中…",
    takeoverUnavailableAria: "引き継ぎを利用できません",
  },

  chatList: {
    sectionAria: "チャット",
    /**
     * The sidebar section's title: the VS Code pane title in the workbench, and the `<h2>` where
     * `ChatList` draws its own header. `Projects`, after the Codex app, because the headings under it
     * are projects and the `+` beside it adds one.
     */
    heading: "プロジェクト",
    projectsMenu: "プロジェクトメニュー",
    openProjects: "プロジェクト一覧を開く",
    hideProjectsWithoutLocalFolder: "本機フォルダーなしを隠す",
    /** The `+` beside that title: its tooltip, and the toolbar action's title in the workbench. */
    addProject: "プロジェクトを追加",
    addProjectAria: "プロジェクトを追加",
    /** Its tooltip while a relay workspace's tree is loading, which is when it cannot be pressed. */
    addProjectPending: "ワークスペースを読み込み中…",
    /**
     * The two pinned bands, plugins over sessions.
     *
     * `Sessions` rather than `Pinned`, which is what the reader asked for and is the better word
     * anyway: the band holds sessions, and the pin glyph beside the heading is what says they are
     * the curated ones. Two headings rather than one because the rows are structurally different --
     * a session carries a clock and a status dot, a plugin carries neither -- and interleaving them
     * would need an ordering rule between two things that have no natural one.
     */
    pinnedPluginsHeading: "プラグイン",
    pinnedPluginsAria: "ピン留めしたプラグイン",
    pinnedSessionsHeading: "セッション",
    pinnedSessionsAria: "ピン留めしたセッション",
    /** The pin glyph beside both headings, which is what marks the bands as curated. */
    pinnedBandTitle: "ピン留め",
    pinPlugin: "プラグインをピン留め",
    unpinPlugin: "プラグインのピン留めを解除",
    pinProject: "プロジェクトをピン留め",
    unpinProject: "プロジェクトのピン留めを解除",
    /** The project heading's own controls. */
    projectMenuAria: "{{name}} の操作",
    /** The tooltip on that `...`. Shorter than its accessible name, which names the project. */
    /**
     * The card on a session row: what it is about, where it runs, and when it last moved.
     *
     * The row itself is one line and carries no path, for the reason the project card exists -- a
     * path on every row is a column of identical text. This is where the row's own folder is said,
     * once, on demand, beside the machine it is on.
     */
    sessionCardAria: "{{title}} の詳細",
    sessionCardProvider: "セッションのプロバイダーとモデル",
    /**
     * The rest of a project's conversations, and **how many** of them there are.
     *
     * The number carries the decision: "Load more" alone leaves a reader unable to tell two more
     * from two hundred, which is exactly what they are choosing about. Pluralised as a whole
     * sentence, the convention this file's `queue` block explains.
     */
    loadMore_one: "さらに 1 件のチャット",
    loadMore_other: "さらに {{count}} 件のチャット",
    loadMoreAria_one: "{{name}} のチャットをさらに 1 件表示",
    loadMoreAria_other: "{{name}} のチャットをさらに {{count}} 件表示",
    projectCardLabel: "{{name}} プロジェクトの詳細",
    /** Local workspace only: file another folder under this project (#914). */
    addFolderToProject: "フォルダーを追加…",
    editProject: "プロジェクトを編集",
    /**
     * The mark on a heading whose checkout cannot be driven.
     *
     * Two words rather than one, because the two states need different fixes: `unreachable` wants a
     * reconnect, `unauthenticated` wants a sign-in, and a single "broken" would send half of the
     * readers who saw it to the wrong button.
     */
    healthOffline: "オフライン",
    healthSignIn: "サインイン",
    newChatIn: "{{name}} で新しいチャット",
    noLocalFolder: "本機未設定",
    openProjectFolders: "{{name}} のフォルダー設定",
    /**
     * Pluralised as a whole sentence, the convention this file's `queue` block explains: a bare
     * count plus a fragment cannot be translated into a language whose plural rules differ.
     */
    sessionCount_one: "1 セッション",
    sessionCount_other: "{{count}} セッション",
    /** Said on a folder heading, where the project is not the heading's own name. */
    inProject: "{{name}} 内",
    /**
     * The two headings the machine roster is stacked under, and the groups they name.
     *
     * Liveness is carried by *position* now rather than by a dot on the row -- see `categorizeHosts`
     * for why. Which makes these headings the only place the fact is stated, so they are words rather
     * than a colour: a reader who cannot tell the two greys apart still reads the group they are in.
     *
     * Sentence case here and uppercased by CSS, like `heading` above it. The `*Aria` pair is what the
     * `role="group"` wrapper carries; the visible label is `aria-hidden` beside it, so the group is
     * announced once and named as a set of machines rather than as the bare adjective a sighted
     * reader can take from context.
     */
    categoryOnline: "オンライン",
    categoryOnlineAria: "オンラインのマシン",
    categoryOffline: "オフライン",
    categoryOfflineAria: "オフラインのマシン",
    unavailableAria: "チャットを利用できません",
    loadingWorkspace: "ワークスペースを読み込み中…",
    connecting: "デーモンに接続中です。接続後、プロジェクトと会話がここに表示されます。",
    disconnected:
      "デーモンに接続していないため、一覧は空です。表示するものがないとは限りません。",
    noProjects: "プロジェクトはまだありません。上の「プロジェクト」の横にある + を押して追加してください。",
    noSessions: "このプロジェクトにセッションはありません",
    /**
     * Shown in place of a machine's rows while the daemon is still working out what its
     * conversations are about.
     *
     * A discovered row is listed before its title is derived, and a client holds it back rather than
     * draw it named after its folder and rename it a second later. This is what stands in — and it
     * exists because the alternative was the *horizon's* empty state ("No sessions in the last
     * 7 days") explaining an absence it had nothing to do with, beside a button that would not have
     * helped.
     */
    naming: "会話を読み込み中…",
    machineOnline: "マシンはオンラインです",
    machineOffline: "マシンはオフラインです",
    /**
     * The third dot state, and deliberately not a shade of the second.
     *
     * A machine you may not use is usually *running* -- somebody else is working on it -- so
     * "offline" would be a false statement about the box and a useless one about the reader. This
     * says what is actually true: it is there, and it is not yours to drive.
     */
    machineNoAccess: "このマシンへのアクセス権がありません",
    /**
     * Both facts, because one dot cannot carry them: red is spent on the refusal, so a machine that
     * is *also* down would otherwise be indistinguishable from one that is running fine and simply
     * not yours. A whole sentence rather than a fragment glued on, so a translation can order it.
     */
    machineNoAccessOffline: "このマシンへのアクセス権がなく、オフラインです",
    /**
     * Nobody has said, as opposed to somebody having said no.
     *
     * The row for a checkout on a machine the roster never supplied has no liveness to report -- and
     * "offline" is a claim about a machine the relay knows, which this is not.
     */
    machineLivenessUnknown: "稼働状態が不明です",
    collapseAria: "{{machine}} を折りたたむ",
    expandAria: "{{machine}} を展開",
    sessionCountTitle: "{{count}} セッション",
    /**
     * The spinner that stands where the count goes until the machine has answered.
     *
     * A sentence rather than "Loading", because it is the *accessible name of the number's slot* and
     * a screen reader gets no other clue about what is loading. There is no visible text beside it -
     * the glyph is the whole affordance - which is the same argument `MachinePermissionIcon` makes
     * for labelling its own icon.
     */
    sessionCountLoading: "このマシンのセッション数を取得中…",
    /**
     * The machine row's context menu, worded exactly like the chat row's `...`.
     *
     * The two are the same affordance one level apart, and a reader who has learned "more actions
     * for X" on a chat should not have to learn a second phrasing for a machine -- so the wording
     * survived the menu losing its button (design 2026-08-28). It names the **menu itself** now: a
     * right-click menu has no trigger to label, and its 0x0 anchor is `aria-hidden`, so this is the
     * only thing that says which machine the answers inside it are about.
     *
     * `machineMenuTitle` ("More actions") has gone again with the trigger it came back for: the
     * `...` is off the row for good (design 2026-08-30) and the machine's *name* opens its settings
     * page instead. A tooltip is a property of a hovered control, and there is no longer a control
     * to hover -- this one label, on the menu, is what is left.
     */
    machineMenuAria: "{{machine}} のその他の操作",
    /**
     * The two submenus inside it, and the sentence when the horizon empties the list.
     *
     * These labels used to sit on a second line under the machine name, where the *chosen value*
     * was on screen at all times -- the argument then was that a reader scanning the sidebar needs
     * to know the list is cut to a week, and that a funnel glyph says only that some cut exists.
     * That was true and it is what moving them into a menu costs. It is accepted because the cut is
     * on by default, so the label was showing on every machine and telling the reader something on
     * almost none of them; and because the case it genuinely rescued -- the horizon hiding
     * *everything* -- is answered nearer the confusion by `windowEmpty*` and `windowShowAll` in the
     * list itself. The submenu trigger still carries its current value, so the answer is a hover
     * away rather than gone.
     *
     * `sortByAria` and `displayAria` keep their wording: they were already the accessible names for
     * these two controls, and renaming them would break the e2e that reads them for no gain.
     */
    sortByLabel: "並べ替え",
    showLabel: "表示",
    sortByAria: "{{machine}} のセッションを並べ替え",
    sortActivity: "最終応答",
    sortCreated: "作成日",
    displayAria: "{{machine}} のセッションの表示期間",
    window7d: "過去 7 日間",
    window1m: "過去 1 か月",
    windowAll: "全期間",
    /**
     * Stated as a fact about the window rather than about the machine: "no sessions here" would be
     * a lie the moment somebody widens it, and the widening is the next thing on the line.
     */
    windowEmpty7d: "過去 7 日間のセッションはありません",
    windowEmpty1m: "過去 1 か月のセッションはありません",
    windowShowAll: "すべて表示",
    /**
     * `machineSettingsAria` names two things now: the menu item, and **the machine's name on the
     * row**, which is the button that opens the settings page (design 2026-08-30). Kept verbatim
     * through both moves -- it was the gear's name, then the item's, and "settings for Studio" is a
     * true description of all three.
     *
     * Sharing it between the row and the item is deliberate for the reason the `...` shared its own
     * label: they are one action offered twice, and two phrasings would read as two actions. The
     * row's *visible* text is the machine's name, so the accessible name is the only place the row
     * says what pressing it does.
     */
    machineSettingsAria: "{{machine}} の設定",
    machineSettingsTitle: "マシン設定",
    sessionNameAria: "セッション名",
    openSessionAria: "セッション {{title}} を開く、{{status}}、最終動作 {{when}}",
    /**
     * The same row, for a conversation somebody has declared finished. Its own sentence rather than
     * a "done" fragment interpolated into the one above: gray-and-struck-through is visual only, so
     * this is the *only* way a screen reader learns the row is filed, and where the word goes in the
     * sentence is the language's business.
     */
    openDoneSessionAria: "完了したセッション {{title}} を開く、{{status}}、最終動作 {{when}}",
    statusTitle: "{{status}} のセッション",
    /**
     * The @-mention badge, and the sentence a screen reader hears instead of it.
     *
     * Two keys rather than one, because the badge is drawn as a bare numeral and a bare numeral in
     * a row already carrying a timestamp is ambiguous. The row's own label is *replaced* by
     * `openSessionMentionsAria` when a badge is present, for the same reason the "done" row has its
     * own sentence: where the count goes in a sentence is the language's business, and a fragment
     * spliced in would not survive translation.
     */
    mentionBadgeTitle_one: "未返信のメンション {{count}} 件",
    mentionBadgeTitle_other: "未返信のメンション {{count}} 件",
    openSessionMentionsAria_one:
      "セッション {{title}} を開く、未返信のメンション {{count}} 件、{{status}}、最終動作 {{when}}",
    openSessionMentionsAria_other:
      "セッション {{title}} を開く、未返信のメンション {{count}} 件、{{status}}、最終動作 {{when}}",
    renameSessionAria: "セッション {{title}} の名前を変更",
    pin: "ピン留め",
    unpin: "ピン留めを解除",
    pinned: "ピン留め済み",
    pinSessionAria: "セッション {{title}} をピン留め",
    unpinSessionAria: "セッション {{title}} のピン留めを解除",
    renameTitle: "名前を変更",
    /**
     * The row's `...` trigger. "More actions" rather than naming any one of them: the list behind it
     * grows, and a label that promised "rename" would be wrong the moment it did.
     */
    sessionMenuAria: "{{title}} のその他の操作",
    sessionMenuTitle: "その他の操作",
    /**
     * Filing a conversation away, and taking that back.
     *
     * The command underneath is `session.setDone`, which `sessionHeader` calls `Done`. Two words for
     * one flag is a real cost, paid deliberately: the header's button is a *state* the reader toggles
     * while looking at the conversation, and this is a verb in a list of verbs, where `Done` reads as
     * a status rather than as something a click will do.
     *
     * Still not the encrypted transcript backup (`/archives/*`), which is a different feature.
     */
    archive: "アーカイブ",
    unarchive: "アーカイブを解除",
    /**
     * The archive is a **place**, not a sink, so the row leaves the list when it is filed there.
     *
     * That is what the gesture had been missing: `done` used to grey the row and strike it through
     * where it stood, which files nothing -- the list was exactly as long afterwards. The count is
     * the only thing on screen saying the archive is not empty, and the only way a reader learns
     * where the conversation they just filed went.
     */
    archivedCount_one: "アーカイブ済み 1 件",
    archivedCount_other: "アーカイブ済み {{count}} 件",
    /**
     * The foot of the list when sessions scripts and agents started are hidden (#977) — the only
     * thing on screen saying they exist. A button: clicking it lists them (the Settings switch).
     */
    automatedHidden_one: "スクリプトとエージェントによる 1 件を非表示中",
    automatedHidden_other: "スクリプトとエージェントによる {{count}} 件を非表示中",
    /** The same line once they are shown, offering to put them away again. */
    automatedShown_one: "スクリプトとエージェントによる 1 件を非表示",
    automatedShown_other: "スクリプトとエージェントによる {{count}} 件を非表示",
    /**
     * The session card's provenance lines (#977): what started the conversation, when it began, and
     * when it last moved. `relative` is "3 hours ago"; `absolute` the local date and time.
     */
    cardStartedFrom: "開始元: {{source}}",
    cardStartedInCadre: "CADRE で開始",
    cardStartedInCadreBy: "{{name}} が CADRE で開始",
    cardBranchedInCadre: "CADRE で {{title}} から分岐",
    cardStarted: "開始 {{relative}} · {{absolute}}",
    cardLastActive: "最終動作 {{relative}} · {{absolute}}",
    /** What started a session, by `SessionSummary.spawnSource`. */
    spawnSourceClaudeCli: "Claude Code CLI",
    spawnSourceClaudeDesktop: "Claude アプリまたは IDE",
    spawnSourceClaudeSdk: "Claude Code（claude -p / SDK）",
    spawnSourceCodexCli: "Codex CLI",
    spawnSourceCodexDesktop: "Codex アプリまたは IDE",
    spawnSourceCodexExec: "Codex CLI（exec）",
    spawnSourceGeminiCli: "Antigravity CLI",
    spawnSourceGeminiDesktop: "Antigravity IDE",
    spawnSourceGeminiHeadless: "Antigravity CLI（ヘッドレス / print）",
    /** A program the daemon saw but does not recognise; `detail` is the vendor's own word for it. */
    spawnSourceOther: "別のプログラム（{{detail}}）",
    spawnSourceOtherBare: "別のプログラム",
    archiveSessionAria: "セッション {{title}} をアーカイブ",
    unarchiveSessionAria: "セッション {{title}} のアーカイブを解除",
    /**
     * The mark for the box the reader is on, in every list that names machines. Short because it
     * sits inside a row beside a name that may already be long.
     *
     * Now worn by **two** renderings of one fact, which is why the key is not renamed to match
     * either: `ThisMachineBadge` says it in words where there is room (the draft folder menu, the
     * workspace machines list) and `ThisMachineIcon` says it as a house where there is not (the
     * sidebar row, 287px wide). The icon is icon-only, so this is both its `aria-label` and its
     * `title` -- a second key would be one string to translate twice and one chance for the two to
     * disagree about what the same glyph means.
     */
    thisMachineBadge: "このマシン",
    thisMachine: "このマシン",
    thisMachineNotAdded: "このサーバーには未追加",
    addThisMachineAria: "このマシンをワークスペースに追加",
    addThisMachineTitle: "このマシンを追加してセッションを開始",
    addThisMachinePrompt: "このマシンで作業する",
    addThisMachineDetail: "このマシンをワークスペースに追加して、ここでチャットを開始します。",
    addThisMachineCta: "このマシンを追加",
    addingThisMachine: "このマシンを追加中…",
  },

  /**
   * The composer's `/` menu.
   *
   * **CADRE's own commands are named here rather than on the wire, and that is the wire's shape
   * decision rather than an accident of where the strings ended up.** The daemon has no locale, so
   * a label it wrote would arrive in one language and stay in it; a vendor's description, by
   * contrast, is already localised by the vendor and is rendered exactly as it came.
   *
   * `label` and `hint` are keyed on the command name, so a name the daemon advertises and this
   * build does not know has no entry — which is the same absence `parseSlashInput` answers with
   * `unsupported`.
   */
  commands: {
    pickerAria: "コマンドを実行",
    pickerAvailable_one: "1 個のコマンドが利用可能",
    pickerAvailable_other: "{{count}} 個のコマンドが利用可能",
    /** The heading over the harvested half, so a reader can tell whose command they are running. */
    vendorSection: "{{vendor}} のコマンド",
    label: {
      goal: "条件を満たすまで続行する",
      loop: "スケジュールに従ってプロンプトを繰り返す",
      model: "次のメッセージのモデルを変更する",
      compact: "エージェントのコンテキストを圧縮する",
      init: "このベンダーのプロジェクト指示ファイルを作成・更新する",
      new: "同じフォルダーとベンダーで新しいチャットを開始する",
      status: "コンテキストとプロバイダー使用上限を表示する",
      "1m": "1M ロングコンテキストを切り替える",
      share: "マシン共有設定を開く",
      diff: "変更内容を表示する",
      review: "レビューを開く",
      mcp: "MCP サーバーを表示する",
    },
    /**
     * The argument grammar, shown beside the name the way a vendor's `argumentHint` is.
     *
     * **Only the commands that take an argument are here.** An empty string would fail the
     * catalogue's own parity check — every English leaf must be a non-empty string with a Chinese
     * counterpart — and rightly: a blank entry is indistinguishable from a translation somebody
     * forgot. `COMMANDS_WITH_ARGUMENTS` is the list, and it is what the menu consults before asking
     * for a key.
     */
    hint: {
      goal: "<condition> | clear | pause | resume",
      // The interval is required (#752): a loop that paces itself is not in the alpha.
      loop: "<interval> <prompt> | clear | pause | resume",
      model: "[モデル ID]",
      "1m": "on | off（有効 / 無効）",
      init: "[任意の補足]",
    },
    longContextUnavailable: "現在のモデルは 1M コンテキスト版に対応していません。",
    initPrompt:
      "このコードベースを分析し、リポジトリ構成、ビルド・テストコマンド、開発規約を簡潔かつ正確にまとめた {{file}} を作成または更新してください。",
    initPromptFocus: "追加の観点",
    /**
     * Why a command CADRE implements cannot run here.
     *
     * One sentence per {@link SlashCommandRefusal} member. An unknown reason falls back to
     * {@link unavailable}, which says the true thing a client that cannot name the reason still
     * knows — the reason open enums exist.
     */
    refusal: {
      vendorLacksCapability: "{{vendor}} はこの場でこの操作を実行できません。",
    },
    unavailable: "このセッションでは利用できません。",
    /** Said at the send seam, where the reader insisted on a command the menu had greyed out. */
    refusedOnSend: "ここでは /{{name}} を利用できません。",
    /** A command CADRE advertises and this build is too old to run. */
    unsupported: "このアプリは /{{name}} に対応していません。アプリを更新するか、ターミナルでコマンドを実行してください。",
    needsArgument: "/{{name}} の後に引数が必要です。",
    /** `/loop <prompt>` with no period: said with an example, because the fix is one word. */
    needsInterval: "/{{name}} では、プロンプトの前に間隔が必要です。例: /{{name}} 10m check the build",
    tooLong: "{{limit}} 文字を超えています。",
  },

  /**
   * @-mentions: the three link states, the held-turn notice, and the profile pane behind a name.
   *
   * Top-level rather than under `chatList`, because these are read by the transcript, the composer
   * and an editor pane — none of which is the sidebar.
   */
  mentions: {
    linkedTitle: "{{name}} — プロフィールを開く",
    departedTitle: "{{name}} はこのリレーから退出しました — プロフィールを開く",
    /*
      The sentence a `foreign` mention exists to make sayable. A userId belongs to the relay that
      minted it and one machine can be bound to several at once, so this state is expected rather
      than broken - and a grey name with no explanation reads as a bug.
    */
    foreignTitle: "{{name}} はこのリレーにいません — プロフィールを開く",
    heldNotice: "返信待ちです。エージェントには送信されていません。",
    composerNotice: "これは指定した相手に届きます。エージェントには送信されません。",
    pickerAria: "相手をメンション",
    /*
      Spoken, never seen. The composer keeps its own `textbox` role — `<textarea>` is allowed no
      other — and `aria-expanded` is not a thing a `textbox` may carry, so this is what tells a
      screen-reader user that a list just appeared under what they are typing. Short on purpose: it
      is re-announced every time the filter changes the count.
    */
    pickerAvailable_one: "1 人を選択可能",
    pickerAvailable_other: "{{count}} 人を選択可能",
    pickerOnline: "オンライン",
    pickerOffline: "オフライン",
    /**
     * The reader's own row, where everybody else's says online or offline.
     *
     * Neither of those would be worth saying about yourself — you are trivially online — and what a
     * reader needs to know on seeing their own name in a list of people to notify is that it is
     * them. Parenthesised because it labels the name rather than replacing it.
     */
    pickerYou: "（あなた）",
    draftUnavailable: "チャットが開始すると、相手をメンションできます。",
  },
  profile: {
    /* The trigger label on every surface that names a person: an @mention, a speaker heading,
       a presence avatar, a permissions row. Stated rather than derived from the trigger text,
       because half of them are two initials in a circle -- "BE" says nothing about opening a
       profile, and only the caller knows whose name it is wrapping. */
    openCardAria: "{{name}} について",
    openCardUnverifiedAria: "{{name}} について（リレーによる未確認）",
    status: "状態",
    online: "オンライン",
    offline: "オフライン",
    access: "アクセス権",
    owed: "相手の返信待ち",
    owedCount_one: "{{count}} チャット",
    owedCount_other: "{{count}} チャット",
    isYou: "あなたです。",
    unknown: "この人はこのリレーにいないため、メンション時の名前のみわかります。",
    role: {
      owner: "オーナー",
      collaborator: "共同作業者",
      observer: "閲覧者",
      admin: "管理者",
      member: "メンバー",
      read: "読み取り",
      write: "書き込み",
    },
  },
  sessionHeader: {
    files: "ファイル",
    filesUnavailable: "このマシンではファイルマネージャーを利用できません。",
    filesRetry: "再試行",
    filesOpenFailed: "ファイルを開けませんでした。",
    nameAria: "セッション名",
    /**
     * Closes the view, never the conversation: the agent keeps running and the chat stays in the
     * sidebar. (It had a tooltip saying so; close buttons carry none since 2026-10-28.)
     */
    close: "閉じる",
    /** The same verb as a "…" menu item, where buddy mode puts it beside the window's own close. */
    closeInMenu: "チャットを閉じる",
    merge: "マージ",
    discard: "破棄",
    /** What a refused Discard says, above the notice that carries the daemon's own reason. */
    discardFailed: "ワークツリーは削除されませんでした",
    openReview: "レビューを開く",
    /** Why the button is dead for a reader whose role is read-only. Names the way out of it. */
    doneObserver: "セッションを整理できるのは共同作業者のみです。オーナーにこのマシンへの書き込み権限を依頼してください。",
    /**
     * Why marking is refused while the agent is working. Says what to do rather than only what
     * failed, and does not appear in the other direction: clearing `done` on a running session is
     * allowed, because that is the recovery path when a filed conversation gets awakened.
     */
    doneRunning: "このセッションは実行中です。ターンの終了を待つか停止してから整理してください。",
    /** The plugins menu's icon button, and its title. */
    plugins: "プラグイン",
    /** The menu with nothing to open: the bundled plugins are all off for this machine. */
    pluginsNone: "このマシンで有効なプラグインはありません。",
    /** The menu's last item: the Plugins section of this machine's settings page. */
    managePlugins: "プラグインを管理…",
  },

  /**
   * The Desktop Pet's speech bubble, one line per mood the host reports
   * (`plugins/desktopPetBridge.ts`). `working` reuses the `agent` verbs; `idle` says nothing.
   */
  pet: {
    waiting: "あなたの承認を待っています",
    error: "問題が発生しました",
    sleeping: "すやすや…",
    done: "完了！",
    /** The hide button inside the pet's frame; hiding is undone from the plugins menu. */
    hide: "ペットを非表示",
  },

  threeDPreviewer: {
    title: "PBR モデル",
    empty: "このワークスペースに .glb、.gltf、.fbx ファイルはありません。",
    refresh: "更新",
    loading: "読み込み中…",
    truncated: "スキャンが途中で終了したため、一部のファイルが表示されていない可能性があります。",
    tooLarge: "このモデルはビューアーの読み込み上限（1 ファイルあたり 32 MiB）を超えています。",
    unsupported: "このモデルには、ビューアーに含まれていないデコーダーが必要です",
    noWorkspace: "このセッションには、モデルを読み取れる稼働中のワークスペースがありません。",
    unreadable: "ワークスペースの一覧を取得できませんでした。",
  },

  archivedSessionView: {
    failureNoServer:
      "このアーカイブは、参加していないサーバーにあります。サイドバーの隅から参加して、再度開いてください。",
    failureNoKey: "このアーカイブの暗号化に使われた鍵にあなたの鍵はありません。あなたには共有されていません。",
    failureNoUnwrapSecret:
      "アーカイブの鍵を復号できる秘密情報がありません。組織が復旧を設定している場合は、以下の手続きで取得できます。",
    failureDecryptFailed:
      "アーカイブの内容を復号できませんでした。チャンクが破損しているか、このバージョンでは読めない形式で書き込まれています。",
    failureFetchFailed: "アーカイブの暗号化チャンクをリレーからダウンロードできませんでした。",
    failureMachineKeyMismatch:
      "アーカイブの署名鍵が、このマシンにピン留めされた鍵と一致しません。安全のため開くのを中止しました。",
    failureDigestMismatch:
      "アーカイブのチャンクが SHA-256 整合性検証に失敗しました。データが改ざんまたは破損している可能性があります。",
    modeRawBanner:
      "平文アーカイブ — リレー上に暗号化されずに保存されています。サーバー運営者とワークスペース所有者はこの会話ログを閲覧できます。",
    modeMixedBanner:
      "混在アーカイブ — 暗号化が有効になる前のチャンクは平文で保存されています。サーバー運営者とワークスペース所有者はその部分を閲覧できます。",
    modeEncryptedBadge: "エンドツーエンド暗号化アーカイブ",
    statusPartialBanner:
      "不完全なアーカイブ — このセッションのアーカイブは完了前に中断されました（元のマシンが廃止または削除された場合など）。",
    deleteArchive: "アーカイブを削除",
    deleteArchiveConfirmTitle: "このアーカイブ済みセッションを削除しますか？",
    deleteArchiveConfirmBody:
      "アーカイブの記録とリレー上のすべての会話ログチャンクが完全に削除されます。この操作は元に戻せません。",
    deleteArchiveConfirmCta: "完全に削除",
    deleteArchiveCancel: "キャンセル",
    deletingArchive: "削除中…",
    forkArchive: "セッションを分岐",
    failureNoReader:
      "このアーカイブは保持されており、破損もしていません。ただし、ここには {{vendor}} の会話ログリーダーがなく、代わりに表示できる汎用 CADRE 会話ログも含まれていません。別のベンダーのパーサーでは開きません。{{vendor}} のリーダーをインストールして、再度開いてください。",
    failureProjectionPartial:
      "アーカイブ内の汎用会話ログは、セッションの一部から再構築されました。最も古い {{omitted}} 件のイベントは含まれていません。",
    exportAtif: "ATIF としてエクスポート",
    exportAtifNote: "この履歴と画像を復号したコピーとして保存します。ATIF ツールで読み取れます。",
    exportAtifFailed: "このアーカイブを ATIF としてエクスポートできませんでした。",
    mediaMissing_one:
      "このセッションの画像またはファイル {{count}} 件がアーカイブにありません。会話内の該当箇所に印を付けています。",
    mediaMissing_other:
      "このセッションの画像またはファイル {{count}} 件がアーカイブにありません。会話内の該当箇所に印を付けています。",
    seamNote:
      "この線より前の履歴は読み込まれていません。このページには全 {{total}} のうち最後の {{size}} が含まれます。",
    seamRewindCaveat:
      "これより前に編集して再送されたプロンプトは、複数の版として表示されることがあります。",
    seamAtCapacity: "このページでは、このアーカイブをこれ以上読み込めません。",
    loadEarlier: "前の履歴を読み込む",
    loadingEarlier: "前の履歴を読み込み中…",
    unitBytes: "バイト",
    unitKb: "KB",
    unitMb: "MB",
    loading: "アーカイブを読み込み中…",
    cannotOpen: "このアーカイブを開けません",
    recoverWithOrgKey: "組織の鍵で復旧",
  },

  sessionViewSwitch: {
    groupAria: "セッションの表示",
    chat: "チャット",
    terminal: "ターミナル",
    diff: "差分",
  },

  leaseCountdown: {
    aria: "ターンのリース",
  },

  forkSessionDialog: {
    title: "アーカイブ済みセッションから分岐",
    closeAria: "セッションの分岐を閉じる",
    targetMachineLabel: "対象マシン",
    targetMachineAria: "対象マシン",
    noMachines: "マシンがありません",
    machineOffline: "{{name}}（オフライン）",
    cwdLabel: "作業ディレクトリ",
    cwdAria: "分岐先の作業ディレクトリ",
    forking: "分岐中",
    fork: "分岐",
    forkRequested: "分岐を要求しました: {{sessionId}}",
  },

  sessionList: {
    untitled: "無題のセッション",
    noProject: "プロジェクト外",
    justNow: "たった今",
    minutesAgo: "{{count}} 分前",
    hoursAgo: "{{count}} 時間前",
    daysAgo: "{{count}} 日前",
  },

  turn: {
    expired: "期限切れ",
    secondsLeft: "残り {{count}} 秒",
    minutesLeft: "残り {{count}} 分",
  },

  /**
   * The pinned strip above the composer: what the agent is doing, and the plan / sub-agent board.
   *
   * Deliberately **not** reusing `sessionPanel.activityAria` / `activityBusy` / `activityIdle`,
   * which look like they would fit and do not: those three describe the *terminal* activity dot in
   * PTY mode, they are selected on by the PTY tests, and one editorial change would then govern two
   * unrelated surfaces.
   *
   * Each verb is its own key rather than a `{{verb}}` interpolation. A verb phrase cannot be
   * translated on its own -- "Reading" and "Running" inflect differently in most languages, and
   * several need the object before the verb -- so the whole sentence is the unit, per the module
   * note above.
   */
  /**
   * The question card. Kept apart from `permissionPrompt` because the two surfaces mean different
   * things and a translator handed one set of strings should not have to infer which.
   */
  question: {
    /** `{{tool}}` is the vendor's own tool name (`AskUserQuestion`), which is never translated. */
    title: "{{tool}} からの質問",
    /** The label above a question's free-text alternative to the offered options. */
    other: "その他（回答を入力）",
    /** The card's single free-text box, for anything that qualifies the choices. */
    notes: "エージェントへの補足（任意）",
    /**
     * A question kind this build cannot render — the wire's `kind` is an open enum, so a newer
     * agent can ask in a shape this client has never seen. Never a dropped event.
     */
    unknownKind: "CADRE はこの種類の質問を表示できません。補足欄で回答するか、スキップしてください。",
    send: "回答を送信",
    sending: "送信中…",
    /** Deliberately not "Ignore": it tells the agent to go on without you, which is an act. */
    skip: "スキップ",
    /** As with an approval, the outcome and the person are one sentence. */
    answeredBy: "{{name}} が回答済み",
    skippedBy: "{{name}} がスキップ済み",
    /** Never phrased as an answer - nobody gave one. `{{reason}}` travels verbatim. */
    withdrawn: "取り下げられました — {{reason}}",
    /** Above the composer, which is inert until the question is dealt with. */
    composerBlocked: "入力する前に、上の質問に回答するかスキップしてください。",
  },
  agent: {
    activityAria: "エージェントの動作状況",
    reading: "{{target}} を読み取り中…",
    editing: "{{target}} を編集中…",
    writing: "{{target}} を書き込み中…",
    running: "{{target}} を実行中…",
    searching: "{{target}} を検索中…",
    fetching: "{{target}} を取得中…",
    delegating: "{{target}} を委任中…",
    planning: "計画中…",
    thinking: "思考中…",
    working: "作業中…",
    /** The same ten again with nothing to name -- an in-flight call whose input carried no target. */
    readingBare: "読み取り中…",
    editingBare: "編集中…",
    writingBare: "書き込み中…",
    runningBare: "実行中…",
    searchingBare: "検索中…",
    fetchingBare: "取得中…",
    delegatingBare: "委任中…",
    waiting: "あなたの応答待ち",
    /*
     * The interrupt's accessible name, and it *has* to start with the visible text. The control
     * reads `esc to interrupt`, so a name of "Stop the agent" alone would break WCAG 2.5.3 (Label
     * in Name): a speech-input user saying what they can see would miss it. Hence the hint first
     * and the action after it, interpolated rather than concatenated in the component, because the
     * comma between them is punctuation and punctuation is per-locale.
     */
    stopAria: "{{hint}}、エージェントを停止",
    stopHint: "esc で中断",
    /*
     * The stalled-step notice (#1396). `{{minutes}}` is a whole number of minutes, `{{step}}` the
     * activity line's own phrase (`Running sleep…`), and `{{tool}}` the vendor's tool name, untranslated.
     */
    noProgress: "{{minutes}} 分間進行がありません",
    stalledAria: "停止しているステップ",
    stalled: "{{step}} は {{minutes}} 分間進行していません。",
    stalledAfter: "{{tool}} の呼び出し完了から {{minutes}} 分間、動作がありません。",
    stalledIdle: "{{minutes}} 分間、動作がありません。",
    stalledHint: "エージェントが停止している可能性があります。「中断して続行」は、このステップを停止して続行を依頼します。",
    stalledHintPty: "エージェントが停止している可能性があります。「中断」でこのステップを停止してから、次の指示を入力してください。",
    interruptAndContinue: "中断して続行",
    interruptOnly: "中断",
    interrupting: "中断中…",
    keepWaiting: "待ち続ける",
    /** Sent to the agent as the person's own message, so it is in their language. */
    continuePrompt:
      "前のステップが {{minutes}} 分間進行しなかったため、中断しました。中断したところから作業を続けてください。そのステップの結果がまだ必要な場合は、再実行する前に実際には完了していないか確認してください。",
    boardAria: "計画とサブエージェント",
    boardExpand: "計画とサブエージェントを表示",
    boardCollapse: "計画とサブエージェントを非表示",
    boardPlan: "計画 {{done}}/{{total}}",
    boardPlanCleared: "計画をクリアしました",
    // A plan task's state, said to a screen reader beside the drawn [x] / [~] / [ ] mark.
    planTaskDone: "完了:",
    planTaskRunning: "進行中:",
    planTaskPending: "未着手:",
    planTaskUnknown: "状態不明:",
    boardNoPlan: "計画なし",
    boardAgentsRunning_one: "{{count}} エージェントが実行中",
    boardAgentsRunning_other: "{{count}} エージェントが実行中",
    boardAgentsDone_one: "{{count}} エージェントが完了",
    boardAgentsDone_other: "{{count}} エージェントが完了",
    agentRunning: "実行中",
    agentDone: "完了",
    agentFailed: "失敗",
  },

  /**
   * The agent's own subagents, as sessions of their own (`SubagentStrip`, the previewer's empty
   * page, the child pane). `agent.board*` describes the same delegations as the parent's tool
   * calls; these describe them as things you can open. Vendor names are product names, untranslated.
   */
  /** The row under the chat while the agent is using this machine's screen (`ScreenControl.tsx`). */
  screenControl: {
    /** `{{tool}}` is the computer-use tool running, e.g. `click`. */
    active: "このマシンの画面を操作中 — {{tool}}",
  },
  /**
   * The background-tasks row under the chat (#1387, `BackgroundTasks.tsx`): background shells and
   * plugin jobs such as an image generation. `{{summary}}` is the joined counts, `{{status}}` one of
   * the status words below.
   */
  backgroundTasks: {
    heading: "バックグラウンドタスク: {{summary}}",
    count: "{{status}} {{count}} 件",
    queued: "待機列内",
    running: "実行中",
    stuck: "停止中",
    failed: "失敗",
    done: "完了",
    cancelled: "キャンセル済み",
    kindShell: "シェル",
    kindJob: "ジョブ",
    /** After a stuck job: how long since anything was heard of it. */
    quietFor: "{{minutes}} 分間更新がありません",
  },
  subagents: {
    aria: "このチャットのサブエージェント",
    running_one: "{{count}} サブエージェントが実行中",
    running_other: "{{count}} サブエージェントが実行中",
    open: "{{title}} を開く",
    statusRunning: "実行中",
    statusEnded: "終了",
    statusError: "失敗",
    /** The previewer's list: every subagent of the active chat, running or not. */
    allTitle: "「{{title}}」のサブエージェント",
    /**
     * What a child's pane ends in, in place of the composer. It states what the pane is, why it is
     * read-only, and - as a link - where to go instead; the vendor is a product name.
     */
    readOnlyAria: "サブエージェント、読み取り専用",
    readOnly:
      "{{vendor}} が自身で開始したサブエージェントです。実行中のサブエージェントに {{vendor}} の外から送信できないため、ここでは読み取り専用です。親チャットから指示してください:",
    openParent: "「{{title}}」を開く",
    /** The per-turn list after a turn that delegated, and its rows. */
    turnAria: "このターンで実行したサブエージェント",
    turnHeading_one: "サブエージェント（{{count}}）",
    turnHeading_other: "サブエージェント（{{count}}）",
    turnCollapse: "折りたたむ",
    turnExpand_one: "{{count}} サブエージェントを表示",
    turnExpand_other: "{{count}} サブエージェントを表示",
    stop: "停止",
    stopAria: "このサブエージェントを停止",
    background: "バックグラウンドへ移動",
    backgroundAria: "このサブエージェントをバックグラウンドに移し、親のターンが完了を待たずに続行できるようにする",
    waiting_one: "{{count}} バックグラウンドエージェントの完了待ち",
    waiting_other: "{{count}} バックグラウンドエージェントの完了待ち",
    statusCompleted: "完了",
    statusCancelled: "キャンセル済み",
    /** The action on a subagent's row, on its tool row, and in the list: opens its tab beside the chat. */
    openInPanel: "開く",
    openInPanelAria: "サブエージェント「{{title}}」をパネルで開く",
    notFound: "会話ログがまだ見つからないため、開けません",
    /** A subagent tab's header: which chat started it, then its type and what it was asked. */
    headerOf: "親チャット",
    headerAria: "サブエージェントの詳細",
    refresh: "更新",
    refreshAria: "このサブエージェントの会話ログを再読み込み",
    /**
     * #999: the header's way to steer a subagent - nothing outside the agent can send to it, so this
     * drafts a message in the parent chat's composer, addressed to it, for the reader to edit and
     * send. It never sends by itself. The reasons say why it is off, in `readOnly`'s terms.
     */
    askParent: "親に依頼",
    askParentAria: "親チャットに、このサブエージェントへの送信を依頼します。親の入力欄に下書きを作成し、あなたが送信するまで送られません",
    askParentEnded: "親チャットは終了したため、このサブエージェントに送信できるエージェントはいません。",
    askParentOccupied: "CADRE 外の別のプログラムが親チャットを実行しているため、ここでは読み取り専用です。",
    askParentObserver: "親チャットでは閲覧者のため、入力できません。オーナーに共同作業者への変更を依頼できます。",
    /**
     * The draft itself, one whole sentence per case so each language orders its own words.
     * `{{name}}` and `{{id}}` are the subagent's as the parent's agent knows it; `{{tool}}` is the
     * vendor's tool for it (Claude's `SendMessage`, Codex's `send_input`) and is not translated.
     */
    askParentDraft: "{{tool}} を使い、サブエージェント {{name}}（id: {{id}}）に次のメッセージを送信してください:",
    askParentDraftNoTool: "サブエージェント {{name}}（id: {{id}}）に次のメッセージを送信してください:",
    /** Direct input to a subagent that advertises `canInput: true` (#999). */
    inputPlaceholder: "このサブエージェントにメッセージを送信…",
    inputAria: "このサブエージェントに直接メッセージを送る",
    inputSend: "送信",
  },

  /**
   * The agent's background shells — `Bash` calls Claude ran on without waiting — as rows on the
   * board and the running strip, and as a pane of their own beside the chat (`ShellPanel`). See
   * `docs/superpowers/specs/2026-09-07-claude-shells-design.md`.
   */
  shells: {
    /*
     * No `boardRunning` counterpart: a running shell belongs to the strip, and the board draws only
     * what the strip does not (`stripOwnsShellRow`), so every shell the board still lists has ended.
     */
    boardDone_one: "{{count}} シェルが完了",
    boardDone_other: "{{count}} シェルが完了",
    running_one: "{{count}} シェルが実行中",
    running_other: "{{count}} シェルが実行中",
    open: "シェル「{{title}}」を開く",
    statusRunning: "実行中",
    statusDone: "完了",
    statusFailed: "失敗",
    exitCode: "終了コード {{code}}",
    /** The pane's header line under the label: the command, then how long it has run or how it ended. */
    startedAgo: "{{when}} に開始",
    /** What the pane says when nothing has been printed yet. */
    empty: "出力はまだありません。",
    /** The daemon's reply carried an error: the file is not where Claude writes it on that machine. */
    unavailable: "このマシンでは出力を利用できません: {{reason}}",
    /** A pane opened for a task the parent's transcript no longer describes (e.g. an older page). */
    unknown: "このシェルはチャットの会話ログにありません。",
    readOnlyAria: "バックグラウンドシェル、読み取り専用",
    readOnly:
      "{{vendor}} がバックグラウンドで実行したコマンドです。開始したエージェントが操作するため、ここでは読み取り専用です。チャットから指示してください:",
    paneTitle: "シェル: {{title}}",
  },

  /**
   * Standing automation — a loop, and later a goal. Its own section rather than a member of `agent`
   * above, because it is not the agent's: `agent.board*` describes what the model decided to do, and
   * this describes a standing instruction somebody gave the session.
   */
  automation: {
    durationMinutesOnly: "{{minutes}} 分",
    durationHoursOnly: "{{hours}} 時間",
    loopAria: "セッションのループ",
    every: "{{duration}} ごと",
    /** Dynamic mode before the agent has chosen a delay: it fires as soon as the session is idle. */
    selfPaced: "自律ペース",
    selfPacedEvery: "自律ペース、次回まで {{duration}}",
    fired_one: "{{count}} 回実行",
    fired_other: "{{count}} 回実行",
    firedOf: "{{count}}/{{max}} 回実行",
    /**
     * No leading `·`: the caller joins this into a `·`-separated line (`AutomationSection`). The
     * strip used to lay these out as separate flex items, so the separator had to be part of the
     * string; folding them into one line made it a doubled `· ·`, which is what the first cut of
     * that line printed.
     */
    setBy: "{{who}} が設定",
    pause: "ループを一時停止",
    resume: "ループを再開",
    stop: "ループを停止",
  },

  /**
   * The session's MCP servers: the one-line strip above the composer and the column it opens.
   * Read-only in this cut — every string describes what a vendor reported, none offers to change it.
   */
  mcp: {
    /** The strip's whole sentence when nothing is wrong. */
    connected_one: "{{count}} MCP サーバーに接続済み",
    connected_other: "{{count}} MCP サーバーに接続済み",
    /** Appended when some are not: `2 MCP servers connected · 1 failed`. */
    broken_one: "{{count}} 件失敗",
    broken_other: "{{count}} 件失敗",
    pending_one: "{{count}} 件起動中",
    pending_other: "{{count}} 件起動中",
    /** Nothing connected yet and nothing broken — everything still starting. */
    noneYet: "接続済みの MCP サーバーはありません",
    open: "MCP サーバーを表示",
    paneTitle: "MCP サーバー",
    /** No session in front of the column. */
    noSession: "セッションを開くと、その MCP サーバーを表示できます。",
    /** A session the vendor has said nothing about — PTY mode, an older daemon, a mirror. */
    unknown: "このセッションは MCP サーバーを報告していません。",
    unknownHint: "Claude は SDK モードの起動時に報告します。ターミナルモードやミラーセッションでは報告しません。",
    /** The vendor said: none. */
    none: "このセッションに MCP サーバーはありません。",
    statusConnected: "接続済み",
    statusPending: "起動中",
    statusFailed: "失敗",
    statusNeedsAuth: "サインインが必要",
    statusDisabled: "無効",
    originSession: "このセッション",
    originVendor: "マシン設定",
    tools_one: "{{count}} ツール",
    tools_other: "{{count}} ツール",
    readOnly: "サーバーはセッションの開始元で設定されます。",
    /**
     * The per-row control, which is two different acts wearing one place on the card.
     *
     * `refresh` re-asks the vendor and changes nothing about a server that is down; `reconnect`
     * restarts the agent, which is the only thing that brings one back. Which one a row offers is
     * decided by the vendor (`vendorCanRequeryMcp`), so the two are never both on screen for the
     * same session — and they are separate strings because promising a reconnect and performing a
     * re-query is the exact confusion this control has to avoid.
     */
    refreshAria: "{{name}} を更新",
    /** Says out loud that the vendor call is roster-wide, so the row spinner is not a lie. */
    refreshHint: "エージェントに MCP サーバーを再度問い合わせます。一覧全体を再確認します。",
    reconnectAria: "{{name}} を再接続",
    reconnectHint: "エージェントを再起動して MCP サーバーを再接続します。",
    /** The confirmation in front of a restart. §4.2: a restart is never silent. */
    restartTitle: "エージェントを再起動しますか？",
    restartBody:
      "{{name}} を再接続するには、エージェントの再起動が必要です。会話は保持され、会話ログ、目標、キューはすべて残ります。",
    restartConfirm: "再起動",
    restartCancel: "キャンセル",
    /** Shown on the row while a refresh is in flight and no new roster has arrived yet. */
    refreshing: "確認中…",
  },

  /**
   * The approval-gate picker, on **both** composers — shared deliberately, unlike the model copy
   * beside it.
   *
   * The model pill's strings are duplicated between the new-chat card and a live session because
   * the two surfaces answer different questions there (one picks a model, the other changes one).
   * This control asks the same question in both places, in the same words, about the same three
   * states — and a session's safety posture reading differently depending on which composer you
   * happen to be looking at is exactly the confusion the field exists to prevent.
   */
  permissions: {
    aria: "この会話の承認",
    /** The pill's own text: short, because it sits in a toolbar beside three other pills. */
    /* Codex desktop's names for the same three postures (owner, 2026-10-24), for both vendors. */
    ask: "承認を求める",
    auto: "代理で承認",
    bypass: "フルアクセス",
    plan: "計画のみ",
    /**
     * The menu row's second line — what the mode actually does, in the terms a person is deciding
     * in. `SelectItem`'s `description` prop puts these under the label without repeating them on
     * the closed pill.
     *
     * `bypassDetail` names the cost rather than the benefit, and names it in the second person.
     * "Runs every tool without asking" is what the setting *is*; "you will not be asked again" is
     * what it will feel like at 2am, and that is the sentence worth reading before clicking.
     */
    askDetail: "すべてのツール呼び出しで、人による許可を待ちます。既定の設定です。",
    autoDetail: "エージェント内のレビュアーが安全と判断した操作を承認します。それ以外のみ、あなたに確認します。",
    bypassDetail: "すべてのツール呼び出しを直ちに実行します。あなたを含め、誰にも確認しません。",
    planDetail: "エージェントは実行せず、計画を作成します。",
    /** Why a row is dead, said on the row rather than after the click. */
    planUnsupported: "{{vendor}} には計画モードがありません。",
    autoUnsupported: "{{vendor}} には代理で承認するレビュアーがありません。",
    ownerOnly: "承認を無効にできるのは、この会話のオーナーのみです。",
    /** The pill's tooltip while the gate is off, so the state has a sentence and not just a colour. */
    bypassWhy: "この会話では承認が無効です。すべてのツール呼び出しを確認なしで実行します。",
    /** The pill's tooltip under "Approve for me": some requests are approved without a person. */
    autoWhy: "レビュアーが安全と判断した要求を承認します。それ以外のみ、あなたに確認します。",
    /** A mode a newer daemon reported that this build cannot name. Preserved rather than guessed. */
    unknown: "不明（{{mode}}）",
    unknownDetail: "このセッションは、このバージョンの CADRE が対応していないモードです。",
  },
  transcript: {
    composedByPlugin: "プラグイン {{plugin}} が報告",
    composedByPluginUnnamed: "プラグインが報告（ID は未指定）",
    composedByGoal: "目標を続行するために自動作成",
    composedByLoop: "ループにより自動作成",
    composedAutomatically: "自動作成",
    /**
     * The header on a run of the model's reasoning. Deliberately *not* `agent.thinking`, which is
     * the live strip's present-tense `Thinking…` above the composer: this labels a run that has
     * already happened, it takes no ellipsis, and one editorial change should not move both.
     */
    thinking: "思考",
    /**
     * A tool call's status, said in words beside the dot that paints it.
     *
     * The dot is the visible signal and it is `aria-hidden`; these are what a reader who cannot see
     * colour gets instead, in an `sr-only` span. The block they replaced said `[ok]` and `[error]`
     * in the transcript itself, so dropping the words entirely would have made colour the only
     * honest signal — which is the one cue that reader does not get.
     */
    /**
     * The transcript has not arrived yet, shown *instead of an empty scroll box* — which is what
     * this state used to be, and what was reported as "opening a session shows a white screen".
     *
     * A sentence about the conversation rather than about a request: three things deliver a
     * transcript (the replay ring, `session.history` pages, live events) and the reader does not
     * care which of them is late.
     */
    loading: "この会話を読み込み中…",
    openDelayed: "会話履歴の読み込みに時間がかかっています。",
    retryOpen: "再試行",
    toolOk: "成功",
    toolFailed: "失敗",
    toolRunning: "実行中",
    /**
     * The four things a file link can say, and each is a different fact.
     *
     * `fileOutside` is the one that carries weight: opening files from a chat is not scoped to the
     * project (see the spec's deferred permission decision), so a file that is somewhere else has to
     * *say* it is somewhere else. Naming the folder and the machine is the whole point - "outside
     * this project" alone would leave the reader knowing less than the path already told them.
     */
    fileOpen: "{{path}} を開く",
    fileOutside: "このプロジェクト外 — {{machine}} の {{folder}}",
    fileMissing: "{{machine}} に見つかりません",
    fileOpenFailed: "このファイルを開けませんでした: {{reason}}",
    /**
     * The floating toolbar on a file link or a file tile (#1378, #1379, #1386). "Show in folder"
     * rather than "Explorer" or "Finder", because one string serves every desktop.
     */
    fileActions: "{{name}} の操作",
    fileActionOpenInCadre: "Cadre で開く",
    fileActionReveal: "フォルダーに表示",
    fileActionOpenDefault: "既定のアプリで開く",
    fileActionCopyPath: "パスをコピー",
    fileActionCopied: "パスをコピーしました",
    fileActionCopyFailed: "パスをコピーできませんでした",
    /** Why the two native actions are greyed out: the file is on a machine this window is not on. */
    fileActionNotLocal: "{{machine}} はこのコンピューターではないため、ここからは開けません。そちらのマシンで操作してください。",
    /** The same pair while the window is connected through a server: even this computer's daemon refuses a relay caller. */
    fileActionViaServer: "ローカルモードのみ対応しています。サーバー経由では、他のアプリでファイルを開けません",
    fileRunTitle: "{{name}} を実行しますか？",
    fileRunBody:
      "{{name}} を既定のプログラムで開くと、あなたの権限で実行され、あなたがアクセスできるすべてのものにアクセスできます。このファイルを信頼できる場合のみ続行してください。",
    fileRunConfirm: "実行する",
    fileRunReveal: "代わりにフォルダーに表示",
    fileRunCancel: "キャンセル",
    agentSpeaker: "エージェント",
    /**
     * A person's turn when nobody could establish who wrote it. Never the role noun "Human": a turn
     * is headed by who wrote it ("You" in local mode, a user name over a relay), and where that is
     * unknown this says so. See `humanSpeaker`.
     */
    unnamedSpeaker: "不明なユーザー",
    you: "あなた",
    viewportAria: "会話ログ",
    /**
     * The seam at the top of a live transcript. Deliberately **not**
     * `archivedSessionView.seamNote`: that one names how many bytes of how many the page holds, which
     * a live read has no total for, and it addresses a reader who has to press a button. Here the
     * scroll *is* the request, so this says what is above the line and stops.
     */
    seamNote: "この線より前に履歴があります。上にスクロールすると、さらに読み込めます。",
    /**
     * The one thing a marker cannot fix, on the one vendor it applies to. Same residual as
     * `archivedSessionView.seamRewindCaveat` and worded for the same reason, but its own key: these
     * are two surfaces, and one editorial change to the archive bar should not silently move this.
     */
    seamRewindCaveat:
      "この線より上で編集して再送されたプロンプトは、複数の版として表示されることがあります。",
    announcement: "{{speaker}}: {{words}}",
    composerReadOnly: "このセッションにはここから入力できません。",
    messageAria: "メッセージ",
    showMore: "さらに表示",
    showLess: "折りたたむ",
    placeholder: "メッセージを入力…",
    sendAria: "メッセージを送信",
    attachAria: "ファイルを添付",
    videoPreview: "{{name}}をプレビュー",
    videoPreviewUnavailable: "このブラウザーでは動画をプレビューできません。ファイルは引き続き送信できます。",
    videoSource: "出典：{{name}} · {{bytes}}バイト · ユーザーが提供したファイル",
    videoPathOnly: "ファイルパスとして送信します。ネイティブの動画入力やフレームは送信しません。エージェントによる解析にはツールが必要です。",
    /**
     * The model picker on the composer's footer row. `spawn.draft.model*` says the same words for
     * the new-chat card and is deliberately *not* reused: these belong to a live session, the
     * disabled states below have no counterpart there, and a shared key would tie the two surfaces'
     * copy together for no reason beyond their both containing the word "model".
     */
    modelAria: "次のメッセージのモデル",
    modelPlaceholder: "モデル",
    /**
     * The dead provider pill beside the model picker.
     *
     * Names what it shows rather than what it would do, because it does nothing: the provider is
     * fixed when the session is spawned. `providerWhy` is the tooltip that says so — a disabled
     * control with no explanation is how a reader concludes the app is broken.
     *
     * The vendor ids themselves (`claude`, `codex`) are not translated: they are proper nouns, the
     * same ones the new-chat card shows, and the same ones on the wire.
     */
    providerAria: "このセッションを実行するプロバイダー",
    providerPlaceholder: "プロバイダー",
    providerWhy: "プロバイダーはセッション開始時に選択され、ここでは変更できません。",
    /**
     * Why the picker is dead, as the trigger's own description - one sentence per cause the daemon
     * would refuse for, said *before* the click rather than as a refusal in the scrollback
     * afterwards.
     *
     * `{{vendor}}` is the vendor as a person writes it (`Claude`, `Codex`), never the wire enum.
     */
    modelBusyWhy: "現在のターンが終了してからモデルを変更してください。",
    /**
     * Beside the model picker while a model chosen mid-turn waits for the running turn to end
     * (#1418). The daemon's word (`SessionSummary.pendingModel`), not the click's.
     */
    modelNextTurn: "次のターンから適用",
    modelNextTurnWhy: "次のターンから {{model}} を使用します。進行中の返信は現在のモデルを使用し続けます。",
    modelVendorWhy: "{{vendor}} では、モデルを変更するにはエージェントの再起動が必要です。",
    modelUnavailableWhy: "このセッションにはここから入力できません。",
    /**
     * The id under a model's name in the menu, on **both** composers — shared for the same reason
     * the 1M switch's keys below are: one component draws the line, and two copies of these three
     * sentences would be two places to keep one product decision.
     *
     * They are worded as facts about a **list**, never as predictions about a turn. `/v1/models`
     * names complete ids, so an alias like `opus` is missing from it by construction and is not
     * thereby broken; and `set_model` answers success for ids no vendor serves, so no copy here may
     * imply an id has been validated. Compare `machine.providers.models.notValidated`.
     *
     * `{{endpoint}}` is the base URL the machine's active profile names, already redacted by the
     * daemon. `{{sent}}` is the advertised string a spawn carries, which differs from the listed id
     * whenever the vendor offered a pointer (`sonnet`) for a snapshot (`claude-sonnet-5`).
     */
    modelIdListed: "{{endpoint}} の一覧に掲載",
    modelIdListedAs: "{{endpoint}} の一覧に掲載、{{sent}} として送信",
    modelIdUnlisted: "{{endpoint}} の一覧にない ID",
    /** Stands in for a profile that stores discovered ids without naming the endpoint they came from. */
    modelIdEndpoint: "エンドポイント",
    /** The 1M switch on a model row. `{{model}}` is the model's own name. */
    longContextFor: "{{model}}、1M コンテキスト",
    /** The fixed 1M mark on a model the CLI offers only with 1M context. */
    longContextOnly: "このモデルは 1M コンテキストのみで提供されます",
    /** After the model's name on the closed pill, when it runs with 1M context. */
    longContextPill: "{{model}} · 1M",
    /** Read out on a model row with a 1M switch, for keyboard users. */
    longContextOffHint: "1M コンテキストを利用可能: 右矢印キーで有効化",
    longContextOnHint: "1M コンテキスト使用中: 左矢印キーで無効化",
    /**
     * The 1M-context switch beside the picker, on **both** composers - the new-chat card reads these
     * keys too, unlike the `model*` ones above, because the control is one component and a second
     * copy of its three sentences would be two places to keep one product decision.
     *
     * `{{model}}` is the model's own label as the machine advertised it, never translated.
     */
    longContextLabel: "1M コンテキスト",
    longContextDefaultWhy: "「既定」ではエージェントがモデルを選び、そのモデルによってコンテキストウィンドウが決まります。",
    longContextUnsupportedWhy: "{{model}} に 1M コンテキストの選択肢はありません。",
    longContextLockedWhy: "{{model}} は 1M コンテキストのモデルのため、無効にできません。",
    /**
     * A rebind, as the one grey line `BindingChangedPart` centres between the turns.
     *
     * Three sentences rather than one with a branch inside it, because the three say genuinely
     * different things: a model changed in place, the session moved to another mode (`pty`), or the
     * agent process was tossed and started again. `{{target}}` is the machine's own name for what
     * it runs now - a model id, or a mode - and is never translated.
     */
    bindingSwitchedModel: "モデルを {{target}} に切り替えました",
    bindingSwitched: "{{target}} に切り替えました",
    bindingRestarted: "{{target}} で再起動しました",
    /**
     * The same three, with the person who did it — and whole sentences rather than an actor glued
     * onto the front of the ones above, because a translator needs the sentence: Chinese puts the
     * subject and the verb together in a way no interpolated prefix can express.
     *
     * **A name, never "You".** A shared machine's scrollback is one set of bytes read by several
     * people, so "You switched the model" would render differently for each of them and two readers
     * discussing the same line would be discussing two different sentences. It is also what the
     * approval line one row away already does.
     *
     * `{{who}}` is a display name the daemon resolved, never an id — see `CadreBindingChangedData`,
     * which drops the actor rather than putting `u-1` into prose.
     */
    bindingSwitchedModelBy: "{{who}} がモデルを {{target}} に切り替えました",
    bindingSwitchedBy: "{{who}} が {{target}} に切り替えました",
    bindingRestartedBy: "{{who}} が {{target}} で再起動しました",
    /** The stand-in for a `binding_changed` that named neither a model nor a mode. */
    bindingUnnamed: "新しい接続先",
    /**
     * What the move gave up, appended to whichever line above it applies. Only ever present when
     * the transition actually dropped something: a reader who is told nothing was lost every time
     * stops reading the clause that matters.
     */
    bindingLost: "— {{lost}} が失われました",
    /**
     * The one day word a time separator uses: the turn that is one day old. Every other day is named
     * by `Intl` — a weekday inside the past week, a date beyond it, and nothing at all for today —
     * because a clock time, a weekday name and a date are not translatable strings and no catalog
     * can hold "4:12 PM" against "16:12". This is the one that genuinely is a word.
     */
    timeYesterday: "昨日",
    /**
     * Activity labels and severity names for the transcript's tool-style rows.
     *
     * # Why these are prose and not the vendor's own phase
     *
     * The row this whole group replaced was `[status] interrupted [Request interrupted by user]`: a
     * wire enum, followed by the same fact again in the vendor's punctuation, neither of them
     * written for a reader. A label fixes the first half and lets the payload move behind a
     * disclosure, because once the row says "Turn interrupted" nothing on the line needs the payload
     * to explain it. It is also the only way these rows can be translated at all — the same trade
     * `bindingSwitchedModel` above already makes.
     *
     * # What is deliberately *not* here
     *
     * A key per phase would be a catalog that grows on every vendor release, always one release
     * behind. These are the phases measured in the corpus; anything else is drawn as the vendor's own
     * word, and that is the honest rendering — the wire name is the string a reader can
     * search the vendor's source for, and an invented English sentence would be worse than useless.
     * See `levels.ts`'s `phaseLabelKey`.
     *
     * Severity names are translated for accessible labels and visible warning/error labels.
     */
    log: {
      level: { error: "エラー", warn: "警告", info: "情報", debug: "デバッグ", trace: "トレース" },
      /**
       * A person pressed escape. Its payload is the marker again (`[Request interrupted by user]`),
       * which is why `LABEL_SAYS_IT_ALL` drops the disclosure for this one row: a `▸` that opens onto
       * a paraphrase costs a click and teaches the reader to stop clicking.
       */
      interrupted: "ターンを中断しました",
      /** #1443: a message read mid-turn, at the agent's next tool call; the text follows. */
      steer: "{{name}} からの追加指示:",
      /** Codex's own compaction, whose payload is the whole handoff summary. */
      compacted: "コンテキストを圧縮しました",
      /** Claude's, where the payload is the model-written summary that replaced the history. */
      compactSummary: "要約を作成してコンテキストを圧縮しました",
      compactBoundary: "会話を圧縮しました",
      awaySummary: "セッションの要約",
      scheduledTask: "スケジュール済みタスクを実行しました",
      localCommand: "スラッシュコマンド",
      localCommandOutput: "コマンド出力",
      taskNotification: "バックグラウンドタスクからの報告",
      systemReminder: "挿入されたリマインダー",
      /**
       * The vendor's reply shape stopped matching what this build was written against. A warning
       * rather than an error because the driver continues by design — `version.rs` records why: we
       * cannot tell a breaking release from a patch release by its number.
       */
      wireDrift: "ベンダーの応答形式が変更されました",
      mcpSkipped: "一部の MCP サーバーは読み込まれませんでした",
      /**
       * The daemon will not write files for this session, because its working directory is too
       * broad to be a write root (#893). The daemon's own reason follows on the line.
       */
      fsWritesDisabled: "この作業ディレクトリではファイルへの書き込みが無効です。",
      cwdRelocated: "この会話は別のフォルダーで実行されています。",
      /**
       * Records the reader has *already been shown* are no longer part of the conversation. Nothing
       * else on screen retracts them, which is why this is a warning and not a note.
       */
      rewound: "会話を巻き戻しました",
      exited: "エージェントが終了しました",
      vendorVersion: "ベンダーのバージョン",
      vendorCommands: "ベンダーのコマンドを取得しました",
      apiError: "API エラー",
      init: "セッションを初期化しました",
      thinkingTokens: "思考",
      portableUnknownEvent: "このバージョンの CADRE では表示できないイベント",
      /**
       * **Why this chat view has no conversation in it** — and its retraction.
       *
       * `pty` mode has two channels: the terminal's bytes, and the vendor's own transcript, which is
       * the only source of structured events. When the second is missing or dead, chat is empty for
       * the life of the session while the terminal beside it looks perfectly healthy — which reads
       * as a broken app, and is the single hardest thing about this mode to diagnose from outside.
       *
       * The reason is interpolated rather than hidden behind the row's disclosure, because for this
       * row the payload *is* the message: dropping it is what defect #93 was. The `Bare` variants
       * exist because i18next leaves `{{reason}}` on screen when nothing is supplied, and a sentence
       * with braces in the middle reads as a typo.
       */
      structureLost:
        "このセッションのチャットには表示できる会話ログがありません。{{reason}} ターミナル表示では、エージェントのすべての動作を引き続き確認できます。",
      structureLostBare:
        "このセッションのチャットには表示できる会話ログがありません。ターミナル表示では、エージェントのすべての動作を引き続き確認できます。",
      structureBack: "チャットでこのセッションの会話ログを再び受信しています。{{reason}}",
      structureBackBare: "チャットでこのセッションの会話ログを再び受信しています。",
      /** The `raw_unknown_lines` debug hatch: the row is a raw payload end to end. */
      rawLine: "会話ログの生データ行",
      /**
       * The one row whose content is on the line rather than behind the disclosure. An error has
       * nothing to unfold, and making a reader click to find out what failed would be the worst
       * possible application of the rule that hides payloads.
       */
      error: "{{message}}",
      permissionRequest: "{{tool}} の許可が要求されました",
      /**
       * **A name, never "You".** A shared machine's scrollback is one set of bytes read by several
       * people, so "You approved" would render differently in each of their windows and two readers
       * discussing the same line would be discussing two different sentences. The same rule the
       * rebind lines above follow.
       */
      approvalAllowed: "{{who}} が {{request}} を承認しました",
      approvalDenied: "{{who}} が {{request}} を拒否しました",
      /** The scrollback record of a question, left after the card is gone. */
      questionAnswered: "{{who}} が {{request}} に回答しました",
      questionSkipped: "{{who}} が {{request}} をスキップしました",
      /**
       * A question that stopped being one without anybody answering it. Worded as a fact about the
       * *request* rather than about a person: the approval lines above name whoever decided, and
       * this must never look like it does.
       */
      withdrawn: "要求 {{request}} が取り下げられました: {{reason}}",
      /** An event kind newer than this build, or a payload that failed its own shape check. */
      unknownKind: "未対応のイベント: {{kind}}",
      usage: "コンテキスト {{used}}/{{size}} トークン",
    },
  },
  /**
   * A **round** — a prompt, plus everything the agent did answering it.
   *
   * The three `duration*` keys are separate from the two sentences that use them because a locale
   * needs to be able to change how a span is written without touching how it is introduced, and
   * because the unit boundaries are pinned by `elapsed.test.ts` against the numbers rather than
   * against the phrasing. `durationSeconds` takes `count` so a locale that inflects on it can;
   * the other two take named numbers, since neither has one number to pluralise on.
   */
  /**
   * A tool call's row and a run's group header (#1029). Codex's desktop wording: a past-tense verb
   * and the thing acted on ("Ran cargo test"), present tense while the call is in flight.
   *
   * The verb is a whole key per tool kind rather than one "{{verb}}" slot, because zh-CN orders
   * and inflects these differently. The target (a command, a path, a query) is untranslated model
   * output and is drawn beside the verb, never interpolated into it.
   */
  tool: {
    verb: {
      ran: "実行済み",
      read: "読み取り済み",
      viewed: "表示済み",
      edited: "編集済み",
      created: "作成済み",
      deleted: "削除済み",
      wrote: "書き込み済み",
      searched: "検索済み",
      searchedWeb: "ウェブを検索済み",
      fetched: "取得済み",
      called: "呼び出し済み",
      delegated: "エージェントを作成済み",
      used: "使用済み",
    },
    verbAttempted: {
      edited: "編集",
      created: "作成",
      deleted: "削除",
    },
    verbRunning: {
      ran: "実行中",
      read: "読み取り中",
      viewed: "表示中",
      edited: "編集中",
      created: "作成中",
      deleted: "削除中",
      wrote: "書き込み中",
      searched: "検索中",
      searchedWeb: "ウェブを検索中",
      fetched: "取得中",
      called: "呼び出し中",
      delegated: "エージェントを作成中",
      used: "使用中",
    },
    /** The card's title for a shell call. Every other card is titled with the vendor's tool name. */
    shell: "シェル",
    agentInput: "エージェントへの入力",
    arguments: "引数",
    cliOutput: "CLI 出力",
    openCommandPreview: "右側のパネルでコマンドを開く",
    runningCommand: "コマンドを実行中",
    ranCommand: "コマンドを実行しました",
    ranCommandIn: "コマンドを {{duration}} で実行しました",
    finished: "完了",
    combinedOutput: "このバッチのまとめた出力",
    sharedOutput: "このバッチのまとめた出力は、最初の操作に表示されます。",
    exitCode: "終了コード {{code}}",
    failed: "失敗",
    running: "実行中…",
    noOutput: "出力なし",
    /** Labels the scrollable output region for a screen reader. */
    output: "出力",
    input: "入力",
    showFullOutput: "出力全体を表示",
    showLessOutput: "表示を減らす",
    /**
     * The group header's fallback, when no reasoning is attached to the run. "commands" only when
     * every call in it ran a command; a mixed run is "tools".
     */
    ranCommands_one: "{{count}} コマンドを実行しました",
    ranCommandGroup: "コマンドを実行しました",
    ranCommands_other: "{{count}} コマンドを実行しました",
    runningCommands_one: "{{count}} コマンドを実行中",
    runningCommands_other: "{{count}} コマンドを実行中",
    usedTools_one: "{{count}} ツールを使用しました",
    usedTools_other: "{{count}} ツールを使用しました",
    usingTools_one: "{{count}} ツールを使用中",
    usingTools_other: "{{count}} ツールを使用中",
    /**
     * **A run's group header, summarised by what it did (#1094).** "Ran 3 commands" when the burst
     * was all shell, "Edited 2 files" when it was all edits, and a joined list when it mixed: "Ran 3
     * commands, edited 2 files", largest first.
     *
     * Keyed on the same verb each call's own row shows (`verb` above), so a header never names the work
     * differently from the rows under it. A verb that acts on files counts **files**, not calls: two
     * edits to one file are "Edited 1 file". The four blocks are the two tenses, each with a **clause**
     * twin:
     *
     * - `summary` — every call finished; `summaryRunning` — at least one still in flight.
     * - `…Clause` — the same phrase for every position but the first, lower-cased. Not cosmetic in
     *   English: "Ran 3 commands, edited 2 files" is a sentence, "Ran 3 commands, Edited 2 files" is
     *   not. A locale with no case (zh-CN) repeats its own text rather than leaving a key missing.
     *
     * The count goes through i18next rather than being concatenated, so `_one`/`_other` are picked by
     * the locale's own plural rule.
     */
    summary: {
      ran_one: "{{count}} コマンドを実行しました",
      ran_other: "{{count}} コマンドを実行しました",
      read_one: "{{count}} ファイルを読み取りました",
      read_other: "{{count}} ファイルを読み取りました",
      viewed_one: "{{count}} 画像を表示しました",
      viewed_other: "{{count}} 画像を表示しました",
      edited_one: "{{count}} ファイルを編集しました",
      created_one: "{{count}} 個のファイルを作成済み",
      deleted_one: "{{count}} 個のファイルを削除済み",
      edited_other: "{{count}} ファイルを編集しました",
      created_other: "{{count}} 個のファイルを作成済み",
      deleted_other: "{{count}} 個のファイルを削除済み",
      wrote_one: "{{count}} ファイルを書き込みました",
      wrote_other: "{{count}} ファイルを書き込みました",
      searched_one: "{{count}} 回検索しました",
      searched_other: "{{count}} 回検索しました",
      searchedWeb_one: "{{count}} 回ウェブを検索しました",
      searchedWeb_other: "{{count}} 回ウェブを検索しました",
      fetched_one: "{{count}} ページを取得しました",
      fetched_other: "{{count}} ページを取得しました",
      called_one: "{{count}} ツールを呼び出しました",
      called_other: "{{count}} ツールを呼び出しました",
      delegated_one: "{{count}} エージェントを作成しました",
      delegated_other: "{{count}} エージェントを作成しました",
      used_one: "{{count}} ツールを使用しました",
      used_other: "{{count}} ツールを使用しました",
    },
    summaryClause: {
      ran_one: "{{count}} コマンドを実行しました",
      ran_other: "{{count}} コマンドを実行しました",
      read_one: "{{count}} ファイルを読み取りました",
      read_other: "{{count}} ファイルを読み取りました",
      viewed_one: "{{count}} 画像を表示しました",
      viewed_other: "{{count}} 画像を表示しました",
      edited_one: "{{count}} ファイルを編集しました",
      created_one: "{{count}} 個のファイルを作成済み",
      deleted_one: "{{count}} 個のファイルを削除済み",
      edited_other: "{{count}} ファイルを編集しました",
      created_other: "{{count}} 個のファイルを作成済み",
      deleted_other: "{{count}} 個のファイルを削除済み",
      wrote_one: "{{count}} ファイルを書き込みました",
      wrote_other: "{{count}} ファイルを書き込みました",
      searched_one: "{{count}} 回検索しました",
      searched_other: "{{count}} 回検索しました",
      searchedWeb_one: "{{count}} 回ウェブを検索しました",
      searchedWeb_other: "{{count}} 回ウェブを検索しました",
      fetched_one: "{{count}} ページを取得しました",
      fetched_other: "{{count}} ページを取得しました",
      called_one: "{{count}} ツールを呼び出しました",
      called_other: "{{count}} ツールを呼び出しました",
      delegated_one: "{{count}} エージェントを作成しました",
      delegated_other: "{{count}} エージェントを作成しました",
      used_one: "{{count}} ツールを使用しました",
      used_other: "{{count}} ツールを使用しました",
    },
    summaryRunning: {
      ran_one: "{{count}} コマンドを実行中",
      ran_other: "{{count}} コマンドを実行中",
      read_one: "{{count}} ファイルを読み取り中",
      read_other: "{{count}} ファイルを読み取り中",
      viewed_one: "{{count}} 画像を表示中",
      viewed_other: "{{count}} 画像を表示中",
      edited_one: "{{count}} ファイルを編集中",
      created_one: "{{count}} 個のファイルを作成中",
      deleted_one: "{{count}} 個のファイルを削除中",
      edited_other: "{{count}} ファイルを編集中",
      created_other: "{{count}} 個のファイルを作成中",
      deleted_other: "{{count}} 個のファイルを削除中",
      wrote_one: "{{count}} ファイルを書き込み中",
      wrote_other: "{{count}} ファイルを書き込み中",
      searched_one: "{{count}} 回検索中",
      searched_other: "{{count}} 回検索中",
      searchedWeb_one: "{{count}} 回ウェブを検索中",
      searchedWeb_other: "{{count}} 回ウェブを検索中",
      fetched_one: "{{count}} ページを取得中",
      fetched_other: "{{count}} ページを取得中",
      called_one: "{{count}} ツールを呼び出し中",
      called_other: "{{count}} ツールを呼び出し中",
      delegated_one: "{{count}} エージェントを作成中",
      delegated_other: "{{count}} エージェントを作成中",
      used_one: "{{count}} ツールを使用中",
      used_other: "{{count}} ツールを使用中",
    },
    summaryRunningClause: {
      ran_one: "{{count}} コマンドを実行中",
      ran_other: "{{count}} コマンドを実行中",
      read_one: "{{count}} ファイルを読み取り中",
      read_other: "{{count}} ファイルを読み取り中",
      viewed_one: "{{count}} 画像を表示中",
      viewed_other: "{{count}} 画像を表示中",
      edited_one: "{{count}} ファイルを編集中",
      created_one: "{{count}} 個のファイルを作成中",
      deleted_one: "{{count}} 個のファイルを削除中",
      edited_other: "{{count}} ファイルを編集中",
      created_other: "{{count}} 個のファイルを作成中",
      deleted_other: "{{count}} 個のファイルを削除中",
      wrote_one: "{{count}} ファイルを書き込み中",
      wrote_other: "{{count}} ファイルを書き込み中",
      searched_one: "{{count}} 回検索中",
      searched_other: "{{count}} 回検索中",
      searchedWeb_one: "{{count}} 回ウェブを検索中",
      searchedWeb_other: "{{count}} 回ウェブを検索中",
      fetched_one: "{{count}} ページを取得中",
      fetched_other: "{{count}} ページを取得中",
      called_one: "{{count}} ツールを呼び出し中",
      called_other: "{{count}} ツールを呼び出し中",
      delegated_one: "{{count}} エージェントを作成中",
      delegated_other: "{{count}} エージェントを作成中",
      used_one: "{{count}} ツールを使用中",
      used_other: "{{count}} ツールを使用中",
    },
    /** Between two named kinds in a mixed run: "Edited 2 files**,** ran 3 commands". */
    summarySeparator: "、",
    /**
     * The tail when a run mixes more kinds than the header names, referring to the groups it left out
     * rather than to calls: "Ran 3 commands, edited 2 files**, and 1 more**". Leading comma included,
     * because whether one belongs there is the locale's business.
     */
    summaryMore: "、ほか {{count}} 件",
  },
  /**
   * The Review tab and the diffs in the chat: a turn's, a tool call's, or the session's file edits.
   * "Turn" is the word the owner's request uses for one prompt and everything it caused.
   */
  review: {
    linkPreview: { loading: "プレビューを読み込み中…", unavailable: "プレビューを表示できません", open: "オープン", closed: "クローズ", merged: "マージ済み", draft: "下書き" },
    tabTitle: "変更",
    scopeAria: "レビューする編集の範囲",
    lastTurn: "最後のターン",
    turn: "ターン {{number}}",
    wholeSession: "セッション全体",
    toolCall: "1 回のツール呼び出し",
    turns: "ターン",
    staged: "ステージ済み",
    unstaged: "未ステージ",
    committed: "コミット済み",
    branch: "ブランチ",
    uncommittedScope: "未コミット",
    baseBranch: "ベースブランチ",
    headBranch: "比較するブランチ",
    searchBranches: "ブランチを検索",
    noBranches: "一致するブランチはありません",
    noCommits: "表示するコミットはありません",
    noGitChanges: "この範囲に変更はありません。",
    partialDiff: "差分の一部のみ表示しています。",
    /** A git scope (#1063): the file's uncommitted changes, or one commit. */
    uncommitted: "未コミットの変更",
    commit: "コミット",
    fileCount_one: "{{count}} ファイル",
    fileCount_other: "{{count}} ファイル",
    countsAria: "{{added}} 行追加、{{removed}} 行削除",
    empty: "ファイルの編集はまだありません。エージェントが編集したファイルが、ターンごとにここに表示されます。",
    added: "新規ファイル",
    deleted: "削除済み",
    renamedFrom: "{{path}} から名前変更",
    binary: "バイナリファイルのため表示できません。",
    noLines: "行の変更はありません。",
    unmodified_one: "未変更 {{count}} 行",
    unmodified_other: "未変更 {{count}} 行",
    showMore_one: "さらに {{count}} 行表示",
    showMore_other: "さらに {{count}} 行表示",
    rewritten: "書き換え済み。以前の内容は報告されていません",
    toolFailed: "この呼び出しは失敗または拒否されたため、これらの編集は適用されていません。",
    toolPending: "この呼び出しはまだ完了していないため、これらの編集はまだ適用されていない可能性があります。",
    addedLine: "追加:",
    removedLine: "削除:",
    openDiff: "右パネルで差分を開く",
    /** The card at the end of a turn that edited files. */
    card: {
      aria_one: "このターンで {{count}} ファイルを編集",
      aria_other: "このターンで {{count}} ファイルを編集",
      title_one: "{{count}} ファイルを編集しました",
      title_other: "{{count}} ファイルを編集しました",
      review: "変更を表示",
      collapse: "表示するファイルを減らす",
      expand_one: "残り {{count}} ファイルを表示",
      expand_other: "残り {{count}} ファイルを表示",
      binary: "バイナリ",
      /** After the title when every file lies in one worktree that is not the session's own. */
      location: { folder: "フォルダー: {{name}}", branch: "ブランチ: {{name}}", worktree: "ワークツリー: {{name}}" },
      /** The folded row holding files outside the session's folder and its project's worktrees. */
      outside_one: "他 {{count}} ファイル",
      outside_other: "他 {{count}} ファイル",
      /** Beside a file under the system's temp directory. */
      temp: "一時",
      /** Beside a file its checkout's VCS ignores (a `.gitignore` rule), in the Other files group. */
      ignored: "無視対象",
    },
  },
  /** Images drawn in the chat: inline, in the per-turn strip, in the lightbox and the right panel. */
  images: {
    loading: "画像を読み込み中",
    denied: "{{machine}} でこの画像を読み取る権限がありません",
    missing: "{{machine}} に画像が見つかりません",
    tooLarge: "チャットに表示するには大きすぎます",
    unavailable: "このマシンに接続できないため、画像を読み取れません",
    /** The read timed out: the engine is usually busy or stuck (#1376). */
    timedOut: "{{machine}} のエンジンが時間内に応答しませんでした。処理中か停止している可能性があります",
    /** A video the webview cannot decode (#1377). */
    unplayable: "この動画の形式はサポートされていないため、ここでは再生できません",
    failed: "この画像を読み込めませんでした",
    /** Videos in the chat (#1377). */
    loadingVideo: "動画を読み込み中",
    /** The image failures above, for a video: a missing MP4 must not say "image". */
    videoDenied: "{{machine}} でこの動画を読み取る権限がありません",
    videoMissing: "{{machine}} に動画が見つかりません",
    videoUnavailable: "このマシンに接続できないため、動画を読み取れません",
    videoFailed: "この動画を読み込めませんでした",
    video: "動画: {{name}}",
    loop: "繰り返し",
    /** Videos an answer named past the per-message cap (follow-up to #1377). */
    moreVideos_one: "さらに {{count}} 本の動画",
    moreVideos_other: "さらに {{count}} 本の動画",
    /** An animated GIF's controls, which match a video's (follow-up to #1377). */
    play: "再生",
    pause: "一時停止",
    seek: "シーク",
    /** The seek bar's position, read out by a screen reader. */
    gifPosition: "フレーム {{frame}}/{{count}}",
    openLarger: "拡大して開く",
    retry: "再試行",
    open: "{{name}} を拡大して開く",
    openInPanelFailed: "新しいタブで画像を開けませんでした",
    toolImages: "このツール呼び出しの画像",
    /** Consecutive images in one answer, laid out side by side (#1381). */
    rowLabel: "この回答の画像",
    stripLabel: "このターンの画像",
    stripHeading_one: "{{count}} 画像",
    stripHeading_other: "{{count}} 画像",
    attachments: "添付画像",
    files: "添付ファイル",
    fileFallback: "添付ファイル",
    imageFallback: "画像",
    saveFile: "{{name}} を保存",
    notKept: {
      tooLarge: "大きすぎるためアーカイブに保存できません",
      overBudget: "未保存: アーカイブの画像用容量がいっぱいでした",
      unreadable: "未保存: ファイルを読み取れませんでした",
      remote: "未保存: このセッションの外に保存されています",
      malformed: "未保存: データを読み取れませんでした",
      other: "アーカイブに保存されていません",
    },
    lightboxPosition: "{{index}}/{{count}}",
    previous: "前の画像",
    next: "次の画像",
    actualSize: "実際のサイズ",
    fitToWindow: "ウィンドウに合わせる",
    download: "画像を保存",
    close: "閉じる",
    panelEmpty: "この画像はチャットに表示されていましたが、現在は利用できません。",
  },
  round: {
    loadingDetails: "ラウンドの詳細を読み込み中…",
    loadingLaterRounds: "後の会話を読み込み中…",
    retryDetails: "再試行",
    laterRounds: "後の会話",
    previewShortened: "回答のプレビュー",
    durationSeconds: "{{count}} 秒",
    durationMinutes: "{{minutes}} 分 {{seconds}} 秒",
    durationHours: "{{hours}} 時間 {{minutes}} 分",
    /**
     * The header of a finished round, and of one still going.
     *
     * Past and present tense rather than one neutral phrasing, because the difference is the single
     * most useful thing the row says: a reader scanning a long transcript is looking for the round
     * that has not finished.
     */
    /*
      **Claude Code's own wording, asked for by name.** "cooked for 5m 34s, 16 tool uses, done 14:32"
      — the verb is the agent's, the unit is "tool use" rather than "tool call" (a reader is watching
      a thing being used, not an API being called), and the outcome carries the clock time the round
      landed at, which is what turns the row from a duration into a place in the session.

      Present tense while it is still going, past once it is not, which is the distinction this pair
      has always drawn: a reader scanning a long transcript is looking for the round that has not
      finished.
    */
    ranFor: "処理時間 {{duration}}",
    runningFor: "{{duration}} 処理中",
    toolCalls_one: "{{count}} 回のツール使用",
    toolCalls_other: "{{count}} 回のツール使用",
    /**
     * That something in the round, or in the run, came back as a failure.
     *
     * **In words, not only in the red.** A folded round showed a red dot and "ran for 7m 34s · 5 tool
     * calls", which is indistinguishable from a round that succeeded unless you can see the colour —
     * and folded is exactly the state where the error itself is off screen. Deliberately vague about
     * *what* failed: the error is one click away and naming it here would put untranslated tool output
     * on the row.
     */
    someFailed: "一部の処理に失敗しました",
    /**
     * How the **round** ended, which is a different claim from {@link someFailed} above it.
     *
     * `someFailed` is still what a *tool run* says, and it is right there: some call in that burst
     * errored. The round header used to borrow it on every round, and that was the bug — an agent
     * that greps a missing path, notices and finishes the job made a round that said "something
     * failed" and had not. These three come off the wire (`state_update { state: "idle", stopReason
     * }`) and describe the round itself.
     *
     * The header no longer falls back to `someFailed` for a transcript carrying **no** lifecycle
     * edge (a mirror, an older archive). It did, and on a live mirrored session — where *every* round
     * is edgeless — that put "something failed" in red on the round line for any step that errored,
     * directly above the tool-run row saying the same words about the step that actually did. The
     * round line now says how long, and how it ended when the session said; the step's verdict is
     * the step's row's to give.
     *
     * Three words out of nine wire reasons, because a header row is not where a reader learns the
     * difference between `max_tokens` and `end_turn` — see `roundOutcomeOf`. Lower case, because
     * they are the tail of a sentence the row has already started: "ran for 5m 34s · 16 tool calls ·
     * done".
     */
    outcomeDone: "完了",
    outcomeCancelled: "キャンセル済み",
    outcomeFailed: "失敗",
    /**
     * The same three words with the clock time the round ended at — "done 14:32".
     *
     * A pair of keys rather than one with an optional interpolation, because a transcript can carry
     * no usable end stamp (an archive from a client that wrote none, a span this build refused as
     * half-written) and `done {{time}}` with nothing to put in it renders a dangling word and a
     * space. The time itself is **not** in the catalog: a clock reading is `Intl`'s to format from
     * the UI's locale, and no translation can hold "2:31 PM" against "14:31".
     */
    outcomeDoneAt: "{{time}} に完了",
    outcomeCancelledAt: "{{time}} にキャンセル",
    outcomeFailedAt: "{{time}} に失敗",
    /**
     * The control on the header. It names *the work*, not the row: "expand" would describe the
     * widget, and what the reader wants to know is what appears if they press it.
     */
    showWork: "作業内容を表示",
    hideWork: "作業内容を非表示",
    /** The dot rail down the left. One dot per prompt; see `RoundNav.tsx`. */
    navAria: "この会話のプロンプト",
    jumpTo: "移動先: {{prompt}}",
    /** A prompt whose text is empty — an attachment-only turn, or a mirrored transcript's. */
    jumpToUntitled: "このプロンプトに移動",
    /** The panel a hovered dot opens: the round's question, its final answer, and when it ran. */
    summaryQuestion: "質問",
    summaryAnswer: "最終回答",
    /** A dot for a reply loaded without its prompt. */
    summaryUntitled: "プロンプト未読み込み",
    summaryRunning: "作業中…",
    /** The round ended on work, or was stopped, before saying anything. */
    summaryNoAnswer: "最終回答なし",
  },
  /**
   * The send queue above the composer.
   *
   * Two conventions worth naming here. The heading is **pluralised as a whole sentence** rather
   * than "N" plus a fragment, for the reason the file header gives. And `sendNow` and `sendNowIdle`
   * are separate keys rather than one with a conditional clause, because they describe different
   * actions: one stops a turn that is running, the other releases a queue on a session that has
   * already stopped, and a label that promised to interrupt when there was nothing to interrupt
   * would be a false statement about what the button does.
   */
  queue: {
    listAria: "キュー内のメッセージ",
    heading_one: "1 件のメッセージがエージェントを待っています",
    heading_other: "{{count}} 件のメッセージがエージェントを待っています",
    aria_one: "1 件のメッセージがキューにあります",
    aria_other: "{{count}} 件のメッセージがキューにあります",
    /** A turn is running, so this stops it first. The gesture Claude and Codex both offer. */
    sendNow: "停止して送信",
    /** Nothing is running, so there is nothing to stop. */
    sendNowIdle: "今すぐ送信",
    clear: "自分のメッセージを破棄",
    removeAria: "このメッセージをキューから削除",
    /**
     * The one thing a reader cannot infer from the list: *when* it goes. Said plainly, because the
     * alternative is a person watching a message sit there and wondering whether it is stuck.
     */
    explain: "エージェントのターンが終了すると、まとめて送信されます。",
    /** #1443: a steer is handed to the running turn and read at the agent's next tool call. */
    steerNow: "今すぐ追加指示",
    defer: "このターンの終了後に送信",
    /** On an entry the agent holds but has not read yet. */
    steering: "追加指示",
    explainSteer: "追加指示は、ターンを停止せず、次のツール呼び出し時にエージェントに届きます。",
    showMore: "全文を表示",
    showLess: "折りたたむ",
  },
  terminal: {
    nativeZoom: "等倍表示",
    fitPane: "ペインに合わせる",
    nativeZoomActive: "等倍（1:1）で表示中 — スクロールして移動できます",
    letterboxedHint: "ペインに合わせて {{percent}}% に縮小表示中",
  },
  /**
   * The composer's **Enhance prompt** action (#1001). It rewrites the draft on the chat's machine and
   * puts the result in the composer for review: never sent, and undoable in one step.
   */
  enhance: {
    /** The button's name and tooltip; `{{shortcut}}` is the platform's chord. */
    action: "プロンプトを改善（{{shortcut}}）",
    actionAria: "プロンプトを改善",
    cancel: "改善をキャンセル",
    cancelAria: "改善をキャンセル",
    running: "改善中…",
    undo: "元の下書きに戻す",
    undoAria: "元の下書きに戻す",
    /** Said once the rewrite is in the composer, so nobody mistakes it for sent. */
    done: "改善しました。内容を確認してから送信してください。",
    truncated: "最初の {{count}} 文字のみを改善しました。残りを保持するには、元の下書きに戻してください。",
    refused: "このマシンの閲覧はできますが、モデルを実行する権限がないため、ここではプロンプトを改善できません。",
    disabled: "このマシンではプロンプトの改善が無効になっています。",
    noModel: "このマシンではプロンプト改善用のモデルが選択されていません。",
    providerMissing: "プロンプト改善用に選択されたプロバイダーは、このマシンでは利用できません。",
    notSignedIn: "このマシンで {{provider}} にサインインしていません: {{message}}",
    modelUnavailable: "{{provider}} はここではそのモデルを提供していません: {{message}}",
    timeout: "改善に時間がかかりすぎたため、停止しました。",
    busy: "このマシンでは多数の改善処理が実行中です。しばらくしてからもう一度お試しください。",
    empty: "モデルは書き換えたプロンプトを返しませんでした。下書きは変更されていません。",
    /** The draft moved on while the rewrite ran, so it was not written over the newer text. */
    changed: "改善中に下書きが変更されたため、書き換えは適用されませんでした。",
    failed: "改善に失敗しました: {{message}}",
    /** The request never reached the machine, or nothing answered. */
    unreachable: "改善処理でこのマシンに接続できませんでした: {{message}}",
  },
  /** "Branch in new chat" (#1027): the message action, the header menu, the dialog and provenance. */
  branch: {
    copy: "コピー",
    copied: "コピーしました",
    copyFailed: "コピーできませんでした",
    /** The icon under a message. */
    messageAction: "新しいチャットに分岐",
    /** The same icon under one of your prompts: branching there means "edit and resend". */
    messageActionUser: "このメッセージより前から新しいチャットに分岐し、このメッセージを編集して再送できるようにする",
    headerMenuAria: "その他の操作",
    headerFromHere: "ここから分岐",
    dialogTitle: "新しいチャットに分岐",
    dialogFromMessage: "選択したメッセージまでの会話を引き継いで、新しいチャットを開始します。このチャットは変更されません。",
    dialogFromLatest: "この会話全体を引き継いで、新しいチャットを開始します。このチャットは変更されません。",
    dialogFromPrompt: "このプロンプトより前の会話を引き継いで、新しいチャットを開始します。プロンプトは編集して送信できる状態になります。このチャットは変更されません。",
    machineLabel: "マシン",
    machineAria: "新しいチャットを実行するマシン",
    folderAria: "新しいチャットを実行するフォルダー",
    folderSame: "同じフォルダー",
    folderPlaceholder: "そのマシン上のフォルダーパス",
    followUpLabel: "追加の指示（任意）",
    followUpPlaceholder: "新しいチャットで次に何をしますか？",
    /** Which method the daemon will use, stated before the reader commits. */
    methodFork: "可能な場合は {{vendor}} 上でネイティブに続行し、このチャットの履歴を新しいチャット自身の履歴として引き継ぎます。ターンがまだ実行中などの理由で続行できない場合は、会話ログとして引き継ぎます。",
    methodSeeded: "新しいチャットの最初のメッセージに会話ログを含めて、{{vendor}} に引き継ぎます。長い会話は古いターンから短縮されます。",
    methodSeededMachine: "新しいチャットの最初のメッセージに会話ログを含めて、別のマシンに引き継ぎます。長い会話は古いターンから短縮されます。",
    submit: "分岐",
    submitting: "分岐中…",
    cancel: "キャンセル",
    failed: "分岐できませんでした: {{reason}}",
    /** In the new chat's header. */
    branchedFrom: "{{title}} から分岐",
    branchedFromWith: "{{title}} から分岐（{{from}} → {{to}}）",
    branchedFromAria: "分岐元のチャット {{title}} を開く",
    branchedFromUnknown: "別のチャット",
    unresolvable: "このメッセージからはここで分岐できません。スクロールして読み込むか、近くのメッセージから分岐してください。",
    errorNoReason: "マシンから理由が返されませんでした",
    errorUnknownSource: "そのチャットはここでは認識されなくなりました",
    errorSourceSilent: "このチャットがあるマシンが応答しませんでした",
    errorSourceOffline: "このチャットがあるマシンに接続していません",
    errorNeedsFolder: "別のマシン上のフォルダーを選択してください",
    errorTargetSilent: "マシンが時間内に応答しませんでした",
    errorTargetOffline: "そのマシンに接続していません",
    pickTarget: "チャットを開始できるマシンと、そこで実行できるプロバイダーを選択してください。",
    truncated: "このモデルのコンテキストに収めるため、古いメッセージを短縮しました。",
  },
  planReview: {
    cannotSend: "計画のレビューには、書き込み可能で待機中の入力欄が必要です。",
    unavailable: "このマシンの「プロンプトの改善」設定でClaudeを設定してください。計画のレビューには更新済みのデーモンも必要です。",
    needsTask: "計画する作業を文章で入力してください。スラッシュコマンドは計画としてレビューできません。",
    noPlan: "完全な計画が返されませんでした。作業セッションには何も送信していません。",
    changed: "依頼、送信先、添付ファイル、またはアクセス権が変わりました。承認する前に計画を再生成してください。",
    toggleHint: "このメッセージを送信する前に計画をレビュー",
    toggle: "次の計画をレビュー",
    armed: "送信すると、このメッセージの計画を生成します。承認するまで作業は始まりません。",
    title: "計画をレビュー",
    scope: "支援：{{provider}} · {{model}}。文章の依頼のみを使用し、リポジトリや添付ファイルは確認しません。",
    defaultModel: "既定のモデル",
    planning: "計画を生成中… 作業セッションには何も送信していません。",
    revisionLabel: "どこを変更しますか？",
    approve: "承認して開始",
    requestRevision: "修正した計画を生成",
    revise: "変更する",
    retry: "再試行",
    cancel: "計画をキャンセル",
  },
};
