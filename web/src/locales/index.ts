import { commonEn, commonZh } from './common';
import { devicesEn, devicesZh } from './devices';
import { opsEn, opsZh } from './ops';
import { settingsEn, settingsZh } from './settings';

export const zhCN = {
  ...commonZh,
  ...devicesZh,
  ...opsZh,
  ...settingsZh,
} as const;

export type MessageKey = keyof typeof zhCN;

export const enUS: Record<MessageKey, string> = {
  ...commonEn,
  ...devicesEn,
  ...opsEn,
  ...settingsEn,
};
