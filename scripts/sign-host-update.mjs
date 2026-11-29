import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
} from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';

const [version] = process.argv.slice(2);
const {
  WINGMATE_UPDATE_PUBLIC_KEY: publicKey,
  WINGMATE_UPDATE_PRIVATE_KEY: privateKey,
} = process.env;

if (!publicKey && !privateKey) process.exit(0);
if (!publicKey || !privateKey) {
  throw new Error('主机更新签名需要同时配置公钥和私钥');
}
if (!/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) {
  throw new Error('主机更新清单需要正式版 tag');
}

const signer = createPrivateKey(privateKey);
const verification = createPublicKey(signer).export({ format: 'jwk' });
if (
  verification.crv !== 'Ed25519' ||
  Buffer.from(verification.x, 'base64url').toString('hex') !== publicKey
) {
  throw new Error('主机更新签名密钥与发行版内置公钥不一致');
}

const assets = [];
for (const name of [
  'wingmate-windows-x64.exe',
  'wingmate-linux-x64',
  'wingmate-linux-x64-headless',
  'wingmate-macos-arm64.dmg',
]) {
  const { size } = await stat(name);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(name)) hash.update(chunk);
  assets.push({ name, size, sha256: hash.digest('hex') });
}
const manifest = JSON.stringify({ version, assets });
const signature = sign(null, Buffer.from(manifest), signer).toString('hex');
await writeFile(
  'wingmate-update.json',
  JSON.stringify({ manifest, signature }) + '\n',
);
