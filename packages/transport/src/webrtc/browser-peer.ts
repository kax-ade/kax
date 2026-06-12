import type { PeerFactory, PeerOptions, RtcDataPeer } from "./types.js";

/** Native-RTCPeerConnection-backed peer for the webview/browser side.
 *  IceServer already matches RTCIceServer; relayOnly -> iceTransportPolicy "relay". */
export const createBrowserPeer: PeerFactory = (opts: PeerOptions): RtcDataPeer => {
  const pc = new RTCPeerConnection({
    iceServers: opts.iceServers,
    ...(opts.relayOnly ? { iceTransportPolicy: "relay" as const } : {}),
  });
  let channel: RTCDataChannel | undefined;
  let opened = false;
  let descCb: ((sdp: string, type: "offer" | "answer") => void) | undefined;
  let candCb: ((candidate: string, sdpMid?: string) => void) | undefined;
  let openCb: (() => void) | undefined;
  let closeCb: (() => void) | undefined;
  let msgCb: ((data: string) => void) | undefined;
  let stateCb: ((state: string) => void) | undefined;

  const fireOpen = () => {
    if (opened) return;
    opened = true;
    openCb?.();
  };
  const wireChannel = (dc: RTCDataChannel) => {
    channel = dc;
    dc.onopen = () => fireOpen();
    dc.onclose = () => closeCb?.();
    dc.onmessage = (ev) => msgCb?.(String(ev.data));
    if (dc.readyState === "open") fireOpen();
  };

  pc.onicecandidate = (ev) => {
    // null / "" = end-of-candidates; trickle works without forwarding it
    if (ev.candidate?.candidate) candCb?.(ev.candidate.candidate, ev.candidate.sdpMid ?? undefined);
  };
  pc.onconnectionstatechange = () => stateCb?.(pc.connectionState);
  pc.ondatachannel = (ev) => wireChannel(ev.channel);

  return {
    async start() {
      if (opts.role !== "offerer") return;
      wireChannel(pc.createDataChannel("cadre"));
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      descCb?.(offer.sdp ?? "", "offer");
    },
    async acceptRemoteDescription(sdp, type) {
      await pc.setRemoteDescription({ type, sdp });
      if (type === "offer") {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        descCb?.(answer.sdp ?? "", "answer");
      }
    },
    addRemoteCandidate(candidate, sdpMid) {
      void pc.addIceCandidate({ candidate, sdpMid: sdpMid ?? "0" }).catch(() => undefined);
    },
    onLocalDescription(cb) { descCb = cb; },
    onLocalCandidate(cb) { candCb = cb; },
    onChannelOpen(cb) { openCb = cb; },
    onChannelClose(cb) { closeCb = cb; },
    onMessage(cb) { msgCb = cb; },
    onStateChange(cb) { stateCb = cb; },
    selectedCandidatePair() {
      const ice = pc.sctp?.transport?.iceTransport as
        | (RTCIceTransport & { getSelectedCandidatePair?: () => { local?: RTCIceCandidate | null; remote?: RTCIceCandidate | null } | null })
        | undefined;
      const pair = ice?.getSelectedCandidatePair?.();
      if (!pair?.local || !pair.remote) return undefined;
      return { local: pair.local.candidate, remote: pair.remote.candidate };
    },
    send(data) {
      if (!channel) throw new Error("data channel not open");
      channel.send(data);
    },
    close() {
      try { channel?.close(); } catch { /* already closed */ }
      try { pc.close(); } catch { /* already closed */ }
    },
  };
};
