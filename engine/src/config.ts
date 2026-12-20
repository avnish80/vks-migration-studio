import os from 'node:os';
import path from 'node:path';

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  /** Built UI assets. Missing in development; the API still works. */
  uiDir: string;
  /** Repository dist/ folder holding the reused planning modules. */
  coreDir: string;
  /** Extra host names allowed in the Host header (for example a reverse proxy name). */
  allowedHosts: string[];
  /** Fixed access token, mainly for tests and automation. Generated when unset. */
  token?: string;
  /** Base URL printed in the sign-in link, when users reach the engine through a proxy. */
  publicUrl?: string;
  /** kubectl and Python executables, and the kubeconfig the engine reads (never writes). */
  kubectl: string;
  python: string;
  kubeconfig: string;
  /** pv-migrate executable for volume copies, an optional Helm values file for it (images from a private registry, tolerations), and how many copies run at once. */
  pvMigrate: string;
  pvMigrateValues?: string;
  /** Image for the Jobs that compare source and target (needs sh, find, sort, xargs, sha256sum, stat). Default: pv-migrate's rsync image. */
  verifyImage?: string;
  /** Velero's namespace on the clusters, and which of the source's backup locations to use when it has several. */
  veleroNamespace: string;
  veleroSourceLocation?: string;
  copyParallel: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.STUDIO_PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('STUDIO_PORT must be a port number');
  const copyParallel = Number(env.STUDIO_COPY_PARALLEL ?? 2);
  if (!Number.isInteger(copyParallel) || copyParallel < 1 || copyParallel > 16) throw new Error('STUDIO_COPY_PARALLEL must be a whole number from 1 to 16');
  const root = path.resolve(import.meta.dirname, '..', '..');
  return {
    host: env.STUDIO_HOST ?? '127.0.0.1',
    port,
    dataDir: path.resolve(env.STUDIO_DATA_DIR ?? path.join(root, '.studio-data')),
    uiDir: path.resolve(env.STUDIO_UI_DIR ?? path.join(root, 'ui', 'dist')),
    coreDir: path.resolve(env.STUDIO_CORE_DIR ?? path.join(root, 'dist')),
    // Host names only; a port given here is ignored because the check compares names.
    allowedHosts: (env.STUDIO_ALLOWED_HOSTS ?? '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean).map(h => h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0] ?? h),
    token: env.STUDIO_TOKEN || undefined,
    publicUrl: env.STUDIO_PUBLIC_URL ? env.STUDIO_PUBLIC_URL.replace(/\/+$/, '') : undefined,
    kubectl: env.STUDIO_KUBECTL || 'kubectl',
    python: env.STUDIO_PYTHON || 'python3',
    kubeconfig: env.KUBECONFIG || path.join(os.homedir(), '.kube', 'config'),
    pvMigrate: env.STUDIO_PV_MIGRATE || 'pv-migrate',
    pvMigrateValues: env.STUDIO_PV_MIGRATE_VALUES || undefined,
    verifyImage: env.STUDIO_VERIFY_IMAGE || undefined,
    veleroNamespace: env.STUDIO_VELERO_NAMESPACE || 'velero',
    veleroSourceLocation: env.STUDIO_VELERO_SOURCE_LOCATION || undefined,
    copyParallel,
  };
}
