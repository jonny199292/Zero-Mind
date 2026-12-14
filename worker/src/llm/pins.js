// The one llama.cpp release the hub installs (official Vulkan builds), with the sha256 of every file (from GitHub,
// 2026-12-13). Every PC must run the same build: the RPC protocol changes between versions.
export const VERSION = 'b13171';
export const RPC_PORT = 50052; // rpc-server, loopback only
export const RPC_RELAY_PORT = 14835; // the relay in front of it, on the Tailscale address
const RELEASE = `https://github.com/ggml-org/llama.cpp/releases/download/${VERSION}/`;
const asset = (file, sha256) => ({ name: `llama-${VERSION}-bin-${file}`, url: `${RELEASE}llama-${VERSION}-bin-${file}`, sha256 });

export const PINS = {
  'win32-x64': asset('win-vulkan-x64.zip', '71436f810fce3195ce5f90603184cc14da31f5401c60d1624ef8c723ff74a0cd'),
  'win32-arm64': asset('win-vulkan-arm64.zip', '4c2ad3b5f810514ab27c8ff7de22aa9d43df7abda6717867481056d79605c225'),
  'linux-x64': asset('ubuntu-vulkan-x64.tar.gz', '40233e459624654c2d05cc4e43df51c3072be4ac255e3d83e69380fe1a2708b0'),
  'linux-arm64': asset('ubuntu-vulkan-arm64.tar.gz', 'ca976ee4314b0555021d4592864b46f0529731bb13defbcd88d3b035d03c139f'),
};
