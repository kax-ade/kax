/**
 * signin strings. Key scheme: `signin.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 */
export const signin = {
  clerk: {
    checking: "Checking sign-in options...",
    continue: "Continue with AlayaLab account",
    openBrowser: "Open browser",
    waiting: "Waiting for browser sign-in...",
    failed: "Sign-in did not finish. Try again.",
    unavailable: "Sign-in options are unavailable. Try again.",
    retry: "Try again",
  },
  phone: {
    trigger: "Sign in with your phone",
    intro: "Scan this QR code in the CADRE phone app, or enter the code below on a phone that's already signed in.",
    starting: "Starting phone sign-in...",
    qrAria: "QR code for phone sign-in",
    codeLabel: "Sign-in code",
    copyCode: "Copy code",
    urlLabel: "Verification link",
    copyUrl: "Copy link",
    copied: "Copied",
    fingerprintLabel: "Device verification code",
    fingerprintHint: "Make sure this matches on your phone before approving.",
    waiting: "Waiting for approval on your phone...",
    rateLimited: "Polling is temporarily rate-limited. Retrying automatically in {{seconds}}s...",
    expiredTitle: "This sign-in code has expired.",
    expiredBody: "Request a fresh code to continue signing in with your phone.",
    deniedTitle: "Sign-in was denied.",
    deniedBody: "The request was declined on your phone. If you didn't expect this, no further action is needed.",
    newCode: "Get a new code",
    back: "Back to sign-in options",
    retry: "Try again",
  },
  approve: {
    title: "Approve a sign-in",
    trigger: "Approve a sign-in",
    accountLine: "Approving for {{displayName}} on {{host}}",
    inputLabel: "Sign-in code or link",
    inputPlaceholder: "ABCD-1234 or https://...",
    reviewCta: "Review request",
    reviewing: "Checking code...",
    scanQr: "Scan QR code",
    stopScan: "Stop camera",
    scanHint: "Point your camera at the QR code on the other screen.",
    scanFailed: "Could not access the camera. Enter or paste the code instead.",
    confirmPrompt: "Confirm this sign-in request before approving. Approving grants this device access to your account.",
    deviceLabel: "Device",
    fingerprintLabel: "Device verification code",
    fingerprintHint: "Check that these six digits match the screen you are signing in on.",
    fromLabel: "Requested from",
    clientLabel: "Client",
    codeLabel: "Sign-in code",
    kindDesktop: "Desktop app",
    kindCli: "CLI",
    kindWeb: "Web browser",
    kindMobile: "Mobile app",
    approveCta: "Approve sign-in",
    approving: "Approving...",
    denyCta: "Deny",
    denying: "Denying...",
    approvedTitle: "Sign-in approved",
    approvedBody: "The other device will finish signing in shortly.",
    deniedTitle: "Sign-in denied",
    deniedBody: "The sign-in request was rejected.",
    doneCta: "Done",
    anotherCta: "Approve another",
    errorEmpty: "Enter a sign-in code or paste a verification link.",
    errorInvalid: "Enter a valid sign-in code or verification link.",
    errorWrongRelay: "That link is for {{foundHost}}, but you are approving on {{expectedHost}}.",
    errorInvalidOrExpired: "That code is invalid, expired, or has already been used.",
    errorRateLimited: "Too many attempts. Wait a moment and try again.",
    errorUnauthorized: "Your session expired. Sign in again on this device before approving.",
    errorGeneric: "Could not complete that request: {{detail}}",
  },
  dialog: {
    aria: "join a server",
    titleRelay: "Join a server",
    titleCredentials: "Sign in",
    titleEnrolling: "Setting up",
    titleShowCode: "Save your recovery code",
    titleRecover: "Recover this device",
    titleFailed: "Something went wrong",
    enrolling: "Setting up this device...",
    startAgain: "Start again",
    /** The footer line out of the official relay, and the one back to it. See `RelaySwitchFooter`. */
    useCustomRelay: "Use a custom relay",
    useOfficialRelay: "Sign in with the official relay",
  },

  relayStep: {
    customLabel: "Relay address",
    urlAria: "invite link or address",
    /** Names the host, because this screen is the one the user did not ask for: a bare
     * "Checking..." over no context reads as the app being slow. */
    checkingRelay: "Contacting {{host}}...",
    retryCta: "Try again",
    /** `cadre://join?relay=` is the app's own link shape (`relay/invite.ts`) - a string to paste,
     * not a scheme registered with the OS, so clicking one does not open the app (#138) - and
     * `relay.example.com` is the reserved example domain: neither is translatable, only the "or"
     * between them is. */
    urlPlaceholder: "cadre://join?relay=... or relay.example.com",
    insecureTitle: "This connection is not encrypted",
    /**
     * One key for the whole warning, rendered through `<Trans>`: the host and the scheme are set
     * in mono *inside* the sentence, and splitting it would hand a translator "was reached over"
     * on its own. `<host>` and `<scheme>` are the two spans.
     */
    insecureBody:
      "<host>{{host}}</host> was reached over <scheme>http://</scheme>, so everything sent to it — your password included — travels in the clear. Anyone between you and it can read or change it. Only continue if you trust this address and this network.",
    checking: "Checking...",
    continueAnyway: "Continue anyway",
    differentAddress: "Use a different address",
    submitCta: "Continue",
    errorInsecure: "{{host}} would be contacted over an unencrypted connection.",
    errorUnreachable: "Couldn't reach {{host}}. Check the address and your network connection.",
    errorNotCadre: "{{host}} answered, but it isn't a CADRE relay.",
    errorIncompatible:
      "{{host}} needs a newer version of CADRE. This is {{version}}; it needs at least {{minimum}}.",
  },

  /**
   * The hosted relay's beta terms and privacy notice (#753), linked from the sign-in dialog and the
   * About box. `<terms>` and `<privacy>` are the two links; where they fall is the language's.
   */
  legal: {
    consent:
      "By creating an account you agree to the <terms>beta terms</terms> and confirm you have read the <privacy>privacy notice</privacy>.",
    footer: "<terms>Beta terms</terms> · <privacy>Privacy notice</privacy>",
    hosted: "Hosted relay ({{host}}): <terms>Beta terms</terms> · <privacy>Privacy notice</privacy>",
    openFailed: "Could not open your browser. The page is at {{url}}",
  },

  credentialsStep: {
    /** The origin this password is about to be sent to. The step that used to name it is gone. */
    relayLine: "Signing in to {{host}}",
    checkEmailTitle: "Check your email",
    /** `<addr>` is the emphasised address inside the sentence; see `relayStep.insecureBody`. */
    checkEmailBody:
      "This relay needs you to confirm <addr>{{email}}</addr> before you can sign in. Open the link it just sent, then come back.",
    checkEmailCta: "I've confirmed it — sign in",
    createdTitle: "Account created",
    createdBody:
      "{{email}} was registered, but signing in straight afterwards didn't work: {{detail}}",
    createdCta: "Sign in",
    /** `<emph>` opens the sentence, `<url>` is the mono relay address inside it. */
    cleartextWarning:
      "<emph>Not encrypted.</emph> This password will be sent to <url>{{relayUrl}}</url> in the clear.",
    tabsAria: "sign in or create an account",
    signInTab: "Sign in",
    registerTab: "Create account",
    emailLabel: "Email",
    emailAria: "email",
    displayNameLabel: "Display name",
    displayNameAria: "display name",
    passwordLabel: "Password",
    passwordAria: "password",
    passwordHint: "At least {{minimum}} characters.",
    /** The same rule as `passwordHint`, said once it has actually been broken. Flatly constant and
     * never a countdown: it sits in a polite live region, so a sentence that changed per keystroke
     * would be read out on each one. */
    passwordTooShort: "Too short. Choose a password of at least {{minimum}} characters.",
    confirmLabel: "Confirm password",
    confirmAria: "confirm password",
    mismatch: "The two passwords don't match.",
    busyCta: "Working...",
    signInCta: "Sign in",
    registerCta: "Create account",
    proofExpiredRetry: "The verification check expired. It is being redone; try again in a moment.",
    proofStale: "The verification check expired.",
    proofFailed: "The verification check failed.",
    proofRetry: "Retry",
    proofVerified: "Verified",
    proofVerifying: "Verifying you're not a bot",
  },

  /**
   * The joiner's screen while it waits to be let in. `codeLabel` says *compare*, not *enter*: the
   * digits are a fingerprint of this machine's own key, read off this screen and checked by eye on
   * the other one, and a sentence that invites the user to type them somewhere would describe a
   * mechanism that does not exist.
   */
  awaitApproval: {
    title: "Add this machine from one you already use",
    body: "Open Settings > Account on a machine that's already signed in to this account, and approve this one.",
    codeLabel: "Check this code matches the one shown there",
    waiting: "Waiting for approval. You can leave this open; it'll continue on its own.",
  },
  recoveryStep: {
    saveTitle: "Save this recovery code",
    saveBody:
      "Save this recovery code. It's the only way to recover your sessions if you lose all devices.",
    copyAria: "copy recovery code",
    copyCta: "Copy",
    saveAria: "save recovery code to a file",
    saveCta: "Save to file",
    acknowledgeCta: "I saved it",
    copyUnavailable: "copy unavailable",
    copied: "copied",
    copyFailed: "copy failed",
    recoverTitle: "Recover this device",
    recoverBody:
      "This account already has a recovery key. Use your recovery code to unlock recovery on this device.",
    recoverStartCta: "Recover with code",
    skipCta: "Continue without recovery",
    /*
     * What skipping now costs, said before it is chosen.
     *
     * It used to cost only recovery -- the machine still drove sessions, because key grants are
     * sealed per device and do not involve the account root. Daemons now refuse to seal to a device
     * with no certificate once any device on the account has one, and only a device holding the root
     * can be certified, so skipping is the choice to stay outside that. Leaving it unsaid would be a
     * silent degradation: sessions would simply stop arriving, on a machine whose sign-in succeeded.
     */
    skipCost:
      "Skipping keeps you signed in, but this machine won't be able to open your sessions' data once another machine is set up properly. You can come back to this from Settings > Account.",
    codeLabel: "Recovery code",
    codeAria: "recovery code",
    incorrectCode: "incorrect recovery code",
    recoveringCta: "Recovering...",
    recoverCta: "Recover",
    /*
     * The exported key file (#755) -- the route for a user who kept the key in a password manager.
     * Offered beside the code rather than behind it: it is the stronger artefact, not a fallback.
     */
    useKeyCta: "Use a recovery key instead",
    useCodeCta: "Use a recovery code instead",
    keyLabel: "Recovery key",
    keyAria: "recovery key",
    keyPlaceholder: "Paste the exported recovery key file, or only its Recovery key line",
    noKeyFound:
      "No recovery key found in that text. Paste the whole exported file, or the line that starts with \"Recovery key:\".",
    severalKeys: "That text holds more than one recovery key. Paste one exported file, once.",
    wrongKey:
      "That is not the recovery key for this account. Check it was exported from this account on this server.",
  },

  recoveryCeremony: {
    titleOrgKey: "Org key recovery",
    titleGuardians: "Guardian recovery",
    closeAria: "close recovery ceremony",
    shareLabel: "Share {{n}}",
    shareAria: "recovery share {{n}}",
    addShare: "Add share",
    reconstructing: "Reconstructing",
    reconstructCta: "Reconstruct",
  },

  recoveryConfig: {
    needTwo: "Choose at least two devices to hold shares.",
    title: "Workspace recovery",
    modeAria: "recovery mode",
    modeNone: "none",
    modeGuardians: "guardians",
    modeOrgKey: "org-key",
    guardianDevices: "Guardian devices",
    adminDevices: "Admin devices",
    /** The chooser's own name is interpolated, so Chinese never reads "Guardian devices 的阈值". */
    deviceAria: "{{label}} {{name}}",
    thresholdLabel: "Threshold",
    thresholdAria: "{{label}} threshold",
    noDevices: "No device can hold a share yet. Recovery needs at least two of this workspace's signed-in devices; sign in on another device first.",
    savingCta: "Saving",
    saveCta: "Save",
    saved: "Saved",
  },

  altcha: {
    solveFailed: "The verification check could not be completed.",
  },
};
