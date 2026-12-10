import { execFile } from 'node:child_process';
import { build as bundle } from 'esbuild';
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile,
  readFile,
  cp,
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

export async function buildPlugin(development = false, options = {}) {
  const dshOnly = Boolean(options.dshOnly);
  const typecheck = Boolean(options.typecheck);
  const includeWeb = !development && !dshOnly;
  const manifest = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  );
  const destination = new URL(
    development ? '../.dev/dsh/dist' : '../dist',
    import.meta.url,
  );
  await mkdir(new URL('../.dev', import.meta.url), { recursive: true });
  const staging = await mkdtemp(
    fileURLToPath(new URL('../.dev/build-', import.meta.url)),
  );
  try {
    const tasks = [
      typecheck ? runTypecheck() : Promise.resolve(),
      bundle({
        absWorkingDir: root,
        entryPoints: includeWeb
          ? { host: 'src/dsh/host.ts', server: 'src/web/server.ts' }
          : { host: 'src/dsh/host.ts' },
        outdir: staging,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node24',
      }),
      includeWeb
        ? import('vite').then(({ build: buildWeb }) =>
            buildWeb({
              root: root + '/src/web',
              build: { outDir: staging + '/web', emptyOutDir: true },
            }),
          )
        : Promise.resolve(),
      bundle({
        absWorkingDir: root,
        entryPoints: ['src/dsh/client.tsx'],
        bundle: true,
        format: 'cjs',
        platform: 'browser',
        external: ['react', '@deepseek-ai/dsh-client-ui-primitives'],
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
    if (development) {
      const { name, version, type, engines, exports, dsh } = manifest;
      await writeFile(
        new URL('../.dev/dsh/package.json', import.meta.url),
        JSON.stringify({ name, version, type, engines, exports, dsh }, null, 2),
      );
      for (const file of [
        'cordis.patch.yml',
        'README.md',
        'icon.svg',
        'locale',
      ])
        await cp(
          new URL('../' + file, import.meta.url),
          new URL('../.dev/dsh/' + file, import.meta.url),
          { recursive: true },
        );
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const isDshTarget = process.env.WINGMATE_BUILD_TARGET === 'dsh';
  if (process.argv.includes('--prepare') && isDshTarget) process.exit(0);
  const development = process.argv.includes('--development');
  const dshOnly = process.argv.includes('--dsh-only') || isDshTarget;
  await buildPlugin(development, { dshOnly, typecheck: !development });
}
