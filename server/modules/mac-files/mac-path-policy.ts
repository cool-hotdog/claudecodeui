import path from 'node:path';

import type { MacPathPolicy } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

const MAXIMUM_PATH_LENGTH = 4096;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

// Entries that are never shown, searched, read or written through the GUI.
// Everything is compared as lowercase NFC because macOS stores names in NFD.
const HIDDEN_EXACT_NAMES = new Set(['node_modules', 'authorized_keys', 'known_hosts']);

const SENSITIVE_EXTENSIONS = new Set([
  'pem', 'key', 'p12', 'pfx', 'p8', 'jks', 'keystore', 'ppk', 'kdbx',
  'keychain', 'keychain-db', 'session', 'gpg', 'env', 'ovpn',
]);

const SENSITIVE_SUBSTRINGS = [
  'credential', 'password', 'passwd', 'secret', 'api_key', 'api-key', 'apikey',
  'private_key', 'private-key', 'privatekey', 'recovery', 'id_rsa', 'id_dsa',
  'id_ecdsa', 'id_ed25519', 'mnemonic',
  '密钥', '私钥', '口令', '凭证', '恢复码', '助记词',
];

// "密码" (password) is sensitive, but "密码学" (cryptography) course material is not.
const SENSITIVE_PATTERNS = [/密码(?!学)/];

function toComparable(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

function forbidden(): AppError {
  return new AppError('This Mac path is not accessible', {
    code: 'MAC_PATH_FORBIDDEN',
    statusCode: 403,
  });
}

function invalid(message: string): AppError {
  return new AppError(message, { code: 'MAC_PATH_INVALID', statusCode: 400 });
}

function isVisibleEntryName(name: string): boolean {
  if (!name || name.startsWith('.')) {
    return false;
  }

  const comparable = toComparable(name);
  if (HIDDEN_EXACT_NAMES.has(comparable)) {
    return false;
  }

  const extensionIndex = comparable.lastIndexOf('.');
  if (extensionIndex > 0 && SENSITIVE_EXTENSIONS.has(comparable.slice(extensionIndex + 1))) {
    return false;
  }

  return !SENSITIVE_SUBSTRINGS.some((fragment) => comparable.includes(fragment))
    && !SENSITIVE_PATTERNS.some((pattern) => pattern.test(comparable));
}

/**
 * Builds the lexical Mac path policy used by the Mac Files service.
 *
 * The roots must be absolute, non-root, non-nested directories. The policy
 * rejects relative paths, `.`/`..` segments, control characters and anything
 * outside the roots, always rewrites the root prefix to the configured
 * canonical spelling (so a differently-cased prefix cannot leave a root), and
 * rejects hidden or sensitive segments below a root.
 */
export function createMacPathPolicy(rootPaths: string[]): MacPathPolicy {
  const roots = rootPaths.map((rootPath) => {
    const cleaned = rootPath.normalize('NFC').replace(/\/+$/, '');
    if (!path.posix.isAbsolute(cleaned) || cleaned === '' || cleaned.split('/').some((segment) => segment === '..' || segment === '.')) {
      throw new Error(`Invalid Mac root: ${rootPath}`);
    }
    return { name: path.posix.basename(cleaned), path: cleaned };
  });

  for (const first of roots) {
    for (const second of roots) {
      const firstComparable = toComparable(first.path);
      const secondComparable = toComparable(second.path);
      if (first !== second && (firstComparable === secondComparable || secondComparable.startsWith(`${firstComparable}/`))) {
        throw new Error(`Mac roots must not overlap: ${first.path} and ${second.path}`);
      }
    }
  }

  function resolve(inputPath: string): string {
    if (typeof inputPath !== 'string' || inputPath.length === 0 || inputPath.length > MAXIMUM_PATH_LENGTH) {
      throw invalid('A valid Mac path is required');
    }
    if (CONTROL_CHARACTERS.test(inputPath)) {
      throw invalid('Mac path contains control characters');
    }
    if (!inputPath.startsWith('/')) {
      throw invalid('Mac path must be absolute');
    }

    const segments = inputPath.normalize('NFC').split('/').filter((segment) => segment !== '');
    if (segments.some((segment) => segment === '.' || segment === '..')) {
      throw forbidden();
    }

    const candidate = `/${segments.join('/')}`;
    const comparableCandidate = toComparable(candidate);
    const root = roots.find((entry) => {
      const comparableRoot = toComparable(entry.path);
      return comparableCandidate === comparableRoot || comparableCandidate.startsWith(`${comparableRoot}/`);
    });
    if (!root) {
      throw forbidden();
    }

    const remainder = candidate.slice(root.path.length);
    const remainderSegments = remainder.split('/').filter((segment) => segment !== '');
    if (!remainderSegments.every(isVisibleEntryName)) {
      throw forbidden();
    }

    return `${root.path}${remainder}`;
  }

  function isVisiblePath(absolutePath: string): boolean {
    try {
      resolve(absolutePath);
      return true;
    } catch {
      return false;
    }
  }

  function isRootPath(absolutePath: string): boolean {
    const comparable = toComparable(absolutePath.replace(/\/+$/, ''));
    return roots.some((root) => toComparable(root.path) === comparable);
  }

  return { roots, resolve, isVisibleName: isVisibleEntryName, isVisiblePath, isRootPath };
}
