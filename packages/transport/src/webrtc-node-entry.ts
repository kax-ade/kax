// Node-only entry: importing this loads the node-datachannel native binding.
// Kept off ./index.js so consumers degrade to the socket floor when the binding is absent.
export { createNodePeer, toNdcIceServers } from "./webrtc/node-peer.js";
