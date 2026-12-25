import { execFile } from 'node:child_process';
import { build as bundle } from 'esbuild';
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile,
  readFile,
} from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const tscBin = fileURLToPath(
  new URL('../node_modules/typescript/bin/tsc', import.meta.url),
);

async function runTypecheck() {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [tscBin, '--noEmit'],
      { cwd: root, windowsHide: true },
    );
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
  } catch (error) {
    if (error.stdout) process.stdout.write(error.stdout);
    if (error.stderr) process.stderr.write(error.stderr);
    throw new Error(`类型检查失败，退出状态 ${error.code ?? 1}`);
  }
}

export async function buildPlugin(options = {}) {
  const typecheck = Boolean(options.typecheck);
  const manifest = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  );
  const destination = new URL('../dist', import.meta.url);
  await mkdir(new URL('../node_modules/.cache', import.meta.url), {
    recursive: true,
  });
  const staging = await mkdtemp(
    fileURLToPath(new URL('../node_modules/.cache/build-', import.meta.url)),
  );
  try {
    const tasks = [
      typecheck ? runTypecheck() : Promise.resolve(),
      bundle({
        absWorkingDir: root,
        entryPoints: { host: 'src/dsh/host.ts', server: 'src/web/server.ts' },
        outdir: staging,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node24',
      }),
      import('vite').then(({ build: buildWeb }) =>
        buildWeb({
          root: root + '/src/web',
          build: { outDir: staging + '/web', emptyOutDir: true },
        }),
      ),
      bundle({
        absWorkingDir: root,
        entryPoints: ['src/dsh/client.tsx'],
        bundle: true,
        format: 'cjs',
        platform: 'browser',
        external: ['react', '@deepseek-ai/dsh-client-ui-primitives/client'],
        loader: { '.css': 'text' },
        write: false,
      }).then((client) =>
        writeFile(
          staging + '/client.js',
          `window.__ModuleLoader__.load({id:${JSON.stringify(manifest.name)},factory(require){var module={exports:{}};var exports=module.exports;\n${client.outputFiles[0].text}\nreturn module.exports;}});\n`,
        ),
      ),
    ];
    const settled = await Promise.allSettled(tasks);
    const failed = settled.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;

    await mkdir(new URL('./', destination), { recursive: true });
    await rm(destination, { recursive: true, force: true });
    await rename(staging, destination);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  if (
    process.argv.includes('--prepare') &&
    process.env.WINGMATE_SKIP_PREPARE === '1'
  )
    process.exit(0);
  await buildPlugin({ typecheck: true });
}
