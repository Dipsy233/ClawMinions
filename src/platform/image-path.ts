import path from 'node:path';
import { SUPPORTED_EXT_TO_MIME } from '../shared/image-ext.js';

export function hasSupportedImageExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, '');
  return Boolean(SUPPORTED_EXT_TO_MIME[ext]);
}
