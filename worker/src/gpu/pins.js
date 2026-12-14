// The one Lupine release the hub installs, with the sha256 of every file it downloads (from GitHub and PyPI, 2026-12-13).
// A new release is a code change: new version, new hashes. Nothing is installed whose hash is not listed here.
export const VERSION = '2.3.2';
const RELEASE = `https://github.com/lupinemachines/lupine/releases/download/v${VERSION}/`;
const asset = (name, sha256) => ({ name, url: RELEASE + name, sha256 });

const WIN_CLIENT = asset('lupine-client-cuda-13.5.76-windows-unified.zip', '012bc0d665cf179c0796b408debfbb7b3bfcf579f0449de893da33588c4d175e');
const LINUX_CLIENT = asset('lupine-client-cuda-13.3.1-ubuntu24.04-x86_64.zip', '36937b012f92b28ba945097aa13fbe81ecd7f3f7ab29b607247481b325621970');

// The server is built per CUDA version; 12.9 works with more drivers than 13.3.
export const CUDA = ['12.9', '13.3', '11.8'];
export const PINS = {
  'win32-x64': {
    client: { ...WIN_CLIENT, dir: 'x86_64' },
    server: {
      '12.9': asset('lupine-server-windows-cuda-12.9.1-x86_64.zip', '39a576879bc0c5622343535453256d9794473c0dd88a67c729c3b3126db71ef5'),
      '13.3': asset('lupine-server-windows-cuda-13.3.1-x86_64.zip', '9f944d2ac4d4ec3536deb647bd746695ddc64dba377296acc169a75082109591'),
      '11.8': asset('lupine-server-windows-cuda-11.8.0-x86_64.zip', '22e07ca697e023ebdd4cec3eb0d6859262ef5d71af2e5837b9f252fa7e676fb4'),
    },
    serverExe: 'lupine_driver_server.exe',
    wheel: { name: `lupine-${VERSION}-py3-none-win_amd64.whl`, sha256: '1b38656e5865d29b425de457f47dd73ff0a6bb607f89d85dd78a056a7f919d4e' },
  },
  'win32-arm64': {
    client: { ...WIN_CLIENT, dir: 'arm64' },
    server: {},
    wheel: { name: `lupine-${VERSION}-py3-none-win_arm64.whl`, sha256: '1ea896b903d252663ec283dbc62d343d007906b9c5c2d450eaf57a779e3c7d47' },
  },
  'linux-x64': {
    client: { ...LINUX_CLIENT, dir: '' },
    server: {
      '12.9': asset('lupine-server-cuda-12.9.1-ubuntu24.04-x86_64.zip', 'edee8cbeaa6bde2f12c6e961c743588e5e4852ca5614983955b9d4d717197a7f'),
      '13.3': asset('lupine-server-cuda-13.3.1-ubuntu24.04-x86_64.zip', '9057b4c63e6a743ba447a5620efc004df0c19c6be400b9aa907df9077076cff8'),
      '11.8': asset('lupine-server-cuda-11.8.0-ubuntu22.04-x86_64.zip', 'be7fad797726b801607b228d16b743f1c8ea171ee4cf79362beaf288b5ba0d6d'),
    },
    serverExe: 'lupine_driver_server',
    wheel: { name: `lupine-${VERSION}-py3-none-manylinux_2_28_x86_64.whl`, sha256: 'f0aba5ecb9fc461b5d20c5edacda49a97d8fcc8f900dd491334fba0ab66fa305' },
  },
};
export const platformKey = (platform = process.platform, arch = process.arch) => `${platform}-${arch}`;
